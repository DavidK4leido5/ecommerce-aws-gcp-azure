#!/usr/bin/env bash
# Install Cluster Autoscaler (CAPI provider) on the MANAGER K3s cluster for EC2 node autoscaling.
#
#   infra/aws/scripts/install-cluster-autoscaler.sh
#
# Installed by default from install-addons.sh (unless --without-cluster-autoscaler);
# run this standalone to reinstall or refresh the Secret after rotating the kubeconfig.
# The autoscaler runs in the manager cluster and scales the CAPI MachineDeployments in
# namespace capi (gateway-md 1-2, inventory-md 1-2, payments-md 1-1, platform-md 1-1) using the workload
# kubeconfig mounted from Secret 'workload-kubeconfig'. Image v1.35.3 is the open-source
# Kubernetes Cluster Autoscaler (kubernetes/autoscaler, Apache-2.0), not an AWS-managed
# service; it creates/terminates EC2 workers through CAPA. See
# infra/aws/addons/cluster-autoscaler.yaml for details.
#
# Idempotent. Run after install-addons.sh / apply-cluster.sh wrote the workload kubeconfig.
set -euo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

load_outputs
require_outputs CLUSTER_NAME
require_cmd kubectl
require_workload_kubeconfig

AUTOSCALER_NAMESPACE="${AUTOSCALER_NAMESPACE:-cluster-autoscaler}"
[ "${CLUSTER_NAME}" = "ecommerce-workload" ] || die "autoscaler manifest is pinned to cluster ecommerce-workload in namespace capi (got CLUSTER_NAME='${CLUSTER_NAME}')"

# Ensure manager context is the K3s cluster (kubectl default ~/.kube/config).
kubectl get nodes >/dev/null || die "kubectl cannot reach the manager K3s cluster"
kubectl create namespace "${AUTOSCALER_NAMESPACE}" --dry-run=client -o yaml | kubectl apply -f -

# Refresh the workload kubeconfig Secret used by --kubeconfig (admin credentials from
# clusterctl get kubeconfig; only the autoscaler Deployment mounts it).
log "creating/updating secret ${AUTOSCALER_NAMESPACE}/workload-kubeconfig from ${WORKLOAD_KUBECONFIG}"
kubectl -n "${AUTOSCALER_NAMESPACE}" create secret generic workload-kubeconfig \
  --from-file=workload-kubeconfig="${WORKLOAD_KUBECONFIG}" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl apply -f "${REPO_ROOT}/infra/aws/addons/cluster-autoscaler.yaml"
kubectl -n "${AUTOSCALER_NAMESPACE}" rollout status deployment/cluster-autoscaler --timeout=180s

log "Cluster Autoscaler deployed on the manager cluster (namespace ${AUTOSCALER_NAMESPACE})."
log "Check node-group discovery and scaling decisions:"
log "  kubectl -n ${AUTOSCALER_NAMESPACE} logs deployment/cluster-autoscaler --tail=50"
log "  kubectl -n capi get machinedeployments"
