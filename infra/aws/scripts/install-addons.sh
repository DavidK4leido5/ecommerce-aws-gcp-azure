#!/usr/bin/env bash
# Step 3 of the AWS workload-cluster runbook (see infra/aws/capi/README.md).
#
# Installs the workload-cluster add-ons on top of the CAPI cluster:
#   1. Calico CNI v3.33.1 (manifest pinned by sha256; pod CIDR 192.168.0.0/16 default)
#   2. Wait for AWS CCM (CRS) + nodes Ready
#   3. Gateway API CRDs v1.7.0
#   4. NGINX Gateway Fabric chart 2.9.2 (NodePort 30080 for HTTP, externalTrafficPolicy Cluster)
#   5. metrics-server chart 3.14.0 (--kubelet-insecure-tls so HPA works with kubeadm kubelets)
#   6. Lightweight Prometheus in namespace observability (pinned to the platform node) for
#      the ops dashboard: scrapes ecommerce app pods labeled metrics=enabled on port http
#   7. Cluster Autoscaler v1.35.3 (CAPI provider) on the MANAGER cluster, so EC2 worker
#      nodes scale out when pods stay Pending and scale back in when nodes are unneeded.
#      Opt out with --without-cluster-autoscaler (HPA-only pod scaling).
#
#   infra/aws/scripts/install-addons.sh [--with-cluster-autoscaler|--without-cluster-autoscaler]
#
# Idempotent. Runs on the manager and targets the WORKLOAD kubeconfig
# (infra/aws/generated/ecommerce-workload.kubeconfig); install-cluster-autoscaler.sh
# targets the manager cluster instead.
set -euo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

WITH_AUTOSCALER=1
for arg in "$@"; do
  case "${arg}" in
    --with-cluster-autoscaler) WITH_AUTOSCALER=1 ;;
    --without-cluster-autoscaler|--no-cluster-autoscaler) WITH_AUTOSCALER=0 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) die "unknown argument: ${arg}" ;;
  esac
done

load_outputs
require_outputs AWS_REGION CLUSTER_NAME
require_cmd kubectl helm curl sha256sum
require_workload_kubeconfig

CALICO_VERSION="${CALICO_VERSION:-v3.33.1}"
CALICO_SHA256="${CALICO_SHA256:-3368e62807b949438842e31f46c9b6df741731b4c755d0a622dd062b2cb20495}"
GATEWAY_API_VERSION="${GATEWAY_API_VERSION:-v1.7.0}"
GATEWAY_API_SHA256="${GATEWAY_API_SHA256:-4e2602c4cbe1afbc394d86f4ac6522e1a5263b01133bba1e40a6d1a549e753a1}"
NGF_CHART_VERSION="${NGF_CHART_VERSION:-2.9.2}"
NGF_NAMESPACE="${NGF_NAMESPACE:-nginx-gateway}"
NGF_RELEASE="${NGF_RELEASE:-ngf}"
METRICS_SERVER_CHART_VERSION="${METRICS_SERVER_CHART_VERSION:-3.14.0}"
ADDONS_CACHE="${GENERATED_DIR}/addons"

fetch_pinned() {
  local url="$1" dest="$2" sha256="$3"
  mkdir -p "$(dirname "${dest}")"
  if [ -f "${dest}" ] && printf '%s  %s\n' "${sha256}" "${dest}" | sha256sum -c - >/dev/null 2>&1; then
    log "using cached ${dest}"
    return 0
  fi
  log "downloading ${url}"
  curl -fsSL --retry 3 --retry-delay 2 -o "${dest}.tmp" "${url}"
  if ! printf '%s  %s\n' "${sha256}" "${dest}.tmp" | sha256sum -c - >/dev/null 2>&1; then
    rm -f "${dest}.tmp"
    die "sha256 mismatch for ${url} (expected ${sha256})"
  fi
  mv "${dest}.tmp" "${dest}"
}

# --- 1. Calico CNI ----------------------------------------------------------------
CALICO_MANIFEST="${ADDONS_CACHE}/calico-${CALICO_VERSION}.yaml"
fetch_pinned "https://raw.githubusercontent.com/projectcalico/calico/${CALICO_VERSION}/manifests/calico.yaml" "${CALICO_MANIFEST}" "${CALICO_SHA256}"
log "applying Calico ${CALICO_VERSION} (pod CIDR default 192.168.0.0/16, matches Cluster clusterNetwork)"
kube_workload apply -f "${CALICO_MANIFEST}"
kube_workload -n kube-system rollout status daemonset/calico-node --timeout=420s
kube_workload -n kube-system rollout status deployment/calico-kube-controllers --timeout=300s

# --- 2. Wait for AWS CCM (CRS) and Ready nodes ------------------------------------
log "waiting for AWS CCM DaemonSet (ClusterResourceSet crs-ccm) to become ready..."
wait_for 300 "aws-cloud-controller-manager DaemonSet" kube_workload -n kube-system rollout status daemonset/aws-cloud-controller-manager --timeout=30s
log "waiting for all workload nodes to report Ready (Calico + CCM providerID)..."
kube_workload wait --for=condition=Ready nodes --all --timeout=480s
kube_workload get nodes -o wide
kube_workload get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.providerID}{"\t"}{.status.conditions[?(@.type=="Ready")].status}{"\n"}{end}'

# --- 2b. Pin CoreDNS to the platform node ----------------------------------------
# One app pod per service VPS: keep the shared system/add-on pods (NGF, metrics-server,
# CoreDNS) on platform-md. kubeadm created CoreDNS without a nodeSelector, so merge one
# in; this rolls CoreDNS onto the platform node (t3.small) and is idempotent.
log "pinning CoreDNS to platform VPS (nodeSelector ecommerce.microservice=platform)..."
kube_workload -n kube-system patch deployment coredns --type merge -p '{"spec":{"template":{"spec":{"nodeSelector":{"ecommerce.microservice":"platform"}}}}}'
kube_workload -n kube-system rollout status deployment/coredns --timeout=180s

