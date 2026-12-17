#!/usr/bin/env bash
# ecommerce-manager-bootstrap.sh - first-boot setup for the AWS manager EC2 instance.
# Installs K3s (CAPI management cluster), Helm and AWS CLI v2; wires kubeconfig for
# user "ubuntu" and root; starts the local ACME webroot helper and HAProxy; obtains
# the Let's Encrypt certificate for API_HOSTNAME (certbot webroot HTTP-01) and keeps
# a temporary self-signed certificate as fallback if issuance cannot complete.
# Idempotent: safe to re-run (sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh)
# after fixing DNS, port 80 reachability or rate limits.
set -euo pipefail

ENV_FILE="${ENV_FILE:-/etc/ecommerce/manager.env}"
if [ ! -r "$ENV_FILE" ]; then
  echo "[bootstrap] missing $ENV_FILE" >&2
  exit 1
fi
# shellcheck disable=SC1090
. "$ENV_FILE"

LOG_FILE="/var/log/ecommerce-bootstrap.log"
exec > >(tee -a "$LOG_FILE") 2>&1
log() { printf '[bootstrap] %s %s\n' "$(date -Is)" "$*"; }

log "starting manager bootstrap (API_HOSTNAME=$API_HOSTNAME, API_BASE_URL=$API_BASE_URL)"
export DEBIAN_FRONTEND=noninteractive

CERT_DIR="${HAPROXY_CERT_DIR:-/etc/haproxy/certs}"
CERT_FILE="${HAPROXY_CERT_FILE:-${CERT_DIR}/api.pem}"
ACME_WEBROOT="${ACME_WEBROOT:-/var/www/certbot}"
LE_LINEAGE="/etc/letsencrypt/live/${API_HOSTNAME}"
DEPLOY_HOOK="/etc/letsencrypt/renewal-hooks/deploy/haproxy-api-cert.sh"
OPS_AUTH_ENV_FILE="${OPS_AUTH_ENV_FILE:-/etc/haproxy/ops-basic-auth.env}"

get_imds() {
  local token value
  token="$(curl -fsS --max-time 3 -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 60" 2>/dev/null || true)"
  if [ -n "$token" ]; then
    value="$(curl -fsS --max-time 3 -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/meta-data/$1" 2>/dev/null || true)"
  fi
  printf '%s' "${value:-}"
}

# --- Ops dashboard basic-auth credentials (HAProxy /ops* + /api/ops*) -----------
# Generated once into a root-only 0600 file and reused on bootstrap reruns. The
# password is never logged. haproxy-sync.sh sources this file and renders the
# userlist entry into /etc/haproxy/haproxy.cfg (also root-only 0600).
ensure_ops_basic_auth() {
  local existing=0 user="" password="" tmp=""
  if [ -r "$OPS_AUTH_ENV_FILE" ]; then
    if grep -Eqv '^(#.*|OPS_AUTH_USER=[A-Za-z0-9._-]{1,32}|OPS_AUTH_PASSWORD=[A-Za-z0-9_-]{16,128})?$' "$OPS_AUTH_ENV_FILE"; then
      log "ERROR: $OPS_AUTH_ENV_FILE contains unexpected content; fix it or delete it to regenerate"
      exit 1
    fi
    # shellcheck disable=SC1090
    if ! . "$OPS_AUTH_ENV_FILE"; then
      log "ERROR: failed to source $OPS_AUTH_ENV_FILE; fix it or delete it to regenerate"
      exit 1
    fi
    user="${OPS_AUTH_USER:-}"
    password="${OPS_AUTH_PASSWORD:-}"
  fi
  if [ -n "$user" ] && ! [[ "$user" =~ ^[A-Za-z0-9._-]{1,32}$ ]]; then
    log "ERROR: OPS_AUTH_USER in $OPS_AUTH_ENV_FILE is invalid (allowed: letters, digits, dot, underscore, hyphen; 1-32 chars)"
    exit 1
  fi
  if [ -z "$user" ]; then user="ops"; fi
  if [ -n "$password" ] && ! [[ "$password" =~ ^[A-Za-z0-9_-]{16,128}$ ]]; then
    log "ERROR: OPS_AUTH_PASSWORD in $OPS_AUTH_ENV_FILE is invalid (expected 16-128 URL-safe characters); delete the file to regenerate"
    exit 1
  fi
  if [ -r "$OPS_AUTH_ENV_FILE" ] \
    && grep -Fqx "OPS_AUTH_USER=${user}" "$OPS_AUTH_ENV_FILE" \
    && grep -Fqx "OPS_AUTH_PASSWORD=${password}" "$OPS_AUTH_ENV_FILE"; then
    existing=1
  fi
  if [ "$existing" -eq 1 ]; then
    log "reusing existing ops basic-auth credentials in $OPS_AUTH_ENV_FILE (user: $user)"
  else
    if [ -z "$password" ]; then
      if command -v openssl >/dev/null 2>&1; then
        password="$(openssl rand -hex 16)"
      else
        password="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
      fi
    fi
    install -d -m 0755 "$(dirname "$OPS_AUTH_ENV_FILE")"
    tmp="$(mktemp "${OPS_AUTH_ENV_FILE}.tmp.XXXXXX")"
    {
      printf '# Ops dashboard HTTP Basic Auth for HAProxy (/ops* and /api/ops* only).\n'
      printf '# Generated once by ecommerce-manager-bootstrap.sh and reused on reruns.\n'
      printf '# Root-only (0600): the password is embedded in /etc/haproxy/haproxy.cfg.\n'
      printf 'OPS_AUTH_USER=%s\n' "$user"
      printf 'OPS_AUTH_PASSWORD=%s\n' "$password"
    } > "$tmp"
    chmod 0600 "$tmp"
    chown root:root "$tmp" 2>/dev/null || true
    mv -f "$tmp" "$OPS_AUTH_ENV_FILE"
    log "generated ops basic-auth credentials in $OPS_AUTH_ENV_FILE (user: $user; mode 0600)"
  fi
  chown root:root "$OPS_AUTH_ENV_FILE" 2>/dev/null || true
  chmod 0600 "$OPS_AUTH_ENV_FILE"
  export OPS_AUTH_USER="$user" OPS_AUTH_PASSWORD="$password"
}

