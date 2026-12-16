#!/usr/bin/env bash
# Step 5 of the AWS workload-cluster runbook (see infra/aws/capi/README.md).
#
# Deploys the ecommerce workloads to the AWS workload cluster from the Kustomize
# overlay infra/k8s/overlays/aws:
#   - Deletes/recreates the three migration Jobs so they run against RDS every deploy.
#   - Applies the AWS overlay (GHCR :latest images, imagePullPolicy Always, CORS_ORIGINS,
#     RDS-backed Secrets created by init-rds.sh, no local Postgres).
#   - Waits for migrations, Deployments, HPAs, Gateway/NGF data plane (NodePort 30080),
#     and (best effort) the manager HAProxy / CloudFront health endpoint.
#
#   infra/aws/scripts/deploy-app.sh
#
# Private GHCR packages fallback: set GHCR_TOKEN (PAT with read:packages) and optionally
# GHCR_USERNAME (default davidk4leido5). The script then creates ecommerce/ghcr-pull and
# attaches it to the ecommerce/default ServiceAccount so all pods and Jobs can pull.
# Runbook default assumes the three GHCR packages are public.
set -euo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

load_outputs
require_outputs AWS_REGION CLUSTER_NAME GITHUB_PAGES_ORIGIN
require_cmd kubectl
require_workload_kubeconfig

OVERLAY_DIR="${REPO_ROOT}/infra/k8s/overlays/aws"
DEFAULT_CORS_ORIGIN="https://davidk4leido5.github.io"
GITHUB_PAGES_ORIGIN="${GITHUB_PAGES_ORIGIN%/}"
[ -d "${OVERLAY_DIR}" ] || die "overlay not found: ${OVERLAY_DIR}"

# --- 1. Preconditions: namespace + RDS secrets ------------------------------------
kube_workload get namespace ecommerce >/dev/null 2>&1 || die "namespace ecommerce missing on workload cluster. Run infra/aws/scripts/init-rds.sh first."
for svc in gateway inventory payments; do
  if ! kube_workload -n ecommerce get secret "${svc}-db" >/dev/null 2>&1; then
    die "secret ecommerce/${svc}-db missing. Run infra/aws/scripts/init-rds.sh first."
  fi
done

# --- 2. Optional private-GHCR pull secret -----------------------------------------
if [ -n "${GHCR_TOKEN:-}" ]; then
  GHCR_USERNAME="${GHCR_USERNAME:-davidk4leido5}"
  log "GHCR_TOKEN set: creating ecommerce/ghcr-pull and attaching it to the default ServiceAccount"
  kube_workload -n ecommerce create secret docker-registry ghcr-pull \
    --docker-server=ghcr.io \
    --docker-username="${GHCR_USERNAME}" \
    --docker-password="${GHCR_TOKEN}" \
    --dry-run=client -o yaml | kube_workload apply -f - >/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if kube_workload -n ecommerce get serviceaccount default >/dev/null 2>&1; then break; fi
    sleep 1
  done
  kube_workload -n ecommerce patch serviceaccount default --type merge \
    -p '{"imagePullSecrets":[{"name":"ghcr-pull"}]}' >/dev/null
elif [ "${GHCR_PACKAGES_PRIVATE:-0}" = "1" ]; then
  die "GHCR_PACKAGES_PRIVATE=1 but GHCR_TOKEN is empty. Either make the GHCR packages public or export GHCR_TOKEN=<PAT with read:packages>."
else
  log "GHCR_TOKEN not set: assuming public GHCR packages (ghcr.io/davidk4leido5/ecommerce-*:latest)"
fi

# --- 3. Delete stale migration Jobs, then apply the overlay -----------------------
# Jobs are immutable; deleting completed/failed Jobs before apply guarantees every
# deploy reruns migrate+seed. init-rds.sh already created namespace + DB secrets.
log "deleting previous migration Jobs (if any)..."
kube_workload -n ecommerce delete job -l app.kubernetes.io/component=migration --ignore-not-found --wait=true >/dev/null 2>&1 || true

log "applying AWS overlay ${OVERLAY_DIR}..."
kube_workload apply -k "${OVERLAY_DIR}"

# CORS_ORIGINS: static overlay defaults to the project Pages origin; override when
# GITHUB_PAGES_ORIGIN from Terraform differs (e.g. a custom Pages domain).
if [ "${GITHUB_PAGES_ORIGIN}" != "${DEFAULT_CORS_ORIGIN}" ]; then
  log "overriding CORS_ORIGINS on deployment/gateway -> ${GITHUB_PAGES_ORIGIN}"
  kube_workload -n ecommerce set env deployment/gateway "CORS_ORIGINS=${GITHUB_PAGES_ORIGIN}" >/dev/null
fi

# --- 4. Wait for migration Jobs ----------------------------------------------------
wait_job() {
  local job="$1" timeout_secs="${2:-300}"
  local deadline=$(( $(date +%s) + timeout_secs )) conds
  while :; do
    conds="$(kube_workload -n ecommerce get job "${job}" -o jsonpath='{range .status.conditions[*]}{.type}={.status};{end}' 2>/dev/null || true)"
    case "${conds}" in
      *Complete=True*)
        log "migration job ${job} completed"
        return 0 ;;
      *Failed=True*)
        kube_workload -n ecommerce describe job "${job}" >&2 || true
        kube_workload -n ecommerce logs "job/${job}" --tail=100 >&2 || true
        die "migration job ${job} failed; see logs above (check secret DATABASE_URL / RDS SG / migration SQL)" ;;
    esac
    if [ "$(date +%s)" -ge "${deadline}" ]; then
      kube_workload -n ecommerce describe job "${job}" >&2 || true
      kube_workload -n ecommerce logs "job/${job}" --tail=100 >&2 || true
      die "timed out after ${timeout_secs}s waiting for migration job ${job}"
    fi
    sleep 5
  done
}

