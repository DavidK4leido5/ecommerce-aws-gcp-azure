#!/usr/bin/env bash
# Preflight checks to run on the manager BEFORE applying the CAPI workload cluster.
# Completes quickly and catches the common failures (bad outputs, wrong K3s version,
# missing CAPA AMI, self-hosted HTTPS / DNS / ACME certificate not ready, HAProxy not
# routing, IAM not bootstrapped, CAPI not initialized).
#
#   infra/aws/capi/preflight.sh
#
# Exits non-zero if any blocking check fails. Read-only against AWS (DescribeImages,
# STS, IAM/EC2 describe calls only) and the local K3s API.
#
# API endpoint: self-hosted HTTPS on the manager HAProxy directly (no CDN in front).
#   API_BASE_URL = https://<API_HOSTNAME>   (Terraform output; default
#                   https://api.<EIP-with-dashes>.sslip.io)
#   HAProxy :443 terminates TLS with a Let's Encrypt certificate for API_HOSTNAME and
#   proxies to the workload NGF NodePort 30080; :80 answers ACME HTTP-01 challenges and
#   redirects all other paths to HTTPS; :6443 is the CAPI control-plane passthrough.
# If manager bootstrap/certbot is still running, TLS/:443/:80 findings are reported as
# INFO with the next step instead of failing; otherwise they are hard failures.
set -euo pipefail
# shellcheck source=../scripts/lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../scripts/lib.sh"

load_outputs
require_outputs \
  AWS_REGION CLUSTER_NAME VPC_ID PUBLIC_SUBNET_IDS SSH_KEY_NAME \
  WORKLOAD_SECURITY_GROUP_ID MANAGER_PUBLIC_IP MANAGER_PUBLIC_DNS MANAGER_PRIVATE_IP \
  API_BASE_URL API_HOSTNAME \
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
for bin in kubectl helm aws jq envsubst psql curl getent; do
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
# HOSTS_FILE is /etc/hosts on the manager; override only for local/mock testing.
HOSTS_FILE="${HOSTS_FILE:-/etc/hosts}"
if grep -qF "${MANAGER_PUBLIC_DNS}" "${HOSTS_FILE}" 2>/dev/null; then
  hosts_line="$(grep -F "${MANAGER_PUBLIC_DNS}" "${HOSTS_FILE}" | head -n1)"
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
  if systemctl is-active --quiet certbot.timer 2>/dev/null; then ok "certbot.timer active (Let's Encrypt renewal)"; else note "certbot.timer is not active; Let's Encrypt renewals may not run automatically (sudo systemctl status certbot.timer; sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh)"; fi
fi

# --- API endpoint: self-hosted HTTPS (HAProxy :443 + Let's Encrypt) -----------------
# Contract: API_BASE_URL = https://<API_HOSTNAME> (no trailing slash). Default hostname is
# api.<EIP-with-dashes>.sslip.io; a custom api_hostname needs an A record -> MANAGER_PUBLIC_IP.
# HAProxy :443 terminates TLS with the Let's Encrypt certificate for API_HOSTNAME and
# proxies to workload nodes :30080; :80 serves ACME HTTP-01 and redirects to HTTPS.
# The public API is served directly by HAProxy (no CDN); CAPA creates one internal classic
# ELB for the workload kubeadm API server (not the public entry point).
API_BASE_URL="${API_BASE_URL%/}"
EXPECTED_API_BASE="https://${API_HOSTNAME}"
BOOTSTRAP_LOG="${BOOTSTRAP_LOG:-/var/log/ecommerce-bootstrap.log}"
BOOTSTRAP_PENDING=0
# Exclude the acme-webroot helper (/var/www/certbot) from the certbot match; see aws-up.sh.
if command -v pgrep >/dev/null 2>&1 && pgrep -f 'cloud-init|ecommerce-manager-bootstrap|bin/certbot( |$)' >/dev/null 2>&1; then
  BOOTSTRAP_PENDING=1