# --- 1. Private IP, split-horizon /etc/hosts, EIP on loopback --------------------
PRIVATE_IP="$(hostname -I | awk '{print $1}')"
if [ -z "$PRIVATE_IP" ]; then
  log "ERROR: could not determine private IP"
  exit 1
fi
log "private IP $PRIVATE_IP; public EIP $MANAGER_PUBLIC_IP; public DNS $MANAGER_PUBLIC_DNS; API hostname $API_HOSTNAME"

# Host-level split horizon: the manager resolves its own EIP public DNS to its private IP.
if ! grep -qE "[[:space:]]${MANAGER_PUBLIC_DNS}([[:space:]]|$)" /etc/hosts; then
  printf '%s %s\n' "$PRIVATE_IP" "$MANAGER_PUBLIC_DNS" >> /etc/hosts
  log "added $MANAGER_PUBLIC_DNS -> $PRIVATE_IP to /etc/hosts"
fi

# Add the EIP to loopback now; eip-loopback.service repeats this on every boot.
# This also lets the manager reach https://$API_HOSTNAME locally (sslip.io resolves
# to the EIP, which is local) and lets CAPI controller pods reach the EIP:6443 endpoint.
if ! grep -q "inet ${MANAGER_PUBLIC_IP}/32" <<< "$(ip -4 addr show dev lo)"; then
  ip addr add "${MANAGER_PUBLIC_IP}/32" dev lo || true
fi
systemctl daemon-reload
systemctl enable eip-loopback.service || log "WARN: could not enable eip-loopback.service"
systemctl start eip-loopback.service || log "WARN: eip-loopback.service start failed"

# Terraform creates the EIP association right after the instance. Wait until the
# instance's public IPv4 is the EIP before requesting a certificate (Let's Encrypt
# will connect to the EIP). Timeout is non-fatal: certbot retries later.
eip_ready=0
for _ in $(seq 1 30); do
  if [ "$(get_imds public-ipv4)" = "$MANAGER_PUBLIC_IP" ]; then
    eip_ready=1
    break
  fi
  sleep 2
done
if [ "$eip_ready" -eq 1 ]; then
  log "Elastic IP $MANAGER_PUBLIC_IP is associated with this instance"
else
  log "WARN: instance public IPv4 is not yet $MANAGER_PUBLIC_IP (EIP association still propagating); will still try certificate issuance"
fi

