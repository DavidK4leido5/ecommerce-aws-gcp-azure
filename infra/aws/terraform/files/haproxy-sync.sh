#!/usr/bin/env bash
# haproxy-sync.sh - render /etc/haproxy/haproxy.cfg from CAPI Machines, then validate
# and reload HAProxy. Run by haproxy-sync.timer every 10s on the manager instance.
#
# Discovery: CAPI Machine objects in the manager K3s cluster, namespace "capi",
# label cluster.x-k8s.io/cluster-name=<CLUSTER_NAME>. Standard CAPI labels decide
# the role: machines carrying the "cluster.x-k8s.io/control-plane" label are control
# planes; every other machine is a workload worker.
#   :6443 -> control-plane InternalIP:6443  (TCP/TLS passthrough, TLS-handshake health)
#   :443  -> all machines InternalIP:30080  (HTTPS terminated at HAProxy with
#            /etc/haproxy/certs/api.pem; HTTP backend, TCP connect health)
#            /ops* and /api/ops* require HTTP Basic Auth (userlist ops_users);
#            credentials come from /etc/haproxy/ops-basic-auth.env (root-only
#            0600, generated once by the bootstrap) and are substituted with
#            envsubst. The rendered config is root-only 0600 as well.
#   :80   -> ACME HTTP-01 webroot + 301 redirect to HTTPS (static rules in the template)
# Zero backends is a valid state (bootstrap): HAProxy still serves valid TLS on
# :443 (self-signed until certbot issues, Let's Encrypt afterwards) and returns
# 503 until machines appear. /etc/haproxy/certs/api.pem must exist before the
# rendered config passes "haproxy -c"; the manager bootstrap creates a temporary
# self-signed bundle first. If the K3s API is unreachable, the last good managed
# config is kept.
set -euo pipefail