fi
api_bootstrap_hint() {
  note "Manager cloud-init/bootstrap/certbot is still running. Wait 2-3 minutes, then re-run preflight. Follow: sudo tail -100 ${BOOTSTRAP_LOG}; sudo tail -100 /var/log/letsencrypt/letsencrypt.log"
}
tls_pending_fail() {
  if [ "${BOOTSTRAP_PENDING}" -eq 1 ]; then
    api_bootstrap_hint
  else
    fail "$*"
  fi
}

if grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$' <<< "${API_HOSTNAME}"; then
  ok "API_HOSTNAME syntax looks valid: ${API_HOSTNAME}"
else
  fail "API_HOSTNAME looks invalid: '${API_HOSTNAME}' (expected a bare hostname, no scheme/path)"
fi
if [ "${API_BASE_URL}" = "${EXPECTED_API_BASE}" ]; then
  ok "API_BASE_URL=${API_BASE_URL} matches API_HOSTNAME=${API_HOSTNAME}"
else
  fail "API_BASE_URL='${API_BASE_URL}' does not match 'https://${API_HOSTNAME}'. Expected API_BASE_URL=https://<API_HOSTNAME> with no path or trailing slash (see aws-outputs.env / Terraform output api_base_url)."
fi

# DNS: API_HOSTNAME must resolve to the manager EIP. Default sslip.io names resolve via
# public DNS; a custom API_HOSTNAME needs an A record pointing at MANAGER_PUBLIC_IP.
if command -v getent >/dev/null 2>&1; then
  api_ips="$(getent ahostsv4 "${API_HOSTNAME}" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' || true)"
  if [ -z "${api_ips}" ]; then
    fail "DNS: ${API_HOSTNAME} does not resolve yet. Default sslip.io names need outbound DNS; a custom API_HOSTNAME needs an A record -> ${MANAGER_PUBLIC_IP}. Verify with 'getent ahostsv4 ${API_HOSTNAME}', then re-run preflight."
  elif grep -Fqw "${MANAGER_PUBLIC_IP}" <<< "${api_ips}"; then
    ok "DNS: ${API_HOSTNAME} resolves to ${MANAGER_PUBLIC_IP} (manager EIP)"
  else
    fail "DNS: ${API_HOSTNAME} resolves to '${api_ips}', expected ${MANAGER_PUBLIC_IP}. For a custom API_HOSTNAME create/update an A record -> ${MANAGER_PUBLIC_IP}; sslip.io names can take a little time to propagate. Re-run preflight afterwards."
  fi
fi

# Local listeners owned by HAProxy (fixed ports: 80 ACME/redirect, 443 TLS, 6443 control plane).
if timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/443' >/dev/null 2>&1; then
  ok "HAProxy TLS listener 127.0.0.1:443 reachable"
else
  tls_pending_fail "127.0.0.1:443 is not accepting connections. HAProxy TLS frontend is missing or bootstrap/certbot has not finished. Check 'sudo systemctl status haproxy', /etc/haproxy/haproxy.cfg and 'sudo tail -100 ${BOOTSTRAP_LOG}'; retry: sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh"
fi
if timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/80' >/dev/null 2>&1; then
  ok "HAProxy HTTP listener 127.0.0.1:80 reachable (ACME HTTP-01 + HTTPS redirect)"
else
  tls_pending_fail "127.0.0.1:80 is not accepting connections. ACME HTTP-01 and the HTTP->HTTPS redirect need :80 (manager SG must allow tcp/80 from 0.0.0.0/0). Check 'sudo systemctl status haproxy' and 'sudo tail -100 ${BOOTSTRAP_LOG}'; retry: sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh"
fi