# --- 1b. Swap for the 2 GB manager (K3s + CAPI/CAPA controllers) -----------------
# The default manager is t4g.small (2 GB, Free Tier eligible). A 2 GB swapfile
# keeps the K3s API and CAPI controllers comfortable; it also works on t4g.medium.
if ! grep -qx '/swapfile' <<< "$(swapon --show=NAME --noheadings 2>/dev/null || true)"; then
  if [ ! -f /swapfile ]; then
    log "creating 2G swapfile /swapfile"
    fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
    chmod 0600 /swapfile
    mkswap /swapfile >/dev/null
  fi
  swapon /swapfile || log "WARN: could not enable /swapfile"
fi
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
sysctl -q vm.swappiness=20 2>/dev/null || true

# --- 2. Directories, ACME webroot helper, bootstrap TLS certificate --------------
install -d -m 0700 "$CERT_DIR"
install -d -m 0755 "$ACME_WEBROOT" "${ACME_WEBROOT}/.well-known/acme-challenge"
install -d -m 0755 /run/haproxy

# Ops basic-auth credentials must exist before the first haproxy-sync render.
ensure_ops_basic_auth

systemctl daemon-reload
systemctl enable --now acme-webroot.service || log "WARN: could not start acme-webroot.service (ACME HTTP-01 will fail until it runs)"

# HAProxy must be startable before Let's Encrypt has issued a certificate: install
# the existing Let's Encrypt bundle if present, otherwise a temporary self-signed
# certificate for API_HOSTNAME (valid 30 days; replaced by certbot's deploy hook).
if [ -s "$LE_LINEAGE/fullchain.pem" ] && [ -s "$LE_LINEAGE/privkey.pem" ]; then
  log "Let's Encrypt certificate for $API_HOSTNAME already present; installing bundle"
  RENEWED_LINEAGE="$LE_LINEAGE" "$DEPLOY_HOOK" || log "WARN: certificate deploy hook failed"
elif [ ! -s "$CERT_FILE" ]; then
  log "no Let's Encrypt certificate yet; creating temporary self-signed certificate for $API_HOSTNAME"
  ss_tmp="$(mktemp -d)"
  openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 30 \
    -subj "/CN=${API_HOSTNAME}" -addext "subjectAltName=DNS:${API_HOSTNAME}" \
    -keyout "$ss_tmp/privkey.pem" -out "$ss_tmp/fullchain.pem" >/dev/null 2>&1
  cat "$ss_tmp/fullchain.pem" "$ss_tmp/privkey.pem" > "$ss_tmp/api.pem"
  chmod 0600 "$ss_tmp/api.pem"
  mv -f "$ss_tmp/api.pem" "$CERT_FILE"
  rm -rf "$ss_tmp"
  log "temporary self-signed certificate installed at $CERT_FILE"
fi

# --- 3. K3s management cluster ---------------------------------------------------
if [ ! -x /usr/local/bin/k3s ]; then
  log "installing K3s $K3S_VERSION"
  curl -fsSL https://get.k3s.io -o /tmp/k3s-install.sh
  INSTALL_K3S_VERSION="$K3S_VERSION" sh /tmp/k3s-install.sh
  rm -f /tmp/k3s-install.sh
else
  log "K3s already installed: $(/usr/local/bin/k3s --version | head -1)"
fi

for _ in $(seq 1 90); do
  if [ -s /etc/rancher/k3s/k3s.yaml ] && /usr/local/bin/k3s kubectl get --raw=/readyz >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
if ! /usr/local/bin/k3s kubectl get --raw=/readyz >/dev/null 2>&1; then
  log "ERROR: K3s API did not become ready (check: journalctl -u k3s -n 100)"
  exit 1
fi
log "K3s API ready (127.0.0.1:${K3S_API_PORT}); $(/usr/local/bin/k3s kubectl get nodes -o wide --no-headers 2>/dev/null | head -1 || true)"

# Kubeconfig for user "ubuntu". Root uses the K3s default /etc/rancher/k3s/k3s.yaml
# (mode 0644) via the kubectl symlink, so "sudo kubectl" works non-interactively too.
install -d -o ubuntu -g ubuntu -m 0700 /home/ubuntu/.kube
install -o ubuntu -g ubuntu -m 0600 /etc/rancher/k3s/k3s.yaml /home/ubuntu/.kube/config

