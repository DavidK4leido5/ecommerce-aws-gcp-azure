#!/usr/bin/env bash
# Render the CAPI/CAPA workload cluster manifests from Terraform outputs.
#
#   infra/aws/capi/render-cluster.sh [--output DIR]
#
# Reads infra/aws/generated/aws-outputs.env and writes
# infra/aws/generated/capi-rendered/cluster.yaml via envsubst.
#
# Pin/override knobs (environment):
#   KUBERNETES_VERSION=v1.35.7          workload K8s version (CAPI v1.15 supports 1.32-1.37;
#                                        CAPA v2.13.1 publishes Ubuntu 24.04 AMIs for 1.34-1.36)
#   CONTROL_PLANE_MACHINE_TYPE=t3.small    # default; Free Tier eligible x86_64 (CAPA AMIs are x86_64 only)
#   WORKER_MACHINE_TYPE=t3.micro             # service micro VPS pools (x86_64, Free Tier eligible)
#   PLATFORM_MACHINE_TYPE=t3.small           # platform pool (NGF/CoreDNS/metrics-server), 2 GiB
#   GATEWAY_MD_REPLICAS=1  INVENTORY_MD_REPLICAS=1  PAYMENTS_MD_REPLICAS=1  PLATFORM_MD_REPLICAS=1
#   OUTPUT_DIR=<repo>/infra/aws/generated/capi-rendered
set -euo pipefail
# shellcheck source=../scripts/lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../scripts/lib.sh"

OUTPUT_DIR="${OUTPUT_DIR:-${GENERATED_DIR}/capi-rendered}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) [ "$#" -ge 2 ] || die "--output needs a directory"; OUTPUT_DIR="$2"; shift 2 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

load_outputs
require_outputs \
  AWS_REGION CLUSTER_NAME VPC_ID PUBLIC_SUBNET_IDS SSH_KEY_NAME \
  WORKLOAD_SECURITY_GROUP_ID MANAGER_PUBLIC_IP MANAGER_PUBLIC_DNS MANAGER_PRIVATE_IP
require_cmd envsubst

# The manifests, HAProxy sync filter and autoscaler flags are pinned to the contract
# cluster name. Fail loudly instead of silently creating a cluster HAProxy cannot route.
[ "${CLUSTER_NAME}" = "ecommerce-workload" ] || die "CLUSTER_NAME is '${CLUSTER_NAME}', but the CAPI manifests and HAProxy sync are pinned to 'ecommerce-workload'"

KUBERNETES_VERSION="${KUBERNETES_VERSION:-v1.35.7}"
CONTROL_PLANE_MACHINE_TYPE="${CONTROL_PLANE_MACHINE_TYPE:-t3.small}"
WORKER_MACHINE_TYPE="${WORKER_MACHINE_TYPE:-t3.micro}"
PLATFORM_MACHINE_TYPE="${PLATFORM_MACHINE_TYPE:-t3.small}"
GATEWAY_MD_REPLICAS="${GATEWAY_MD_REPLICAS:-1}"
INVENTORY_MD_REPLICAS="${INVENTORY_MD_REPLICAS:-1}"
PAYMENTS_MD_REPLICAS="${PAYMENTS_MD_REPLICAS:-1}"
PLATFORM_MD_REPLICAS="${PLATFORM_MD_REPLICAS:-1}"

# PUBLIC_SUBNET_IDS is comma-separated in aws-outputs.env (e.g. subnet-aaa,subnet-bbb).
# envsubst cannot split a list, so build the YAML block for AWSCluster.spec.network.subnets.
[ -n "${PUBLIC_SUBNET_IDS}" ] || die "PUBLIC_SUBNET_IDS is empty"
PUBLIC_SUBNETS_YAML=""
IFS=',' read -ra _subnets <<< "${PUBLIC_SUBNET_IDS}"
for _subnet in "${_subnets[@]}"; do
  _subnet="$(printf '%s' "${_subnet}" | tr -d '[:space:]')"
  [ -n "${_subnet}" ] || continue
  grep -Eq '^subnet-[0-9a-f]+$' <<< "${_subnet}" || die "PUBLIC_SUBNET_IDS contains an unexpected value: '${_subnet}'"
  PUBLIC_SUBNETS_YAML+="      - id: ${_subnet}"$'\n'
done
[ -n "${PUBLIC_SUBNETS_YAML}" ] || die "no subnet IDs parsed from PUBLIC_SUBNET_IDS='${PUBLIC_SUBNET_IDS}'"
PUBLIC_SUBNETS_YAML="${PUBLIC_SUBNETS_YAML%$'\n'}"