# TLS certificate verification through the local HAProxy (no -k): a trusted Let's Encrypt
# certificate for API_HOSTNAME must be served. Before the workload cluster exists, valid
# TLS + empty backends yields HTTP 502/503; any HTTP status means TLS verification passed.
tls_code="$(curl -sS --max-time 10 --resolve "${API_HOSTNAME}:443:127.0.0.1" -o /dev/null -w '%{http_code}' "https://${API_HOSTNAME}/" 2>/dev/null || true)"
case "${tls_code}" in
  [1-5][0-9][0-9])
    ok "TLS: trusted Let's Encrypt certificate for ${API_HOSTNAME} served on 127.0.0.1:443 (HTTP ${tls_code}; 502/503 expected before the workload cluster is up)" ;;
  *)
    tls_pending_fail "TLS: could not verify a trusted Let's Encrypt certificate for ${API_HOSTNAME} on 127.0.0.1:443 (curl result '${tls_code}'; exit 60 = self-signed / ACME not done). Wait 2-3 min after Terraform apply, then: sudo tail -100 ${BOOTSTRAP_LOG}; sudo tail -100 /var/log/letsencrypt/letsencrypt.log; sudo systemctl status certbot.timer; sudo certbot certificates; sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh. Verify API_HOSTNAME resolves to ${MANAGER_PUBLIC_IP} and manager SG allows tcp/80 + tcp/443 from 0.0.0.0/0." ;;
esac

# :80 must redirect non-ACME paths to HTTPS (301). ACME HTTP-01 is served from
# /var/www/certbot for /.well-known/acme-challenge/* only.
redirect_line="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code} %{redirect_url}' -H "Host: ${API_HOSTNAME}" "http://127.0.0.1/" 2>/dev/null || true)"
case "${redirect_line}" in
  30[1278]\ https://${API_HOSTNAME}/*|30[1278]\ https://${API_HOSTNAME})
    ok "HTTP :80 redirects to HTTPS (${redirect_line})" ;;
  *)
    tls_pending_fail "HTTP :80 did not return a 301 redirect to https://${API_HOSTNAME}/ (got '${redirect_line}'). Check the :80 frontend in /etc/haproxy/haproxy.cfg (ACME webroot /var/www/certbot + HTTPS redirect) and reload HAProxy: sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh" ;;
esac

# ACME HTTP-01 path: /.well-known/acme-challenge/* must NOT be redirected; HAProxy :80
# sends it to the local webroot helper (acme-webroot.service, 127.0.0.1:8080 ->
# /var/www/certbot). A nonexistent probe token should return 404 (not 301/5xx).
acme_code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -H "Host: ${API_HOSTNAME}" "http://127.0.0.1/.well-known/acme-challenge/__preflight_probe__" 2>/dev/null || true)"
case "${acme_code}" in
  404)
    ok "ACME HTTP-01 path through :80 is served by the webroot helper (probe returned 404)" ;;
  *)
    tls_pending_fail "ACME HTTP-01 path through :80 did not return 404 for a probe token (got '${acme_code}'). Check 'sudo systemctl status acme-webroot.service' (python3 http.server on 127.0.0.1:8080 serving /var/www/certbot) and the acme-backend/acme_challenge ACL in /etc/haproxy/haproxy.cfg; then re-run: sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh" ;;
esac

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
# 819546954734 (CNCF image-builder account). Those AMIs are x86_64 only and the workload
# workers default to t3.micro and the platform node to t3.small (x86_64), so the lookup must find an x86_64 image. ARM64
# instance types (t4g) would need a Canonical/arm64 AMI and a kubeadm bootstrap install
# step, which this template does not use. If no AMI exists for the pinned version,
# CAPA machines fail with "failed to find an ami". Pick a version from the list.
if command -v aws >/dev/null 2>&1; then
  ami_names="$(aws ec2 describe-images --region "${AWS_REGION}" --owners 819546954734 \
    --filters "Name=name,Values=capa-ami-ubuntu-24.04-${KUBERNETES_VERSION}-*" "Name=state,Values=available" "Name=architecture,Values=x86_64" \
    --query 'Images[].Name' --output text 2>/dev/null || true)"
  if [ -n "${ami_names}" ] && [ "${ami_names}" != "None" ]; then
    ok "CAPA Ubuntu 24.04 x86_64 AMI(s) for ${KUBERNETES_VERSION}: ${ami_names} (workload nodes use x86_64 t3.micro; platform/control plane t3.small)"
  else
    fail "no CAPA Ubuntu 24.04 x86_64 AMI found in ${AWS_REGION} for ${KUBERNETES_VERSION} (CAPA publishes x86_64 AMIs only; arm64 t4g nodes would need a custom/Canonical AMI + kubeadm install). Available recent versions:"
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
