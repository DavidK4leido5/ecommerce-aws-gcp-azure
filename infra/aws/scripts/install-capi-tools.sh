#!/usr/bin/env bash
# Step 1 of the AWS workload-cluster runbook (see infra/aws/capi/README.md).
#
# Installs the pinned CAPI/CAPA CLI tools on the manager K3s node, bootstraps the
# AWS IAM roles/policies with clusterawsadm, and initializes the management
# cluster (K3s) with CAPI v1.15.0 core/kubeadm providers + CAPA v2.13.1.
#
# Run on the manager as the ubuntu user (passwordless sudo), from a clone of this repo:
#   infra/aws/scripts/install-capi-tools.sh
#
# Prerequisites:
#   - infra/aws/generated/aws-outputs.env exists (Terraform apply finished).
#   - Manager instance profile has AdministratorAccess (clusterawsadm CFN + CAPA
#     controllers use ambient IMDS credentials; hop limit 2).
#   - Manager K3s is v1.34.x-v1.37.x (CAPI v1.15.0 management cluster support range).
#
# Idempotent: re-running skips matching tool versions, updates the CloudFormation
# stack in place, and lets clusterctl init skip already-installed providers.
set -euo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

load_outputs
require_outputs AWS_REGION CLUSTER_NAME MANAGER_PUBLIC_DNS
require_cmd kubectl helm aws jq envsubst curl

CAPI_VERSION="${CAPI_VERSION:-v1.15.0}"
CAPA_VERSION="${CAPA_VERSION:-v2.13.1}"
# clusterctl and clusterawsadm versions are pinned to the CAPI/CAPA releases above.
CLUSTERCTL_VERSION="${CLUSTERCTL_VERSION:-${CAPI_VERSION}}"
CLUSTERAWSADM_VERSION="${CLUSTERAWSADM_VERSION:-${CAPA_VERSION}}"
INSTALL_DIR="${INSTALL_DIR:-/usr/local/bin}"
export AWS_REGION AWS_DEFAULT_REGION="${AWS_REGION}"

SUDO=""
if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; fi
case "$(uname -m)" in
  aarch64|arm64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="amd64" ;;
  *) die "unsupported CPU architecture: $(uname -m)" ;;
esac

install_pinned_binary() {
  local name="$1" url="$2" want_version="$3"
  local target="${INSTALL_DIR}/${name}"
  local current=""
  if [ -x "${target}" ]; then
    current="$("${target}" version -o short 2>/dev/null | head -n1 || true)"
  fi
  # clusterctl prints a leading v (v1.15.0) while clusterawsadm omits it (2.13.1).
  # Compare without the prefix so both pinned versions verify consistently.
  if [ "${current#v}" = "${want_version#v}" ]; then
    log "${name} ${want_version} already installed at ${target}"
    return 0
  fi
  log "installing ${name} ${want_version} (${ARCH}) -> ${target}"
  local tmp
  tmp="$(mktemp)"
  curl -fsSL --retry 3 --retry-delay 3 -o "${tmp}" "${url}"
  chmod 0755 "${tmp}"
  "${tmp}" version -o short >/dev/null 2>&1 || die "downloaded ${name} binary is not executable on this host"
  ${SUDO} mkdir -p "${INSTALL_DIR}"
  ${SUDO} install -m 0755 -o root -g root "${tmp}" "${target}"
  rm -f "${tmp}"
  current="$("${target}" version -o short 2>/dev/null | head -n1 || true)"
  [ "${current#v}" = "${want_version#v}" ] || die "${name} reports version '${current}', expected '${want_version}'"
  log "${name} ${want_version} installed"
}

# --- 1. Manager K3s sanity checks -------------------------------------------------
log "manager Kubernetes version: $(kubectl version -o json | jq -r '.serverVersion.gitVersion')"
MANAGER_K8S_VERSION="$(kubectl version -o json | jq -r '.serverVersion.gitVersion')"
MANAGER_K8S_MINOR="$(printf '%s' "${MANAGER_K8S_VERSION}" | sed -E 's/^v?[0-9]+\.([0-9]+)\..*/\1/')"
if ! grep -Eq '^(34|35|36|37)$' <<< "${MANAGER_K8S_MINOR}"; then
  if [ "${SKIP_MANAGER_K8S_CHECK:-0}" = "1" ]; then
    warn "manager K3s minor version ${MANAGER_K8S_MINOR} is outside CAPI v1.15.0 support range v1.34-v1.37 (continuing: SKIP_MANAGER_K8S_CHECK=1)"
  else
    die "manager K3s is ${MANAGER_K8S_VERSION}; CAPI v1.15.0 requires management K8s v1.34.x-v1.37.x. Pin a compatible K3s (e.g. v1.36.8+k3s1)."
  fi
else
  log "manager K3s ${MANAGER_K8S_VERSION} is within CAPI v1.15.0 management support (v1.34-v1.37)"
fi
kubectl get nodes >/dev/null || die "kubectl cannot reach the manager K3s cluster (check ~/.kube/config)"

# --- 2. AWS identity (ambient manager instance profile) ---------------------------
AWS_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
AWS_ARN="$(aws sts get-caller-identity --query Arn --output text)"
log "AWS caller: ${AWS_ARN} (account ${AWS_ACCOUNT}, region ${AWS_REGION})"

