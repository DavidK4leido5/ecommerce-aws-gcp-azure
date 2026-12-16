#!/usr/bin/env bash
# ecommerce-manager-bootstrap.sh - first-boot setup for the AWS manager EC2 instance.
# Installs K3s (CAPI management cluster), Helm and AWS CLI v2; wires kubeconfig for
# user "ubuntu" and root; enables the EIP-loopback unit and HAProxy sync timer.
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

log "starting manager bootstrap"
export DEBIAN_FRONTEND=noninteractive

# --- 1. Private IP, split-horizon /etc/hosts, EIP on loopback --------------------
PRIVATE_IP="$(hostname -I | awk '{print $1}')"
if [ -z "$PRIVATE_IP" ]; then
  log "ERROR: could not determine private IP"
  exit 1
fi
log "private IP $PRIVATE_IP; public EIP $MANAGER_PUBLIC_IP; public DNS $MANAGER_PUBLIC_DNS"

# Host-level split horizon: the manager resolves its own public DNS to its private IP.
if ! grep -qE "[[:space:]]${MANAGER_PUBLIC_DNS}([[:space:]]|$)" /etc/hosts; then
  printf '%s %s\n' "$PRIVATE_IP" "$MANAGER_PUBLIC_DNS" >> /etc/hosts
  log "added $MANAGER_PUBLIC_DNS -> $PRIVATE_IP to /etc/hosts"
fi

# Add the EIP to loopback now; eip-loopback.service repeats this on every boot.
if ! ip -4 addr show dev lo | grep -q "inet ${MANAGER_PUBLIC_IP}/32"; then
  ip addr add "${MANAGER_PUBLIC_IP}/32" dev lo || true
fi
systemctl daemon-reload
systemctl enable eip-loopback.service || log "WARN: could not enable eip-loopback.service"
systemctl start eip-loopback.service || log "WARN: eip-loopback.service start failed"

# --- 2. K3s management cluster ---------------------------------------------------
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

# --- 3. Helm ----------------------------------------------------------------------
if ! command -v helm >/dev/null 2>&1; then
  log "installing Helm $HELM_VERSION"
  curl -fsSL "https://get.helm.sh/helm-${HELM_VERSION}-linux-arm64.tar.gz" -o /tmp/helm.tar.gz
  tar -xzf /tmp/helm.tar.gz -C /tmp linux-arm64/helm
  install -m 0755 /tmp/linux-arm64/helm /usr/local/bin/helm
  rm -rf /tmp/helm.tar.gz /tmp/linux-arm64
else
  log "Helm already installed: $(helm version --short 2>/dev/null || true)"
fi

# --- 4. AWS CLI v2 (arm64) --------------------------------------------------------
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

# --- 5. SSM agent (best effort; SSH is the primary access path) -------------------
if systemctl list-unit-files 2>/dev/null | grep -q '^snap\.amazon-ssm-agent\.amazon-ssm-agent\.service'; then
  systemctl enable --now snap.amazon-ssm-agent.amazon-ssm-agent.service || log "WARN: could not start snap SSM agent"
elif systemctl list-unit-files 2>/dev/null | grep -q '^amazon-ssm-agent\.service'; then
  systemctl enable --now amazon-ssm-agent.service || log "WARN: could not start SSM agent"
else
  log "SSM agent unit not present; skipping (SSH still works)"
fi

# --- 6. KUBECONFIG for login/PAM shells -------------------------------------------
if ! grep -q '^KUBECONFIG=' /etc/environment 2>/dev/null; then
  echo 'KUBECONFIG=/home/ubuntu/.kube/config' >> /etc/environment
fi
if [ -f /home/ubuntu/.bashrc ] && ! grep -q 'KUBECONFIG=' /home/ubuntu/.bashrc; then
  printf '\n# K3s kubeconfig (ecommerce manager)\nexport KUBECONFIG=/home/ubuntu/.kube/config\n' >> /home/ubuntu/.bashrc
  chown ubuntu:ubuntu /home/ubuntu/.bashrc
fi

# --- 7. HAProxy initial render + sync timer ---------------------------------------
# /run/haproxy is normally created by the package tmpfiles entry; create it now so
# the admin stats socket in haproxy.cfg works even before the first reboot.
install -d -m 0755 /run/haproxy
systemctl enable haproxy || true
systemctl daemon-reload
if [ -x /usr/local/sbin/haproxy-sync.sh ]; then
  /usr/local/sbin/haproxy-sync.sh || log "WARN: initial haproxy-sync failed (timer will retry)"
fi
systemctl enable --now haproxy-sync.timer
systemctl start haproxy-sync.service || log "WARN: haproxy-sync.service start failed (timer will retry)"

# --- 8. Summary -------------------------------------------------------------------
log "bootstrap complete"
log "kubectl: $(kubectl version --client 2>/dev/null | head -1 || true)"
log "helm   : $(helm version --short 2>/dev/null || true)"
log "aws    : $(aws --version 2>&1 || true)"
log "psql   : $(psql --version 2>/dev/null || true)"
log "haproxy: $(/usr/sbin/haproxy -v | head -1)"
log "timer  : $(systemctl is-enabled haproxy-sync.timer 2>/dev/null || true)"