ENV_FILE="${ENV_FILE:-/etc/ecommerce/manager.env}"
if [ -r "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi

CLUSTER_NAME="${CLUSTER_NAME:-ecommerce-workload}"
CAPI_NAMESPACE="${CAPI_NAMESPACE:-capi}"
CAPI_CLUSTER_LABEL="${CAPI_CLUSTER_LABEL:-cluster.x-k8s.io/cluster-name}"
KUBECTL_BIN="${KUBECTL_BIN:-/usr/local/bin/kubectl}"
KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
HAPROXY_BIN="${HAPROXY_BIN:-/usr/sbin/haproxy}"
HAPROXY_TEMPLATE="${HAPROXY_TEMPLATE:-/etc/haproxy/haproxy.cfg.tmpl}"
HAPROXY_CONFIG="${HAPROXY_CONFIG:-/etc/haproxy/haproxy.cfg}"
SYSTEMCTL_BIN="${SYSTEMCTL_BIN:-systemctl}"
LOCK_FILE="${LOCK_FILE:-/run/haproxy-sync.lock}"
export KUBECONFIG

log() { printf '[haproxy-sync] %s %s\n' "$(date -Is)" "$*"; }

# Ops dashboard basic auth (root-only 0600, generated once by bootstrap). Fail
# closed when the file or its values are missing/invalid: never render an empty
# userlist. Passwords are restricted to URL-safe characters so they are safe to
# substitute into the single-quoted HAProxy userlist entry.
OPS_AUTH_ENV_FILE="${OPS_AUTH_ENV_FILE:-/etc/haproxy/ops-basic-auth.env}"
if [ ! -r "$OPS_AUTH_ENV_FILE" ]; then
  log "ERROR: missing readable ops basic-auth env file: $OPS_AUTH_ENV_FILE (run /usr/local/sbin/ecommerce-manager-bootstrap.sh to generate it)"
  exit 1
fi
# Reject anything other than comments and the two URL-safe credential assignments
# before sourcing the file.
if grep -Eqv '^(#.*|OPS_AUTH_USER=[A-Za-z0-9._-]{1,32}|OPS_AUTH_PASSWORD=[A-Za-z0-9_-]{16,128})?$' "$OPS_AUTH_ENV_FILE"; then
  log "ERROR: $OPS_AUTH_ENV_FILE contains unexpected content (expected only comments and OPS_AUTH_USER / OPS_AUTH_PASSWORD assignments)"
  exit 1
fi
# shellcheck disable=SC1090
if ! . "$OPS_AUTH_ENV_FILE"; then
  log "ERROR: failed to source ops basic-auth env file: $OPS_AUTH_ENV_FILE"
  exit 1
fi
OPS_AUTH_USER="${OPS_AUTH_USER:-}"
OPS_AUTH_PASSWORD="${OPS_AUTH_PASSWORD:-}"
if ! [[ "$OPS_AUTH_USER" =~ ^[A-Za-z0-9._-]{1,32}$ ]]; then
  log "ERROR: OPS_AUTH_USER in $OPS_AUTH_ENV_FILE is missing or invalid (allowed: letters, digits, dot, underscore, hyphen; 1-32 chars)"
  exit 1
fi
if ! [[ "$OPS_AUTH_PASSWORD" =~ ^[A-Za-z0-9_-]{16,128}$ ]]; then
  log "ERROR: OPS_AUTH_PASSWORD in $OPS_AUTH_ENV_FILE is missing or invalid (expected 16-128 URL-safe characters)"
  exit 1
fi
export OPS_AUTH_USER OPS_AUTH_PASSWORD

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "another sync is already running; skipping"
  exit 0
fi

config_is_valid() {
  [ -f "$HAPROXY_CONFIG" ] && grep -q '^# managed-by: haproxy-sync' "$HAPROXY_CONFIG" \
    && "$HAPROXY_BIN" -c -f "$HAPROXY_CONFIG" >/dev/null 2>&1
}

api_ok=1
machines_json=""
if ! machines_json="$("$KUBECTL_BIN" get machines.cluster.x-k8s.io -n "$CAPI_NAMESPACE" -l "${CAPI_CLUSTER_LABEL}=${CLUSTER_NAME}" -o json 2>/dev/null)"; then
  api_ok=0
  machines_json=""
fi

if [ "$api_ok" -eq 0 ]; then
  if config_is_valid; then
    log "kubectl unavailable (K3s starting?); keeping current HAProxy config"
    exit 0
  fi
  log "kubectl unavailable and no valid managed config yet; rendering zero-backend config"
  machines_json='{"items":[]}'
fi

entries=""
if ! entries="$(printf '%s' "$machines_json" | jq -r '
  .items[]
  | select((.metadata.deletionTimestamp // "") == "")
  | select((.status.phase // "Running") != "Failed")
  | . as $m
  | ([ $m.status.addresses[]? | select(.type == "InternalIP") | .address ] | .[0] // "") as $ip
  | select($ip != "")
  | (if (($m.metadata.labels // {}) | has("cluster.x-k8s.io/control-plane")) then "control-plane" else "worker" end) + " " + $ip
')"; then
  log "failed to parse CAPI Machine list; keeping current HAProxy config"
  exit 0
fi
entries="$(printf '%s\n' "$entries" | sed '/^[[:space:]]*$/d' | sort -u)"

api_servers=""
web_servers=""
api_count=0
web_count=0
while IFS=' ' read -r role ip; do
  [ -n "${role:-}" ] || continue
  case "$ip" in
    *[!0-9.]*|'') log "ignoring machine with invalid InternalIP: ${ip:-<empty>}"; continue ;;
  esac
  name="$(printf '%s' "$ip" | tr '.' '-')"
  if [ "$role" = "control-plane" ]; then
    api_servers+="    server cp-${name} ${ip}:6443 check check-ssl verify none"$'\n'
    api_count=$((api_count + 1))
  fi
  web_servers+="    server web-${name} ${ip}:30080 check"$'\n'
  web_count=$((web_count + 1))
done <<< "$entries"

[ -n "$api_servers" ] || api_servers="    # no control-plane machines yet; waiting for CAPI"$'\n'
[ -n "$web_servers" ] || web_servers="    # no workload machines yet; waiting for CAPI"$'\n'

# Substitute only the two ops auth placeholders; the __API_SERVERS__ /
# __WEB_SERVERS__ placeholders are handled by the line loop below.
if ! command -v envsubst >/dev/null 2>&1; then
  log "ERROR: envsubst not found (install gettext-base); cannot render ops basic-auth credentials"
  exit 1
fi
if ! templated="$(envsubst '${OPS_AUTH_USER} ${OPS_AUTH_PASSWORD}' < "$HAPROXY_TEMPLATE")"; then
  log "ERROR: envsubst failed while rendering $HAPROXY_TEMPLATE"
  exit 1
fi

rendered=""
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    *'__API_SERVERS__'*) rendered+="${api_servers}" ;;
    *'__WEB_SERVERS__'*) rendered+="${web_servers}" ;;
    *) rendered+="${line}"$'\n' ;;
  esac
done <<< "$templated"

tmp="$(mktemp "${HAPROXY_CONFIG}.sync.XXXXXX")"
cleanup() {
  if [ -n "${tmp:-}" ]; then
    rm -f "$tmp"
  fi
}
trap cleanup EXIT

printf '%s' "$rendered" > "$tmp"
chown root:root "$tmp" 2>/dev/null || true
# The rendered config embeds the plaintext ops password (userlist ops_users): keep
# it root-only. HAProxy starts as root, reads the config, then drops privileges.
chmod 0600 "$tmp"

if ! check_out="$("$HAPROXY_BIN" -c -f "$tmp" 2>&1)"; then
  log "rendered config FAILED haproxy -c; keeping current config:"
  printf '%s\n' "${check_out//$OPS_AUTH_PASSWORD/[REDACTED]}" >&2
  exit 1
fi

if [ -f "$HAPROXY_CONFIG" ] && cmp -s "$tmp" "$HAPROXY_CONFIG"; then
  if ! "$SYSTEMCTL_BIN" is-active --quiet haproxy; then
    log "config unchanged (${api_count} control-plane, ${web_count} workload); starting haproxy"
    "$SYSTEMCTL_BIN" start haproxy
  else
    log "config unchanged (${api_count} control-plane, ${web_count} workload)"
  fi
  exit 0
fi

mv -f "$tmp" "$HAPROXY_CONFIG"
tmp=""
log "rendered config (${api_count} control-plane, ${web_count} workload); reloading haproxy"
if "$SYSTEMCTL_BIN" is-active --quiet haproxy; then
  "$SYSTEMCTL_BIN" reload haproxy || "$SYSTEMCTL_BIN" restart haproxy
else
  "$SYSTEMCTL_BIN" start haproxy
fi