# --- 3. Install pinned clusterctl v1.15.0 + clusterawsadm v2.13.1 ------------------
install_pinned_binary clusterctl \
  "https://github.com/kubernetes-sigs/cluster-api/releases/download/${CLUSTERCTL_VERSION}/clusterctl-linux-${ARCH}" \
  "${CLUSTERCTL_VERSION}"
install_pinned_binary clusterawsadm \
  "https://github.com/kubernetes-sigs/cluster-api-provider-aws/releases/download/${CLUSTERAWSADM_VERSION}/clusterawsadm-linux-${ARCH}" \
  "${CLUSTERAWSADM_VERSION}"

# --- 4. IAM: CAPA controllers + node/control-plane instance profiles --------------
# Creates/updates CloudFormation stack 'cluster-api-provider-aws-sigs-k8s-io' with:
#   roles/instance profiles: controllers, control-plane, nodes (.cluster-api-provider-aws.sigs.k8s.io)
#   managed policies: controllers, control-plane (AWS CCM), nodes (AWS CCM + CNI)
# The manager's own instance profile is Terraform-managed (AdministratorAccess), so
# the controllers role is created for completeness; CAPA uses ambient IMDS credentials.
if [ "${SKIP_IAM_BOOTSTRAP:-0}" = "1" ]; then
  log "skipping clusterawsadm bootstrap (SKIP_IAM_BOOTSTRAP=1)"
else
  log "bootstrapping IAM via clusterawsadm (CloudFormation stack; this can take a few minutes)..."
  # Re-running with an already up-to-date stack makes CloudFormation UpdateStack fail
  # with 'No updates are to be performed' (exit 1); treat that as success for
  # idempotent re-runs after a later step failed.
  cfn_out=""
  if cfn_out="$(clusterawsadm bootstrap iam create-cloudformation-stack --region "${AWS_REGION}" 2>&1)"; then
    printf '%s\n' "${cfn_out}"
  else
    cfn_rc=$?
    printf '%s\n' "${cfn_out}"
    if printf '%s' "${cfn_out}" | grep -q 'No updates are to be performed'; then
      log "CloudFormation stack already up to date (No updates are to be performed)"
    else
      die "clusterawsadm bootstrap iam create-cloudformation-stack failed (exit ${cfn_rc})"
    fi
  fi
fi

for profile in control-plane nodes controllers; do
  profile_name="${profile}.cluster-api-provider-aws.sigs.k8s.io"
  if aws iam get-instance-profile --instance-profile-name "${profile_name}" --query 'InstanceProfile.InstanceProfileName' --output text >/dev/null 2>&1; then
    log "IAM instance profile present: ${profile_name}"
  else
    die "IAM instance profile ${profile_name} is missing after clusterawsadm bootstrap. Check the CloudFormation stack in ${AWS_REGION}."
  fi
done

# --- 5. Initialize CAPI/CAPA providers on the manager K3s cluster -----------------
# CAPI v1.15.0 core contract is v1beta2; it remains compatible with v1beta1 providers,
# and CAPA v2.13.1 advertises the v1beta1 contract. clusterctl verifies this pairing.
# clusterctl's AWS infrastructure provider requires the bootstrap credentials as a
# base64-encoded blob in AWS_B64ENCODED_CREDENTIALS (it stores them in the
# capa-manager-bootstrap-credentials secret for the CAPA controllers).
log "encoding bootstrap AWS credentials for clusterctl (AWS_B64ENCODED_CREDENTIALS)..."
AWS_B64ENCODED_CREDENTIALS="$(clusterawsadm bootstrap credentials encode-as-profile)"
export AWS_B64ENCODED_CREDENTIALS
log "initializing CAPI ${CAPI_VERSION} + CAPA ${CAPA_VERSION} on the manager cluster..."
clusterctl init \
  --core "cluster-api:${CAPI_VERSION}" \
  --bootstrap "kubeadm:${CAPI_VERSION}" \
  --control-plane "kubeadm:${CAPI_VERSION}" \
  --infrastructure "aws:${CAPA_VERSION}"

# --- 6. Wait for controller deployments -------------------------------------------
kubectl -n capi-system rollout status deployment/capi-controller-manager --timeout=300s
kubectl -n capi-kubeadm-bootstrap-system rollout status deployment/capi-kubeadm-bootstrap-controller-manager --timeout=300s
kubectl -n capi-kubeadm-control-plane-system rollout status deployment/capi-kubeadm-control-plane-controller-manager --timeout=300s
kubectl -n capa-system rollout status deployment/capa-controller-manager --timeout=300s

# --- 7. Ensure workload namespace exists -------------------------------------------
# Workload CAPI objects (Cluster, AWSCluster, Machines...) live in namespace 'capi'.
kubectl create namespace capi --dry-run=client -o yaml | kubectl apply -f -

log "CAPI management cluster ready. Providers:"
kubectl get providers.clusterctl.cluster.x-k8s.io -A || true
log "Next: infra/aws/capi/render-cluster.sh && infra/aws/scripts/apply-cluster.sh"