# Validate the values we splice into the manifests (defence against bad Terraform output).
grep -Eq '^[A-Za-z0-9.-]+$' <<< "${MANAGER_PUBLIC_DNS}" || die "MANAGER_PUBLIC_DNS looks invalid: '${MANAGER_PUBLIC_DNS}'"
grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' <<< "${MANAGER_PUBLIC_IP}" || die "MANAGER_PUBLIC_IP looks invalid: '${MANAGER_PUBLIC_IP}'"
grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' <<< "${MANAGER_PRIVATE_IP}" || die "MANAGER_PRIVATE_IP looks invalid: '${MANAGER_PRIVATE_IP}'"
grep -Eq '^sg-[0-9a-f]+$' <<< "${WORKLOAD_SECURITY_GROUP_ID}" || die "WORKLOAD_SECURITY_GROUP_ID looks invalid: '${WORKLOAD_SECURITY_GROUP_ID}'"
grep -Eq '^vpc-[0-9a-f]+$' <<< "${VPC_ID}" || die "VPC_ID looks invalid: '${VPC_ID}'"
grep -Eq '^v1\.(3[2-7])\.[0-9]+$' <<< "${KUBERNETES_VERSION}" || warn "KUBERNETES_VERSION '${KUBERNETES_VERSION}' is outside the expected v1.32-v1.37 range (CAPI v1.15 workload support)"

TEMPLATE="${REPO_ROOT}/infra/aws/capi/templates/cluster.yaml.tpl"
[ -f "${TEMPLATE}" ] || die "template not found: ${TEMPLATE}"
mkdir -p "${OUTPUT_DIR}"
RENDERED="${OUTPUT_DIR}/cluster.yaml"

SUBST_VARS='${AWS_REGION}${VPC_ID}${PUBLIC_SUBNETS_YAML}${SSH_KEY_NAME}${WORKLOAD_SECURITY_GROUP_ID}${MANAGER_PUBLIC_IP}${MANAGER_PUBLIC_DNS}${MANAGER_PRIVATE_IP}${KUBERNETES_VERSION}${CONTROL_PLANE_MACHINE_TYPE}${WORKER_MACHINE_TYPE}${PLATFORM_MACHINE_TYPE}${GATEWAY_MD_REPLICAS}${INVENTORY_MD_REPLICAS}${PAYMENTS_MD_REPLICAS}${PLATFORM_MD_REPLICAS}'
export AWS_REGION VPC_ID PUBLIC_SUBNETS_YAML SSH_KEY_NAME WORKLOAD_SECURITY_GROUP_ID \
  MANAGER_PUBLIC_IP MANAGER_PUBLIC_DNS MANAGER_PRIVATE_IP KUBERNETES_VERSION \
  CONTROL_PLANE_MACHINE_TYPE WORKER_MACHINE_TYPE PLATFORM_MACHINE_TYPE \
  GATEWAY_MD_REPLICAS INVENTORY_MD_REPLICAS PAYMENTS_MD_REPLICAS PLATFORM_MD_REPLICAS

envsubst "${SUBST_VARS}" < "${TEMPLATE}" > "${RENDERED}.tmp"
mv "${RENDERED}.tmp" "${RENDERED}"

# Fail if any ${VAR} placeholder was left unsubstituted.
if grep -nF '${' "${RENDERED}" >/dev/null 2>&1; then
  grep -nF '${' "${RENDERED}" >&2 || true
  die "unsubstituted placeholder(s) remain in ${RENDERED}"
fi

log "rendered ${RENDERED}"
log "  cluster        : ${CLUSTER_NAME} (namespace capi)"
log "  region         : ${AWS_REGION}"
log "  vpc / subnets  : ${VPC_ID} / ${PUBLIC_SUBNET_IDS}"
log "  endpoint       : CAPA-managed internal classic ELB (AWSCluster sets controlPlaneEndpoint; manager HAProxy :6443 remains an admin path)"
log "  kubernetes     : ${KUBERNETES_VERSION}"
log "  control plane  : 1 x ${CONTROL_PLANE_MACHINE_TYPE} (${KUBERNETES_VERSION}, public subnet)"
log "  service pools   : gateway-md=${GATEWAY_MD_REPLICAS} (1-2), inventory-md=${INVENTORY_MD_REPLICAS} (1-2), payments-md=${PAYMENTS_MD_REPLICAS} (1-2) x ${WORKER_MACHINE_TYPE}"
log "  platform pool   : platform-md=${PLATFORM_MD_REPLICAS} (1-1) x ${PLATFORM_MACHINE_TYPE} (NGF, CoreDNS, metrics-server)"
log "  placement       : pool nodes carry node-label ecommerce.microservice=<pool>; app pods use nodeSelector only; 750m CPU requests allow up to 2 app pods per VPS (AWS overlay)"
log "  security group : ${WORKLOAD_SECURITY_GROUP_ID} (all CAPA roles via overrides)"
log "Next: infra/aws/scripts/apply-cluster.sh"
