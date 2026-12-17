#!/usr/bin/env bash
# haproxy-cert-deploy.sh - certbot deploy hook for the manager HAProxy.
#
# Certbot runs this after the initial Let's Encrypt issuance and after every
# renewal (it lives in /etc/letsencrypt/renewal-hooks/deploy/); the manager
# bootstrap also invokes it directly on idempotent re-runs. It concatenates the
# Let's Encrypt fullchain + private key into the single PEM bundle HAProxy reads
# (/etc/haproxy/certs/api.pem), validates the HAProxy configuration, and then
# reloads (or starts) HAProxy. The previous bundle is restored if validation
# fails.
set -euo pipefail

ENV_FILE="${ENV_FILE:-/etc/ecommerce/manager.env}"
if [ -r "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi

CERT_DIR="${HAPROXY_CERT_DIR:-/etc/haproxy/certs}"
CERT_FILE="${HAPROXY_CERT_FILE:-${CERT_DIR}/api.pem}"
HAPROXY_BIN="${HAPROXY_BIN:-/usr/sbin/haproxy}"
HAPROXY_CONFIG="${HAPROXY_CONFIG:-/etc/haproxy/haproxy.cfg}"
SYSTEMCTL_BIN="${SYSTEMCTL_BIN:-systemctl}"

LINEAGE="${RENEWED_LINEAGE:-}"
if [ -z "$LINEAGE" ] && [ -n "${API_HOSTNAME:-}" ]; then
  LINEAGE="/etc/letsencrypt/live/${API_HOSTNAME}"
fi

log() { printf '[haproxy-cert-deploy] %s %s\n' "$(date -Is)" "$*"; }

if [ -z "$LINEAGE" ]; then
  log "ERROR: cannot determine certificate lineage (set RENEWED_LINEAGE or API_HOSTNAME in $ENV_FILE)"
  exit 1
fi
if [ ! -s "$LINEAGE/fullchain.pem" ] || [ ! -s "$LINEAGE/privkey.pem" ]; then
  log "ERROR: missing fullchain.pem or privkey.pem under $LINEAGE"
  exit 1
fi

install -d -m 0700 "$CERT_DIR"
umask 077

tmp="$(mktemp "${CERT_DIR}/.api.pem.XXXXXX")"
backup=""
cleanup() {
  if [ -n "${tmp:-}" ]; then
    rm -f "$tmp"
  fi
}
trap cleanup EXIT

cat "$LINEAGE/fullchain.pem" "$LINEAGE/privkey.pem" > "$tmp"
chmod 0600 "$tmp"

# Keep the current bundle so a failed configuration check can be rolled back.
if [ -s "$CERT_FILE" ]; then
  backup="$(mktemp "${CERT_DIR}/.api.pem.prev.XXXXXX")"
  chmod 0600 "$backup"
  cp -p "$CERT_FILE" "$backup"
fi

mv -f "$tmp" "$CERT_FILE"
tmp=""
chmod 0600 "$CERT_FILE"

if [ -f "$HAPROXY_CONFIG" ]; then
  if ! check_out="$("$HAPROXY_BIN" -c -f "$HAPROXY_CONFIG" 2>&1)"; then
    log "ERROR: haproxy -c failed with the new certificate bundle; rolling back:"
    printf '%s\n' "$check_out" >&2
    if [ -n "$backup" ] && [ -s "$backup" ]; then
      mv -f "$backup" "$CERT_FILE"
      backup=""
    fi
    exit 1
  fi
fi
if [ -n "$backup" ]; then
  rm -f "$backup"
fi

if "$SYSTEMCTL_BIN" is-active --quiet haproxy; then
  "$SYSTEMCTL_BIN" reload haproxy || "$SYSTEMCTL_BIN" restart haproxy
else
  "$SYSTEMCTL_BIN" start haproxy
fi
log "installed certificate bundle from $LINEAGE into $CERT_FILE and reloaded haproxy"
