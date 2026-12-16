#!/usr/bin/env bash
# Step 2 of the AWS workload-cluster runbook (see infra/aws/capi/README.md).
#
# Renders (if needed) and applies the CAPI/CAPA workload cluster manifests, then waits
# until the control plane is initialized and writes the workload kubeconfig to
# infra/aws/generated/ecommerce-workload.kubeconfig.
#
#   infra/aws/scripts/apply-cluster.sh [--no-wait]
#
# Does not install Calico/NGF/metrics-server; CCM is installed by the ClusterResourceSet
# in the manifests. Run infra/aws/scripts/install-addons.sh next.
set -euo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

WAIT=1
for arg in "$@"; do
  case "${arg}" in
    --no-wait) WAIT=0 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) die "unknown argument: ${arg}" ;;
  esac
done

load_outputs
require_outputs AWS_REGION CLUSTER_NAME MANAGER_PUBLIC_DNS MANAGER_PUBLIC_IP MANAGER_PRIVATE_IP
require_cmd kubectl clusterctl

WAIT_TIMEOUT_SECONDS="${WAIT_TIMEOUT_SECONDS:-1500}"
RENDERED="${GENERATED_DIR}/capi-rendered/cluster.yaml"
mkdir -p "${GENERATED_DIR}"

if [ ! -s "${RENDERED}" ]; then
  log "rendered manifests not found; rendering now"
  bash "${REPO_ROOT}/infra/aws/capi/render-cluster.sh" --output "${GENERATED_DIR}/capi-rendered"
fi
[ -s "${RENDERED}" ] || die "rendered manifests missing at ${RENDERED}; run infra/aws/capi/render-cluster.sh"

# Namespace 'capi' is part of the rendered file; create it explicitly first so a
# partial apply never trips over namespace ordering.
kubectl create namespace capi --dry-run=client -o yaml | kubectl apply -f -

log "applying CAPI/CAPA manifests from ${RENDERED}"
kubectl apply -f "${RENDERED}"

if [ "${WAIT}" -eq 0 ]; then
  log "manifests applied (--no-wait). Next: install-addons.sh once the control plane is up"
  exit 0
fi

log "waiting for KCP initialization and the workload kubeconfig (timeout ${WAIT_TIMEOUT_SECONDS}s)..."
log "  note: AWS CCM is applied by crs-ccm once the workload kubeconfig exists; Calico is installed next."
deadline=$(( $(date +%s) + WAIT_TIMEOUT_SECONDS ))
kubeconfig_secret="${CLUSTER_NAME}-kubeconfig"
tmp_kubeconfig="${WORKLOAD_KUBECONFIG}.tmp"
while :; do
  if kubectl -n capi get secret "${kubeconfig_secret}" >/dev/null 2>&1; then
    if clusterctl get kubeconfig "${CLUSTER_NAME}" -n capi > "${tmp_kubeconfig}" 2>/dev/null && [ -s "${tmp_kubeconfig}" ]; then
      chmod 600 "${tmp_kubeconfig}"
      mv "${tmp_kubeconfig}" "${WORKLOAD_KUBECONFIG}"
      if kubectl --kubeconfig "${WORKLOAD_KUBECONFIG}" get --raw=/readyz >/dev/null 2>&1; then
        log "workload kubeconfig written to ${WORKLOAD_KUBECONFIG}"
        break
      fi
    fi
  fi
  if [ "$(date +%s)" -ge "${deadline}" ]; then
    rm -f "${tmp_kubeconfig}"
    printf '\n--- CAPI diagnostics ---\n' >&2
    kubectl -n capi get cluster,awscluster,kubeadmcontrolplane,machines -o wide >&2 || true
    kubectl -n capi get events --sort-by=.lastTimestamp 2>/dev/null | tail -n 30 >&2 || true
    printf '\n--- CAPA/CAPI controller logs (tail) ---\n' >&2
    kubectl -n capa-system logs deployment/capa-controller-manager --tail=40 >&2 || true
    kubectl -n capi-system logs deployment/capi-controller-manager --tail=40 >&2 || true
    die "timed out waiting for workload kubeconfig. Check that HAProxy :6443 has the control-plane backend, the CAPA AMI lookup succeeded, and the CAPA manager has AWS permissions/IMDS."
  fi
  sleep 10
done

kubectl --kubeconfig "${WORKLOAD_KUBECONFIG}" get nodes -o wide || true
log "Next: infra/aws/scripts/install-addons.sh"