# --- 4. Helm ----------------------------------------------------------------------
if ! command -v helm >/dev/null 2>&1; then
  log "installing Helm $HELM_VERSION"
  curl -fsSL "https://get.helm.sh/helm-${HELM_VERSION}-linux-arm64.tar.gz" -o /tmp/helm.tar.gz
  tar -xzf /tmp/helm.tar.gz -C /tmp linux-arm64/helm
  install -m 0755 /tmp/linux-arm64/helm /usr/local/bin/helm
  rm -rf /tmp/helm.tar.gz /tmp/linux-arm64
else
  log "Helm already installed: $(helm version --short 2>/dev/null || true)"
fi

# --- 5. AWS CLI v2 (arm64) --------------------------------------------------------
if ! command -v aws >/dev/null 2>&1; then
  log "installing AWS CLI v2 (aarch64)"
  curl -fsSL https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip -o /tmp/awscliv2.zip
  rm -rf /tmp/aws
  unzip -q /tmp/awscliv2.zip -d /tmp
  /tmp/aws/install --update
  rm -rf /tmp/awscliv2.zip /tmp/aws
else
  log "AWS CLI already installed: $(aws --version 2>&1)"
fi

# --- 6. SSM agent (best effort; SSH is the primary access path) -------------------
if grep -q '^snap\.amazon-ssm-agent\.amazon-ssm-agent\.service' <<< "$(systemctl list-unit-files 2>/dev/null || true)"; then
  systemctl enable --now snap.amazon-ssm-agent.amazon-ssm-agent.service || log "WARN: could not start snap SSM agent"
elif grep -q '^amazon-ssm-agent\.service' <<< "$(systemctl list-unit-files 2>/dev/null || true)"; then
  systemctl enable --now amazon-ssm-agent.service || log "WARN: could not start SSM agent"
else
  log "SSM agent unit not present; skipping (SSH still works)"
fi

# --- 7. KUBECONFIG for login/PAM shells -------------------------------------------
if ! grep -q '^KUBECONFIG=' /etc/environment 2>/dev/null; then
  echo 'KUBECONFIG=/home/ubuntu/.kube/config' >> /etc/environment
fi
if [ -f /home/ubuntu/.bashrc ] && ! grep -q 'KUBECONFIG=' /home/ubuntu/.bashrc; then
  printf '\n# K3s kubeconfig (ecommerce manager)\nexport KUBECONFIG=/home/ubuntu/.kube/config\n' >> /home/ubuntu/.bashrc
  chown ubuntu:ubuntu /home/ubuntu/.bashrc
fi

# --- 8. HAProxy initial render + sync timer ---------------------------------------
systemctl enable haproxy || true
systemctl daemon-reload
if [ -x /usr/local/sbin/haproxy-sync.sh ]; then
  /usr/local/sbin/haproxy-sync.sh || log "WARN: initial haproxy-sync failed (timer will retry)"
fi
systemctl enable --now haproxy-sync.timer
systemctl start haproxy-sync.service || log "WARN: haproxy-sync.service start failed (timer will retry)"

