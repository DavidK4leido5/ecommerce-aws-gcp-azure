#!/usr/bin/env bash
# Preflight checks to run on the manager BEFORE applying the CAPI workload cluster.
# Completes quickly and catches the common failures (bad outputs, wrong K3s version,
# missing CAPA AMI, HAProxy not routing, IAM not bootstrapped, CAPI not initialized).
#
#   infra/aws/capi/preflight.sh
#
# Exits non-zero on the first blocking problem. Read-only against AWS (DescribeImages,
# STS, IAM/EC2 describe calls only) and the local K3s API.
set -euo pipefail
# shellcheck source=../scripts/lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../scripts/lib.sh"

load_outputs
require_outputs \
  AWS_REGION CLUSTER_NAME VPC_ID PUBLIC_SUBNET_IDS SSH_KEY_NAME \
  WORKLOAD_SECURITY_GROUP_ID MANAGER_PUBLIC_IP MANAGER_PUBLIC_DNS MANAGER_PRIVATE_IP \
  RDS_ENDPOINT RDS_PORT RDS_MASTER_SECRET_ARN
require_cmd kubectl helm aws jq envsubst curl

KUBERNETES_VERSION="${KUBERNETES_VERSION:-v1.35.7}"
FAIL=0
fail() { printf 'FAIL: %s\n' "$*" >&2; FAIL=1; }
ok()   { printf 'OK  : %s\n' "$*"; }
note() { printf 'INFO: %s\n' "$*"; }

# --- local tooling / binaries -----------------------------------------------------
# Base tools come from manager cloud-init; clusterctl/clusterawsadm are installed by
# install-capi-tools.sh, so their absence is expected before step 1.
for bin in kubectl helm aws jq envsubst psql curl; do
  if command -v "${bin}" >/dev/null 2>&1; then ok "command ${bin}: $(command -v "${bin}")"; else fail "missing command ${bin} (check manager cloud-init)"; fi
done
for bin in clusterctl clusterawsadm; do
  if command -v "${bin}" >/dev/null 2>&1; then ok "command ${bin}: $(command -v "${bin}")"; else note "command ${bin} not installed yet (install-capi-tools.sh installs the pinned version)"; fi
done

# --- manager K3s version ----------------------------------------------------------
if command -v kubectl >/dev/null 2>&1; then
  mk8s="$(kubectl version -o json 2>/dev/null | jq -r '.serverVersion.gitVersion' 2>/dev/null || true)"
  minor="$(printf '%s' "${mk8s}" | sed -E 's/^v?[0-9]+\.([0-9]+)\..*/\1/')"
  if grep -Eq '^(34|35|36|37)$' <<< "${minor}"; then ok "manager K3s ${mk8s} (CAPI v1.15 supports v1.34-v1.37)"; else fail "manager K3s version '${mk8s}' is outside CAPI v1.15.0 management support (v1.34-v1.37)"; fi
  if kubectl get crd clusters.cluster.x-k8s.io >/dev/null 2>&1; then ok "CAPI CRDs installed"; else note "CAPI CRDs not installed yet (expected before step 1: install-capi-tools.sh)"; fi
  if kubectl -n capa-system get deployment capa-controller-manager >/dev/null 2>&1; then ok "CAPA controller deployment present (capa-system)"; else note "CAPA controller not installed yet (expected before step 1: install-capi-tools.sh)"; fi
fi

# --- AWS access via manager instance profile --------------------------------------
AWS_ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null || true)"
if [ -n "${AWS_ACCOUNT}" ]; then ok "AWS identity resolves (account ${AWS_ACCOUNT}, region ${AWS_REGION})"; else fail "aws sts get-caller-identity failed (manager instance profile / IMDS?)"; fi

# The control-plane/nodes instance profiles are created by clusterawsadm bootstrap in
# install-capi-tools.sh (step 1), so they are informational here; install-capi-tools.sh
# hard-fails if they are still missing after bootstrap.
for profile in control-plane nodes; do
  pname="${profile}.cluster-api-provider-aws.sigs.k8s.io"
  if aws iam get-instance-profile --instance-profile-name "${pname}" >/dev/null 2>&1; then ok "instance profile ${pname}"; else note "instance profile ${pname} not created yet (clusterawsadm bootstrap runs in step 1)"; fi
done

# --- network / endpoint plumbing ---------------------------------------------------
if grep -qF "${MANAGER_PUBLIC_DNS}" /etc/hosts 2>/dev/null; then
  hosts_line="$(grep -F "${MANAGER_PUBLIC_DNS}" /etc/hosts | head -n1)"
  case "${hosts_line}" in
    *"${MANAGER_PRIVATE_IP}"*) ok "manager /etc/hosts maps ${MANAGER_PUBLIC_DNS} -> ${MANAGER_PRIVATE_IP}" ;;
    *) note "manager /etc/hosts has ${MANAGER_PUBLIC_DNS} but not ${MANAGER_PRIVATE_IP}: '${hosts_line}' (HAProxy/API may still work via EIP loopback)" ;;
  esac