for job in migrate-gateway migrate-inventory migrate-payments; do
  wait_job "${job}" 300
done

# --- 5. Wait for Deployments, HPAs, Gateway, NGF data plane -----------------------
for deploy in gateway inventory payments; do
  log "waiting for deployment/${deploy} rollout..."
  kube_workload -n ecommerce rollout status "deployment/${deploy}" --timeout=300s
done

log "waiting for NGF data-plane deployment ecommerce-gateway-nginx..."
ngf_deadline=$(( $(date +%s) + 240 ))
until kube_workload -n ecommerce get deployment ecommerce-gateway-nginx >/dev/null 2>&1; do
  if [ "$(date +%s)" -ge "${ngf_deadline}" ]; then
    kube_workload -n ecommerce get gateway,httproute,deployment,service >&2 || true
    die "NGF did not create deployment ecommerce-gateway-nginx within 240s (check GatewayClass 'nginx', NGF control-plane logs in nginx-gateway)"
  fi
  sleep 3
done
kube_workload -n ecommerce rollout status deployment/ecommerce-gateway-nginx --timeout=240s

log "waiting for NGF NodePort service ecommerce-gateway-nginx (expected nodePort 30080)..."
ngf_deadline=$(( $(date +%s) + 120 ))
until kube_workload -n ecommerce get service ecommerce-gateway-nginx >/dev/null 2>&1; do
  if [ "$(date +%s)" -ge "${ngf_deadline}" ]; then die "NGF data-plane Service ecommerce-gateway-nginx not created within 120s"; fi
  sleep 3
done
NODE_PORT="$(kube_workload -n ecommerce get service ecommerce-gateway-nginx -o jsonpath='{.spec.ports[?(@.port==80)].nodePort}')"
[ "${NODE_PORT}" = "30080" ] || die "NGF data-plane Service HTTP nodePort is '${NODE_PORT}', expected 30080. Check infra/aws/addons/ngf-values.yaml and rerun install-addons.sh."
log "NGF data-plane Service nodePort confirmed: ${NODE_PORT}"

# --- 6. Verification summary -------------------------------------------------------
log "--- pods ---"
kube_workload -n ecommerce get pods -o wide
log "--- deployments / hpa / gateway / service ---"
kube_workload -n ecommerce get deployments,hpa
kube_workload -n ecommerce get gateway ecommerce-gateway -o wide
kube_workload -n ecommerce get svc ecommerce-gateway-nginx -o wide
log "--- gateway conditions ---"
kube_workload -n ecommerce get gateway ecommerce-gateway -o jsonpath='{range .status.conditions[*]}{.type}={.status} ({.reason}) {end}{"\n"}' || true

# HPA metrics may take ~60s after metrics-server starts; report status, don't fail deploy.
hpa_deadline=$(( $(date +%s) + 120 ))
while :; do
  hpa_metrics="$(kube_workload -n ecommerce get hpa gateway-hpa -o jsonpath='{.status.currentMetrics}' 2>/dev/null || true)"
  if grep -q cpu <<< "${hpa_metrics}"; then break; fi
  if [ "$(date +%s)" -ge "${hpa_deadline}" ]; then
    warn "HPA metrics not populated after 120s; check 'kubectl -n ecommerce describe hpa' and kube-system/metrics-server"
    break
  fi
  sleep 5
done
kube_workload -n ecommerce get hpa || true

# Best-effort in-cluster path: manager HAProxy :80 -> workload nodes :30080 -> NGF -> gateway.
log "checking manager HAProxy http://127.0.0.1/healthz ..."
proxy_ok=0
proxy_deadline=$(( $(date +%s) + 90 ))
until curl -fsS --max-time 5 http://127.0.0.1/healthz >/dev/null 2>&1; do
  if [ "$(date +%s)" -ge "${proxy_deadline}" ]; then break; fi
  sleep 3
done
if curl -fsS --max-time 5 http://127.0.0.1/healthz >/dev/null 2>&1; then
  proxy_ok=1
  log "manager HAProxy -> NodePort -> gateway healthz: OK"
else
  warn "manager HAProxy health check failed (http://127.0.0.1/healthz). Check 'sudo systemctl status haproxy haproxy-sync.timer' and 'curl -v http://<worker-ip>:30080/healthz'."
fi

if [ -n "${CLOUDFRONT_API_URL:-}" ]; then
  cf_url="${CLOUDFRONT_API_URL%/}/healthz"
  log "checking CloudFront endpoint: ${cf_url}"
  cf_ok=0
  for _ in 1 2 3 4 5; do
    if curl -fsS --max-time 15 "${cf_url}" >/dev/null 2>&1; then cf_ok=1; break; fi
    sleep 6
  done
  if [ "${cf_ok}" -eq 1 ]; then
    log "CloudFront -> manager -> gateway healthz: OK"
  else
    warn "CloudFront health check failed (${cf_url}). CloudFront deployment may still be propagating, or its origin/HAProxy path is not ready. Check AWS Console / terraform output CLOUDFRONT_API_URL."
  fi
fi

log "deployment complete."
log "  API (CloudFront) : ${CLOUDFRONT_API_URL:-<not set>}"
log "  Storefront       : ${GITHUB_PAGES_ORIGIN}"
log "  Direct debug     : http://${MANAGER_PUBLIC_DNS:-<manager dns>}/healthz (HAProxy :80; CloudFront in front for HTTPS)"
if [ "${proxy_ok}" -eq 0 ]; then
  warn "Review the HAProxy warning above before using CloudFront."
fi