# --- 9. Let's Encrypt certificate for API_HOSTNAME --------------------------------
issue_le_certificate() {
  if [ -s "$LE_LINEAGE/fullchain.pem" ] && [ -s "$LE_LINEAGE/privkey.pem" ]; then
    log "Let's Encrypt certificate for $API_HOSTNAME already exists; reinstalling bundle"
    RENEWED_LINEAGE="$LE_LINEAGE" "$DEPLOY_HOOK" || log "WARN: certificate deploy hook failed"
    return 0
  fi

  # A certificate can only be issued if the hostname resolves to this instance's EIP.
  resolved=""
  dns_ok=0
  for _ in $(seq 1 12); do
    resolved="$(getent ahostsv4 "$API_HOSTNAME" 2>/dev/null | awk '{print $1}' | sort -u | head -1 || true)"
    if [ "$resolved" = "$MANAGER_PUBLIC_IP" ]; then
      dns_ok=1
      break
    fi
    sleep 5
  done
  if [ "$dns_ok" -ne 1 ]; then
    log "WARN: $API_HOSTNAME resolves to '${resolved:-<none>}' but MANAGER_PUBLIC_IP is $MANAGER_PUBLIC_IP. Skipping Let's Encrypt issuance; HAProxy keeps the temporary self-signed certificate. Point DNS at the EIP (or clear api_hostname for the sslip.io default) and re-run: sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh"
    return 0
  fi

  # Confirm HAProxy :80 serves the ACME challenge path locally (404 for a probe token
  # once the acme-webroot helper is reachable) before spending Let's Encrypt attempts.
  acme_ready=0
  code=""
  for _ in $(seq 1 10); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "Host: $API_HOSTNAME" "http://127.0.0.1/.well-known/acme-challenge/__bootstrap_probe__" || true)"
    if [ "$code" = "404" ]; then
      acme_ready=1
      break
    fi
    sleep 2
  done
  if [ "$acme_ready" -ne 1 ]; then
    log "WARN: local ACME path through HAProxy :80 returned '${code:-<none>}' (expected 404 for a probe token). Check haproxy and acme-webroot.service, then re-run this script. Keeping the temporary self-signed certificate."
    return 0
  fi

  if ! command -v certbot >/dev/null 2>&1; then
    log "WARN: certbot is not installed; keeping the temporary self-signed certificate (apt-get install -y certbot, then re-run)"
    return 0
  fi

  attempts=3
  for i in $(seq 1 "$attempts"); do
    log "requesting Let's Encrypt certificate for $API_HOSTNAME (attempt $i/$attempts; contact email $ACME_EMAIL)"
    if certbot certonly --webroot --webroot-path "$ACME_WEBROOT" --domain "$API_HOSTNAME" \
      --email "$ACME_EMAIL" --agree-tos --non-interactive --no-eff-email --keep-until-expiring; then
      # Directory hooks under /etc/letsencrypt/renewal-hooks/deploy/ are run by
      # 'certbot renew', not by the initial 'certbot certonly' invocation, so run
      # the deploy hook explicitly here to install the bundle and reload HAProxy.
      if RENEWED_LINEAGE="$LE_LINEAGE" "$DEPLOY_HOOK"; then
        log "certbot succeeded; the deploy hook installed the certificate bundle and reloaded HAProxy"
      else
        log "WARN: certbot issued the certificate but the deploy hook failed; HAProxy still serves the temporary self-signed certificate. Fix and re-run: sudo $DEPLOY_HOOK; sudo systemctl reload haproxy"
      fi
      return 0
    fi
    log "WARN: certbot attempt $i failed (see /var/log/letsencrypt/letsencrypt.log)"
    if [ "$i" -lt "$attempts" ]; then
      sleep 20
    fi
  done
  log "WARN: Let's Encrypt issuance failed after $attempts attempts; HAProxy continues with the temporary self-signed certificate. Check: DNS ($API_HOSTNAME -> $MANAGER_PUBLIC_IP), tcp/80 reachable from the internet (manager SG), and /var/log/letsencrypt/letsencrypt.log. Then re-run: sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh"
  return 0
}
issue_le_certificate

# Ubuntu's certbot package ships certbot.timer (renewals twice daily; deploy hook
# runs automatically after each renewal).
# Use 'systemctl cat' rather than 'list-unit-files | grep -q': with pipefail on,
# grep -q exits early and systemctl's SIGPIPE (141) would make the test fail.
if systemctl cat certbot.timer >/dev/null 2>&1; then
  systemctl enable --now certbot.timer || log "WARN: could not enable certbot.timer"
else
  log "WARN: certbot.timer unit not found; enable renewals manually (certbot renew via cron)"
fi

# --- 10. Summary ------------------------------------------------------------------
log "bootstrap complete"
log "API base URL : $API_BASE_URL"
log "API hostname : $API_HOSTNAME (ACME contact: $ACME_EMAIL)"
if [ -s "$CERT_FILE" ]; then
  log "TLS bundle   : $(openssl x509 -in "$CERT_FILE" -noout -issuer -subject -enddate 2>/dev/null | tr '\n' ' ')"
fi
log "certbot timer: $(systemctl is-enabled certbot.timer 2>/dev/null || true) / $(systemctl is-active certbot.timer 2>/dev/null || true)"
log "kubectl: $(kubectl version --client 2>/dev/null | head -1 || true)"
log "helm   : $(helm version --short 2>/dev/null || true)"
log "aws    : $(aws --version 2>&1 || true)"
log "psql   : $(psql --version 2>/dev/null || true)"
log "haproxy: $(/usr/sbin/haproxy -v | head -1)"
log "timer  : $(systemctl is-enabled haproxy-sync.timer 2>/dev/null || true)"
log "ops auth: /ops and /api/ops require HTTP Basic Auth (user ${OPS_AUTH_USER:-ops}; credentials in $OPS_AUTH_ENV_FILE, root-only; sudo cat to view)"