else
  fail "manager /etc/hosts has no entry for ${MANAGER_PUBLIC_DNS} (expected '${MANAGER_PRIVATE_IP} ${MANAGER_PUBLIC_DNS}'); check manager cloud-init"
fi
if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet haproxy; then ok "haproxy service active"; else fail "haproxy service is not active"; fi
  if systemctl is-active --quiet haproxy-sync.timer; then ok "haproxy-sync.timer active"; else note "haproxy-sync.timer is not active (HAProxy backends will not learn CAPI Machines automatically; run 'sudo systemctl start haproxy-sync.service')"; fi
fi

# --- subnets / VPC / SG exist ------------------------------------------------------
if [ -n "${VPC_ID}" ] && aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${AWS_REGION}" >/dev/null 2>&1; then ok "VPC ${VPC_ID} exists in ${AWS_REGION}"; else fail "VPC ${VPC_ID} not found in ${AWS_REGION}"; fi
IFS=',' read -ra _subnets <<< "${PUBLIC_SUBNET_IDS}"
for _subnet in "${_subnets[@]}"; do
  _subnet="$(printf '%s' "${_subnet}" | tr -d '[:space:]')"
  [ -n "${_subnet}" ] || continue
  if aws ec2 describe-subnets --subnet-ids "${_subnet}" --region "${AWS_REGION}" >/dev/null 2>&1; then ok "public subnet ${_subnet} exists"; else fail "subnet ${_subnet} not found"; fi
done
if aws ec2 describe-security-groups --group-ids "${WORKLOAD_SECURITY_GROUP_ID}" --region "${AWS_REGION}" >/dev/null 2>&1; then ok "workload SG ${WORKLOAD_SECURITY_GROUP_ID} exists"; else fail "workload SG ${WORKLOAD_SECURITY_GROUP_ID} not found"; fi

# --- CAPA Ubuntu 24.04 AMI availability --------------------------------------------
# CAPA v2.13.1 resolves images by name 'capa-ami-ubuntu-24.04-<vX.Y.Z>-*' in owner
# 819546954734 (CNCF image-builder account). If no AMI exists for the pinned version,
# CAPA machines will fail with "failed to find an AMI". Pick a version from the list.
if command -v aws >/dev/null 2>&1; then
  ami_names="$(aws ec2 describe-images --region "${AWS_REGION}" --owners 819546954734 \
    --filters "Name=name,Values=capa-ami-ubuntu-24.04-${KUBERNETES_VERSION}-*" "Name=state,Values=available" \
    --query 'Images[].Name' --output text 2>/dev/null || true)"
  if [ -n "${ami_names}" ] && [ "${ami_names}" != "None" ]; then
    ok "CAPA Ubuntu 24.04 AMI(s) for ${KUBERNETES_VERSION}: ${ami_names}"
  else
    fail "no CAPA Ubuntu 24.04 AMI found in ${AWS_REGION} for ${KUBERNETES_VERSION}. Available recent versions:"
    aws ec2 describe-images --region "${AWS_REGION}" --owners 819546954734 \
      --filters "Name=name,Values=capa-ami-ubuntu-24.04-v*" "Name=state,Values=available" \
      --query 'Images[].Name' --output text 2>/dev/null | tr '\t' '\n' | sed -E 's/^capa-ami-ubuntu-24\.04-(v[0-9.]+)-.*/\1/' | sort -Vu | tail -n 8 >&2 || true
    printf '      Re-render with an available version, e.g.: KUBERNETES_VERSION=v1.36.3 infra/aws/capi/render-cluster.sh\n' >&2
    printf '      (CAPI v1.15.0 workload support is v1.32-v1.37; CAPA v2.13.1 AMI inventory covers 1.34-1.36.)\n' >&2
  fi
fi

# --- RDS TCP reachability from the manager -----------------------------------------
if [ -n "${RDS_ENDPOINT}" ] && timeout 5 bash -c "exec 3<>/dev/tcp/${RDS_ENDPOINT}/${RDS_PORT}" >/dev/null 2>&1; then
  ok "RDS TCP ${RDS_ENDPOINT}:${RDS_PORT} reachable from manager"
else
  note "TCP connect to RDS ${RDS_ENDPOINT}:${RDS_PORT} failed from the manager. init-rds.sh will fail too if this persists; check RDS SG allows 5432 from the manager SG and that RDS is in the same VPC as the manager (the default-VPC database-1 is not)."
fi

if [ "${FAIL}" -ne 0 ]; then
  die "preflight failed; fix the FAIL items above before continuing"
fi
log "preflight passed"