# --- 3. Gateway API CRDs ----------------------------------------------------------
GW_API_MANIFEST="${ADDONS_CACHE}/gateway-api-${GATEWAY_API_VERSION}-standard-install.yaml"
fetch_pinned "https://github.com/kubernetes-sigs/gateway-api/releases/download/${GATEWAY_API_VERSION}/standard-install.yaml" "${GW_API_MANIFEST}" "${GATEWAY_API_SHA256}"
log "applying Gateway API CRDs ${GATEWAY_API_VERSION}"
kube_workload apply -f "${GW_API_MANIFEST}"
for crd in gatewayclasses.gateway.networking.k8s.io gateways.gateway.networking.k8s.io httproutes.gateway.networking.k8s.io grpcroutes.gateway.networking.k8s.io referencegrants.gateway.networking.k8s.io; do
  kube_workload wait --for=condition=Established --timeout=120s "crd/${crd}"
done

# --- 4. NGINX Gateway Fabric 2.9.2 (NodePort 30080) -------------------------------
log "installing NGINX Gateway Fabric chart ${NGF_CHART_VERSION} in namespace ${NGF_NAMESPACE}..."
helm --kubeconfig "${WORKLOAD_KUBECONFIG}" upgrade --install "${NGF_RELEASE}" \
  oci://ghcr.io/nginx/charts/nginx-gateway-fabric \
  --version "${NGF_CHART_VERSION}" \
  --namespace "${NGF_NAMESPACE}" \
  --create-namespace \
  --values "${REPO_ROOT}/infra/aws/addons/ngf-values.yaml" \
  --wait --timeout 5m
kube_workload -n "${NGF_NAMESPACE}" wait --for=condition=Available --timeout=180s deploy -l "app.kubernetes.io/instance=${NGF_RELEASE}"
kube_workload wait --for=condition=Accepted --timeout=120s gatewayclass/nginx
log "GatewayClass 'nginx' accepted; NGF data-plane Service 'ecommerce-gateway-nginx' will be created when deploy-app.sh applies the Gateway (NodePort 30080, externalTrafficPolicy Cluster)."

# --- 5. metrics-server (HPA metrics) ----------------------------------------------
log "installing metrics-server chart ${METRICS_SERVER_CHART_VERSION} (--kubelet-insecure-tls)..."
helm --kubeconfig "${WORKLOAD_KUBECONFIG}" repo add metrics-server https://kubernetes-sigs.github.io/metrics-server/ --force-update >/dev/null
helm --kubeconfig "${WORKLOAD_KUBECONFIG}" repo update metrics-server >/dev/null
helm --kubeconfig "${WORKLOAD_KUBECONFIG}" upgrade --install metrics-server metrics-server/metrics-server \
  --version "${METRICS_SERVER_CHART_VERSION}" \
  --namespace kube-system \
  --values "${REPO_ROOT}/infra/aws/addons/metrics-server-values.yaml" \
  --wait --timeout 5m
log "waiting for metrics-server to serve kubectl top nodes..."
metrics_deadline=$(( $(date +%s) + 180 ))
until kube_workload top nodes >/dev/null 2>&1; do
  if [ "$(date +%s)" -ge "${metrics_deadline}" ]; then
    warn "metrics-server did not return node metrics within 180s; HPA may stay <unknown> temporarily. Check kube-system/metrics-server logs."
    break
  fi
  sleep 5
done
if kube_workload top nodes >/dev/null 2>&1; then kube_workload top nodes; fi

# --- 6. Lightweight Prometheus (ops dashboard metrics) ------------------------------
# Pinned to the platform node; no Grafana/Loki on AWS. The ecommerce namespace is created
# later by deploy-app.sh, and pod discovery starts scraping its pods as soon as they exist.
log "applying lightweight Prometheus (namespace observability, platform node)..."
kube_workload apply -f "${REPO_ROOT}/infra/aws/addons/prometheus.yaml"
kube_workload -n observability rollout status deployment/prometheus --timeout=180s
log "Prometheus ready at http://prometheus.observability.svc.cluster.local:9090"

# --- 7. Cluster Autoscaler (CAPI provider) on the manager cluster ------------------
if [ "${WITH_AUTOSCALER}" -eq 1 ]; then
  bash "${REPO_ROOT}/infra/aws/scripts/install-cluster-autoscaler.sh"
else
  log "Cluster Autoscaler skipped (--without-cluster-autoscaler); EC2 worker node autoscaling is disabled."
fi

log "add-ons ready:"
log "  Calico               : ${CALICO_VERSION}"
log "  AWS CCM              : v1.35.3 (ClusterResourceSet crs-ccm)"
log "  Gateway API          : ${GATEWAY_API_VERSION}"
log "  NGINX Gateway Fabric : ${NGF_CHART_VERSION} (NodePort 30080, NGF_NAMESPACE=${NGF_NAMESPACE})"
log "  metrics-server       : chart ${METRICS_SERVER_CHART_VERSION}"
log "  Prometheus           : quay.io/prometheus/prometheus:v3.17.0 in namespace observability (platform node)"
if [ "${WITH_AUTOSCALER}" -eq 1 ]; then
  log "  Cluster Autoscaler   : v1.35.3 on the manager cluster (pools gateway-md 1-2, inventory-md 1-2, payments-md 1-2, platform-md 1-1; up to 2 app pods per micro VPS, HPA max 4)"
fi
log "Next: infra/aws/scripts/init-rds.sh"
