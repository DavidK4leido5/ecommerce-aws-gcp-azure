#!/usr/bin/env bash
# aws-up.sh - one-command recreate + redeploy of the AWS ecommerce stack.
#
# Usage (run from the repo root in Git Bash on Windows; bash on Linux/macOS):
#   bash infra/aws/scripts/aws-up.sh                          # confirm, then create everything
#   bash infra/aws/scripts/aws-up.sh --yes                    # non-interactive (already reviewed)
#   bash infra/aws/scripts/aws-up.sh --resume --yes           # continue after a failure at the next step
#   bash infra/aws/scripts/aws-up.sh --from deploy-app --yes  # re-run from a specific step
#   bash infra/aws/scripts/aws-up.sh --skip-pages --yes       # skip gh variable + Pages workflow
#   bash infra/aws/scripts/aws-up.sh --without-cluster-autoscaler --yes  # HPA-only, no EC2 node autoscaling
#   bash infra/aws/scripts/aws-up.sh --help
#
# Steps (idempotent; completed steps are recorded in infra/aws/generated/aws-up.state):
#   terraform          terraform init + terraform apply -auto-approve in infra/aws/terraform
#   wait-manager       wait for SSH, cloud-init/bootstrap, K3s Ready, HAProxy + trusted Let's
#                      Encrypt TLS on 127.0.0.1:443, and API_HOSTNAME DNS -> manager EIP;
#                      copy ops basic-auth credentials to infra/aws/generated/ops-basic-auth.txt
#   sync-repo          clone or fast-forward the repo on the manager (~/ecommerce-aws-gcp-azure),
#                      copy infra/aws/generated/aws-outputs.env, stage GHCR_TOKEN if set
#   preflight          infra/aws/capi/preflight.sh
#   install-capi-tools infra/aws/scripts/install-capi-tools.sh
#   render-cluster     infra/aws/capi/render-cluster.sh
#   apply-cluster      infra/aws/scripts/apply-cluster.sh
#   install-addons     infra/aws/scripts/install-addons.sh [--without-cluster-autoscaler]
#   init-rds           infra/aws/scripts/init-rds.sh
#   deploy-app         infra/aws/scripts/deploy-app.sh
#   pages              gh variable set API_BASE_URL + gh workflow run frontend-pages.yml
#
# Ops basic auth (HAProxy /ops* and /api/ops* only, on the HTTPS frontend):
#   - The manager bootstrap generates OPS_AUTH_USER/OPS_AUTH_PASSWORD once in
#     /etc/haproxy/ops-basic-auth.env (root-only 0600); haproxy-sync.sh renders the
#     HAProxy userlist. Storefront and other /api/* routes stay public.
#   - wait-manager copies the credentials to infra/aws/generated/ops-basic-auth.txt
#     (mode 600, gitignored) without printing the password. If that local copy is
#     missing when a later step runs (for example after --resume), the next manager
#     step fetches it. Retrieve manually: ssh <key> ubuntu@<eip> 'sudo cat /etc/haproxy/ops-basic-auth.env'.
#
# Prerequisites:
#   - terraform >= 1.9 (PATH, portable .tools/terraform/terraform.exe, or TERRAFORM_BIN)
#   - AWS CLI v2 with usable credentials (same AWS_PROFILE / default chain as Terraform)
#   - ssh + scp and the private key at ssh_private_key_path in terraform.tfvars
#   - git clone of this repo; origin points at the GitHub repo (or set REPO_URL/GITHUB_REPO)
#   - gh authenticated with repo + workflow scopes (unless --skip-pages)
#   - infra/aws/terraform/terraform.tfvars populated: admin_cidr, ssh_key_name,
#     budget_alert_email (and acme_email or its budget_alert_email fallback). See
#     infra/aws/terraform/README.md. The repo must be pushed to GitHub (manager clones it).
#   - GHCR packages public, or export GHCR_TOKEN=<PAT read:packages> (optional GHCR_USERNAME).
#
# Cost guard: refuses to start when budget_alert_email is missing or enable_budget=false in
# terraform.tfvars (override only with --allow-no-budget). Prints the ~USD 150-155/month baseline (up to ~190-195 fully scaled out)
# full-stack estimate (ap-southeast-1) and warns when budget_limit_usd is 0 (Terraform then
# creates no AWS Budget) or below the estimate. Confirmation: type "yes" (skipped with --yes).
#
# Resume / failure behavior:
#   - Every step is logged to infra/aws/generated/logs/aws-up-<timestamp>.log.
#   - On failure the script prints the failed step, log path and the exact --resume command.
#   - --resume continues from the step after the last completed one (state: aws-up.state);
#     --from <step> restarts any step; a bare run starts from terraform and clears the state.
#   - If Terraform state/outputs are missing, --resume restarts from terraform.
#   - Terraform apply is resumable; a failed apply can simply be re-run with --resume.
#   - RDS data is non-persistent across aws-down/aws-up (aws-down destroys RDS without a snapshot).
#   - The API hostname is derived from the (possibly new) manager EIP. On every run the pages
#     step sets GitHub variable API_BASE_URL to the new output and triggers frontend-pages.yml.
#   - Steps run on the manager over SSH. If the local terminal dies mid-step, inspect the
#     manager (~/ecommerce-aws-gcp-azure, infra/aws/generated/) and re-run with --resume.
#   - Reads terraform.tfvars, the generated aws-outputs.env and the manager's
#     /etc/haproxy/ops-basic-auth.env; never .env or *.pem.
#
# Env overrides: TERRAFORM_BIN, REPO_URL, REPO_BRANCH, GITHUB_REPO, PAGES_REF (main),
#   MANAGER_REPO_DIR, GHCR_TOKEN, GHCR_USERNAME, GHCR_PACKAGES_PRIVATE, AWS_PROFILE (standard),
#   MANAGER_SSH_WAIT_TIMEOUT (600), MANAGER_READY_TIMEOUT (1200), POLL_INTERVAL (10),
#   CERT_GRACE (180), API_VERIFY_RETRIES (6), API_VERIFY_DELAY (5).
#   Run from Git Bash on Windows (WSL bash may not see the same ssh key path).
set -euo pipefail
# shellcheck source=lifecycle-lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lifecycle-lib.sh"

STEP_ORDER=(terraform wait-manager sync-repo preflight install-capi-tools render-cluster apply-cluster install-addons init-rds deploy-app pages)

ASSUME_YES=0
RESUME=0
FROM_STEP=""
SKIP_PAGES=0
WITH_AUTOSCALER=1
ALLOW_NO_BUDGET=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes|-y) ASSUME_YES=1; shift ;;
    --resume) RESUME=1; shift ;;
    --from)
      if [ "$#" -lt 2 ]; then die "--from requires a step name (one of: ${STEP_ORDER[*]})"; fi
      FROM_STEP="$2"
      shift 2 ;;
    --skip-pages) SKIP_PAGES=1; shift ;;
    --with-cluster-autoscaler) WITH_AUTOSCALER=1; shift ;;
    --without-cluster-autoscaler|--no-cluster-autoscaler) WITH_AUTOSCALER=0; shift ;;
    --allow-no-budget) ALLOW_NO_BUDGET=1; shift ;;
    -h|--help) print_usage_from_header; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

step_in_list() {
  local want="$1" s
  for s in "${STEP_ORDER[@]}"; do
    if [ "${s}" = "${want}" ]; then return 0; fi
  done
  return 1
}

if [ -n "${FROM_STEP}" ] && [ "${RESUME}" -eq 1 ]; then
  die "--from and --resume cannot be combined."
fi
if [ -n "${FROM_STEP}" ] && ! step_in_list "${FROM_STEP}"; then
  die "unknown --from step '${FROM_STEP}'. Valid steps: ${STEP_ORDER[*]}"
fi

init_logging "aws-up"
POLL_INTERVAL="${POLL_INTERVAL:-10}"
MANAGER_SSH_WAIT_TIMEOUT="${MANAGER_SSH_WAIT_TIMEOUT:-600}"
MANAGER_READY_TIMEOUT="${MANAGER_READY_TIMEOUT:-1200}"
CERT_GRACE="${CERT_GRACE:-180}"
API_VERIFY_RETRIES="${API_VERIFY_RETRIES:-6}"
API_VERIFY_DELAY="${API_VERIFY_DELAY:-5}"
PAGES_REF="${PAGES_REF:-main}"
OPS_AUTH_LOCAL_FILE="${GENERATED_DIR}/ops-basic-auth.txt"
OPS_AUTH_REMOTE_FILE="${OPS_AUTH_REMOTE_FILE:-/etc/haproxy/ops-basic-auth.env}"

GITHUB_REPO="${GITHUB_REPO:-}"
PAGES_RUN_URL=""
CURRENT_STEP=""
HINT_PRINTED=0

resume_suffix() {
  local s=""
  if [ "${ASSUME_YES}" -eq 1 ]; then s+=" --yes"; fi
  if [ "${SKIP_PAGES}" -eq 1 ]; then s+=" --skip-pages"; fi
  if [ "${WITH_AUTOSCALER}" -eq 0 ]; then s+=" --without-cluster-autoscaler"; fi
  if [ "${ALLOW_NO_BUDGET}" -eq 1 ]; then s+=" --allow-no-budget"; fi
  printf '%s' "${s}"
}

resume_command() {
  printf 'bash infra/aws/scripts/aws-up.sh --resume%s\n' "$(resume_suffix)"
}

resume_from_command() {
  printf 'bash infra/aws/scripts/aws-up.sh --from %s%s\n' "$1" "$(resume_suffix)"
}

on_exit() {
  local rc=$?
  if [ "${rc}" -ne 0 ] && [ -n "${CURRENT_STEP:-}" ] && [ "${HINT_PRINTED:-0}" -eq 0 ]; then
    printf '\n' >&2
    warn "aws-up failed during step '${CURRENT_STEP}' (exit ${rc})."
    warn "Log file: ${LOG_FILE:-<none>}"
    warn "Fix the issue above, then resume with:"
    warn "  $(resume_command)"
    warn "Or restart this step: $(resume_from_command "${CURRENT_STEP}")"
  fi
}
trap on_exit EXIT
trap 'exit 130' INT

# -----------------------------------------------------------------------------------
# Preflight
# -----------------------------------------------------------------------------------
section "Preflight"
require_cmd ssh scp git
ensure_aws_cli
if [ "${SKIP_PAGES}" -eq 0 ]; then require_cmd gh; fi
resolve_terraform
if [ ! -d "${TERRAFORM_DIR}" ]; then die "Terraform directory not found: ${TERRAFORM_DIR}"; fi
if [ ! -f "${TFVARS_FILE}" ]; then
  die "Terraform tfvars not found: ${TFVARS_FILE}. Copy infra/aws/terraform/terraform.tfvars.example to terraform.tfvars and fill admin_cidr, ssh_key_name, budget_alert_email (see infra/aws/terraform/README.md)."
fi
mkdir -p "${GENERATED_DIR}" "${LOG_DIR}"
tf_ver="$("${TERRAFORM_BIN}" version | head -n 1)"
log "Terraform: ${tf_ver} (${TERRAFORM_BIN})"
log "Repo root: ${REPO_ROOT}"

# --- terraform.tfvars inputs: required admin_cidr + cost guard ---------------------
ADMIN_CIDR="$(tfvars_value admin_cidr)"
if [ -z "${ADMIN_CIDR}" ]; then
  die "admin_cidr is empty/missing in ${TFVARS_FILE}. Set your current public IP CIDR (e.g. 203.0.113.10/32; 0.0.0.0/0 is rejected)."
fi
BUDGET_EMAIL="$(tfvars_value budget_alert_email)"
ENABLE_BUDGET="$(tfvars_value enable_budget)"
BUDGET_LIMIT="$(tfvars_value budget_limit_usd)"
ACME_EMAIL="$(tfvars_value acme_email)"
if [ -z "${ACME_EMAIL}" ]; then ACME_EMAIL="${BUDGET_EMAIL}"; fi
AWS_REGION="$(tfvars_value aws_region)"
AWS_REGION="${AWS_REGION:-ap-southeast-1}"
case "${AWS_REGION}" in ''|*[!a-z0-9-]*) die "invalid aws_region '${AWS_REGION}' in ${TFVARS_FILE}" ;; esac

if [ -z "${BUDGET_EMAIL}" ]; then
  if [ "${ALLOW_NO_BUDGET}" -eq 1 ]; then
    warn "budget_alert_email is empty; continuing because --allow-no-budget was passed (no AWS Budget will be created)."
  else
    die "No budget_alert_email in ${TFVARS_FILE}. Set a cost-alert email (it is also the Let's Encrypt ACME contact when acme_email is empty), or pass --allow-no-budget to override."
  fi
elif [ "${ENABLE_BUDGET}" = "false" ]; then
  if [ "${ALLOW_NO_BUDGET}" -eq 1 ]; then
    warn "enable_budget=false in ${TFVARS_FILE}; continuing because --allow-no-budget was passed."
  else
    die "enable_budget=false in ${TFVARS_FILE}. Set enable_budget = true with budget_alert_email, or pass --allow-no-budget to override."
  fi
fi
if [ -z "${ACME_EMAIL}" ]; then
  die "Neither acme_email nor budget_alert_email is set in ${TFVARS_FILE}; Let's Encrypt requires a contact email and Terraform plan will fail. Set acme_email or budget_alert_email."
fi
log "Cost guard: budget email=${BUDGET_EMAIL:-<unset>}; budget_limit_usd=${BUDGET_LIMIT:-<unset>}; enable_budget=${ENABLE_BUDGET:-true}; ACME email=${ACME_EMAIL}"
if [ -z "${BUDGET_LIMIT}" ]; then
  warn "budget_limit_usd is missing in ${TFVARS_FILE}; Terraform's default (100) may apply."
else
  case "${BUDGET_LIMIT}" in
    0|0.0|0.00)
      warn "budget_limit_usd='${BUDGET_LIMIT}' in ${TFVARS_FILE}: Terraform creates NO AWS Budget (a positive limit such as \"100\" enables 80%/100% email alerts). Rely on the cost warning and aws-down.sh." ;;
    *)
      if awk -v n="${BUDGET_LIMIT}" 'BEGIN { exit !(n + 0 < 150) }'; then
        warn "budget_limit_usd=${BUDGET_LIMIT} is below the estimated full-stack on-demand cost (~USD 150-155/month baseline, up to ~190-195 fully scaled out); alerts may fire immediately."
      fi ;;
  esac
fi

# --- SSH key sanity (warn early; MANAGER_SSH_COMMAND is applied from Terraform) ----
SSH_KEY_TFVARS="$(tfvars_value ssh_private_key_path)"
if [ -n "${SSH_KEY_TFVARS}" ]; then
  SSH_KEY_EXPANDED="${SSH_KEY_TFVARS}"
  case "${SSH_KEY_TFVARS}" in
    \~/*) SSH_KEY_EXPANDED="${HOME}/${SSH_KEY_TFVARS:2}" ;;
  esac
  if [ ! -r "${SSH_KEY_EXPANDED}" ]; then
    warn "SSH private key '${SSH_KEY_EXPANDED}' (ssh_private_key_path in ${TFVARS_FILE}) is not readable from this shell; SSH to the manager will fail. Put the key there or fix the path in terraform.tfvars (it also formats MANAGER_SSH_COMMAND)."
  else
    log "SSH key: ${SSH_KEY_EXPANDED}"
  fi
fi

# --- AWS identity ----------------------------------------------------------------
check_aws_identity

# --- repo / branch / GitHub repo -------------------------------------------------
ORIGIN_URL="$(local_origin_url)"
REPO_URL="${REPO_URL:-}"
if [ -z "${REPO_URL}" ]; then
  if [ -z "${ORIGIN_URL}" ]; then die "No git remote 'origin' in ${REPO_ROOT} and REPO_URL is not set; cannot clone the repo on the manager."; fi
  REPO_URL="$(repo_url_https "${ORIGIN_URL}")"
fi
REPO_BRANCH="${REPO_BRANCH:-}"
if [ -z "${REPO_BRANCH}" ]; then
  REPO_BRANCH="$(git -C "${REPO_ROOT}" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
fi
if [ -z "${REPO_BRANCH}" ] || [ "${REPO_BRANCH}" = "HEAD" ]; then REPO_BRANCH="main"; fi
case "${REPO_BRANCH}" in ''|*[!A-Za-z0-9._/-]*) die "invalid REPO_BRANCH '${REPO_BRANCH}'" ;; esac
log "Repo for manager: ${REPO_URL} (branch ${REPO_BRANCH}, dir ${MANAGER_REPO_DIR})"

if [ -z "${GITHUB_REPO}" ]; then GITHUB_REPO="$(github_repo_slug "${ORIGIN_URL}")"; fi
if [ "${SKIP_PAGES}" -eq 0 ]; then
  if [ -z "${GITHUB_REPO}" ]; then
    die "Cannot determine the GitHub repo from git remote origin ('${ORIGIN_URL}'). Set GITHUB_REPO=owner/repo or pass --skip-pages."
  fi
  case "${GITHUB_REPO}" in */*) ;; *) die "GITHUB_REPO must be owner/repo (got '${GITHUB_REPO}')" ;; esac
  log "GitHub repo (Pages): ${GITHUB_REPO}"
  if ! gh auth status >/dev/null 2>&1; then die "gh is not authenticated. Run 'gh auth login' (repo + workflow scopes), or pass --skip-pages."; fi
elif [ -n "${GITHUB_REPO}" ]; then
  log "GitHub repo (Pages wiring skipped): ${GITHUB_REPO}"
fi

# -----------------------------------------------------------------------------------
# Resume / --from planning
# -----------------------------------------------------------------------------------
section "Planning"
START_INDEX=0
if [ -n "${FROM_STEP}" ]; then
  i=0
  for s in "${STEP_ORDER[@]}"; do
    if [ "${s}" = "${FROM_STEP}" ]; then START_INDEX="${i}"; break; fi
    i=$((i + 1))
  done
  rm -f "${STATE_FILE}"
  if [ "${START_INDEX}" -gt 0 ]; then
    printf '%s\n' "${STEP_ORDER[$((START_INDEX - 1))]}" > "${STATE_FILE}"
  fi
  log "Restarting from step: ${FROM_STEP}"
elif [ "${RESUME}" -eq 1 ]; then
  last=""
  if [ -f "${STATE_FILE}" ]; then last="$(tail -n 1 "${STATE_FILE}" | tr -d '\r\n')"; fi
  if [ -z "${last}" ]; then
    log "No resume state found (${STATE_FILE}); starting from step 'terraform'."
  else
    found=0
    i=0
    for s in "${STEP_ORDER[@]}"; do
      if [ "${s}" = "${last}" ]; then START_INDEX=$((i + 1)); found=1; break; fi
      i=$((i + 1))
    done
    if [ "${found}" -ne 1 ]; then
      warn "Unknown step '${last}' in ${STATE_FILE}; restarting from step 'terraform'."
      START_INDEX=0
      rm -f "${STATE_FILE}"
    elif [ "${START_INDEX}" -ge "${#STEP_ORDER[@]}" ]; then
      section "Resume"
      log "All steps are already marked complete in ${STATE_FILE} (last completed: ${last})."
      log "Nothing to do. To re-run everything: bash infra/aws/scripts/aws-up.sh$(resume_suffix)"
      log "To re-run only GitHub Pages wiring: bash infra/aws/scripts/aws-up.sh --from pages$(resume_suffix)"
      if [ ! -s "${OPS_AUTH_LOCAL_FILE}" ]; then
        log "Ops basic-auth credentials are not saved locally yet (${OPS_AUTH_LOCAL_FILE})."
        log "Retrieve them from the manager with: sudo cat ${OPS_AUTH_REMOTE_FILE}"
        log "Or re-run the remaining steps with: bash infra/aws/scripts/aws-up.sh --from wait-manager$(resume_suffix)"
      fi
      exit 0
    fi
  fi
else
  rm -f "${STATE_FILE}"
fi

if [ "${START_INDEX}" -gt 0 ]; then
  if [ ! -s "${OUTPUTS_FILE}" ] || ! tf_state_present; then
    if [ -n "${FROM_STEP}" ]; then
      die "Cannot start from '${FROM_STEP}': ${OUTPUTS_FILE} or Terraform state is missing. Apply Terraform first or use --from terraform."
    fi
    warn "Resume state expects completed Terraform, but generated outputs or Terraform state are missing; restarting from step 'terraform'."
    START_INDEX=0
    rm -f "${STATE_FILE}"
  fi
fi

STEPS_TO_RUN=()
for ((i = START_INDEX; i < ${#STEP_ORDER[@]}; i++)); do
  STEPS_TO_RUN+=( "${STEP_ORDER[$i]}" )
done
log "Steps to run: ${STEPS_TO_RUN[*]}"

# -----------------------------------------------------------------------------------
# Confirmation
# -----------------------------------------------------------------------------------
PAGES_PLAN="set GitHub variable API_BASE_URL on ${GITHUB_REPO:-<unset>} and trigger frontend-pages.yml (ref ${PAGES_REF})"
if [ "${SKIP_PAGES}" -eq 1 ]; then PAGES_PLAN="SKIPPED (--skip-pages); wire API_BASE_URL + frontend-pages.yml manually afterwards"; fi
CONFIRM_TEXT="$(cat <<EOF
Bring up / redeploy the AWS stack in ${AWS_REGION} (account ${AWS_ACCOUNT}) and refresh GitHub Pages.
  Steps to run : ${STEPS_TO_RUN[*]}
  Terraform    : init + apply -auto-approve in ${TERRAFORM_DIR}
  Cost         : ~USD 150-155/month baseline (up to ~190-195 fully scaled out) on-demand for the full stack (ap-southeast-1); destroy when idle
  Budget       : email='${BUDGET_EMAIL:-<unset>}', limit='${BUDGET_LIMIT:-<unset>}', enable_budget='${ENABLE_BUDGET:-true}'
  GitHub Pages : ${PAGES_PLAN}
  Log file     : ${LOG_FILE}
RDS is created fresh (data from a previous stack is not restored).
EOF
)"
confirm_action "${CONFIRM_TEXT}"

# -----------------------------------------------------------------------------------
# Manager helpers and step implementations
# -----------------------------------------------------------------------------------
# Copy the HAProxy ops basic-auth credentials from the manager without printing or
# logging the password. Missing remote credentials are a warning, not a failed step:
# the deployment does not depend on the local copy and sudo cat remains available.
ops_auth_local_username() {
  sed -n 's/^OPS_AUTH_USER=//p' "${OPS_AUTH_LOCAL_FILE}" 2>/dev/null | tail -n 1
}

fetch_ops_basic_auth() {
  local force="${1:-0}" content user tmp=""
  if [ "${force}" -ne 1 ] && [ -s "${OPS_AUTH_LOCAL_FILE}" ]; then
    return 0
  fi
  if ! content="$(ssh_run "sudo -n cat $(printf '%q' "${OPS_AUTH_REMOTE_FILE}")" 2>/dev/null)"; then
    warn "Could not read ops basic-auth credentials on the manager (${OPS_AUTH_REMOTE_FILE})."
    warn "Existing managers created before this change do not receive updated user-data automatically: copy the current bootstrap.sh, haproxy-sync.sh and haproxy.cfg.tmpl from infra/aws/terraform/files/ to /usr/local/sbin and /etc/haproxy, then run 'sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh'."
    warn "You can always read the credentials on the manager with: sudo cat ${OPS_AUTH_REMOTE_FILE}"
    return 0
  fi
  if ! grep -Eq '^OPS_AUTH_USER=[A-Za-z0-9._-]{1,32}$' <<< "${content}" \
    || ! grep -Eq '^OPS_AUTH_PASSWORD=[A-Za-z0-9_-]{16,128}$' <<< "${content}"; then
    warn "Unexpected content in ${OPS_AUTH_REMOTE_FILE} on the manager; not saving ops basic-auth credentials locally."
    return 0
  fi
  user="$(printf '%s\n' "${content}" | sed -n 's/^OPS_AUTH_USER=//p' | tail -n 1)"
  mkdir -p "${GENERATED_DIR}"
  tmp="${OPS_AUTH_LOCAL_FILE}.tmp.$$"
  ( umask 077; printf '%s\n' "${content}" > "${tmp}" )
  chmod 600 "${tmp}"
  mv -f "${tmp}" "${OPS_AUTH_LOCAL_FILE}"
  log "Ops basic-auth credentials saved to ${OPS_AUTH_LOCAL_FILE} (mode 600, gitignored; username: ${user})"
  log "  Retrieve from the manager: ${MANAGER_SSH_COMMAND} 'sudo cat ${OPS_AUTH_REMOTE_FILE}'"
  log "  Local copy: cat ${OPS_AUTH_LOCAL_FILE} (never commit or paste it into CI logs)"
  return 0
}

ensure_manager_ssh() {
  load_outputs
  require_outputs MANAGER_SSH_COMMAND MANAGER_PUBLIC_IP API_BASE_URL API_HOSTNAME
  ssh_configure
  fetch_ops_basic_auth
}

run_manager_step() {
  local script="$1" arg cmd
  shift
  cmd="bash $(printf '%q' "${script}")"
  for arg in "$@"; do cmd+=" $(printf '%q' "${arg}")"; done
  run_logged ssh_run "set -euo pipefail; cd $(printf '%q' "${MANAGER_REPO_DIR}"); ${cmd}"
}

step_terraform() {
  log "Running Terraform init + apply in ${TERRAFORM_DIR} (15-25 min; manager cloud-init runs afterwards)..."
  if ! run_logged tf_run init -input=false -no-color; then
    warn "terraform init failed."
    return 1
  fi
  if ! run_logged tf_run apply -auto-approve -input=false -no-color; then
    warn "terraform apply failed."
    return 1
  fi
  if [ ! -s "${OUTPUTS_FILE}" ]; then
    die "terraform apply finished but ${OUTPUTS_FILE} was not written. Check the local_file.aws_outputs_env resource and re-run."
  fi
  load_outputs
  require_outputs API_BASE_URL API_HOSTNAME MANAGER_PUBLIC_IP MANAGER_SSH_COMMAND CLUSTER_NAME AWS_REGION GITHUB_PAGES_ORIGIN
  if [ "${API_BASE_URL}" != "https://${API_HOSTNAME}" ]; then
    die "unexpected Terraform outputs: API_BASE_URL='${API_BASE_URL}', API_HOSTNAME='${API_HOSTNAME}' (expected API_BASE_URL=https://<API_HOSTNAME>). Make sure the current Terraform code (self-hosted TLS, no CloudFront) is applied."
  fi
  log "Terraform apply complete:"
  log "  Manager EIP  : ${MANAGER_PUBLIC_IP}"
  log "  API base URL : ${API_BASE_URL}"
  log "  API hostname : ${API_HOSTNAME}"
  log "  RDS endpoint : ${RDS_ENDPOINT:-<unknown>}"
}

manager_ready_probe() {
  local cmd out rc=0
  cmd="bash -s -- $(printf '%q' "${API_HOSTNAME}") $(printf '%q' "${MANAGER_PUBLIC_IP}")"
  out="$(ssh_run "${cmd}" 2>/dev/null <<'REMOTE'
set -u
API_HOSTNAME="$1"
EIP="$2"
export KUBECONFIG="$HOME/.kube/config"
# Match the bootstrap script and the certbot binary itself. Do not use a bare 'certbot' pattern:
# acme-webroot runs "python3 -m http.server ... --directory /var/www/certbot", so a bare
# certbot substring matches that helper forever and wait-manager never becomes ready.
if pgrep -f 'ecommerce-manager-bootstrap|bin/certbot( |$)' >/dev/null 2>&1; then echo "bootstrap/certbot still running"; exit 1; fi
ci="$(cloud-init status 2>/dev/null || true)"
case "$ci" in
  *"status: error"*|*"status: degraded"*) echo "cloud-init reported an error: $(printf '%s' "$ci" | tr '\n' ' ')"; exit 2 ;;
  *"status: done"*) : ;;
  *) echo "cloud-init not finished yet"; exit 1 ;;
esac
if ! grep -q 'bootstrap complete' /var/log/ecommerce-bootstrap.log 2>/dev/null; then
  if ! sudo -n grep -q 'bootstrap complete' /var/log/ecommerce-bootstrap.log 2>/dev/null; then
    echo "bootstrap log has no 'bootstrap complete' marker yet"; exit 1
  fi
fi
if ! kubectl get nodes --no-headers 2>/dev/null | grep -qw Ready; then echo "manager K3s node not Ready yet"; exit 1; fi
if ! systemctl is-active --quiet haproxy; then echo "haproxy is not active"; exit 1; fi
if ! command -v getent >/dev/null 2>&1; then echo "getent is missing on the manager"; exit 2; fi
ips="$(getent ahostsv4 "$API_HOSTNAME" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' || true)"
if ! grep -Fqw "$EIP" <<< "$ips"; then echo "DNS: $API_HOSTNAME resolves to '${ips:-<none>}', expected $EIP"; exit 3; fi
code="$(curl -sS --max-time 10 --resolve "$API_HOSTNAME:443:127.0.0.1" -o /dev/null -w '%{http_code}' "https://$API_HOSTNAME/" 2>/dev/null || true)"
case "$code" in
  [1-5][0-9][0-9]) echo "manager ready (K3s Ready, HAProxy active, DNS -> $EIP, trusted TLS cert for $API_HOSTNAME, HTTP $code)"; exit 0 ;;
  *) echo "DNS/TLS: trusted Let's Encrypt certificate for $API_HOSTNAME not served yet on 127.0.0.1:443 (curl code '${code:-none}'; bootstrap complete)"; exit 3 ;;
esac
REMOTE
)" || rc=$?
  printf '%s\n' "${out}" | tr -d '\r' | tail -n 1
  return "${rc}"
}

show_manager_diagnostics() {
  log "Manager diagnostics (tails):"
  run_logged ssh_run 'echo "--- cloud-init status ---"; cloud-init status 2>&1 || true; echo "--- cloud-init-output.log (tail) ---"; sudo tail -n 40 /var/log/cloud-init-output.log 2>&1 || true; echo "--- ecommerce-bootstrap.log (tail) ---"; sudo tail -n 60 /var/log/ecommerce-bootstrap.log 2>&1 || true; echo "--- letsencrypt.log (tail) ---"; sudo tail -n 30 /var/log/letsencrypt/letsencrypt.log 2>&1 || true' || true
}

wait_for_ssh() {
  local timeout deadline
  timeout="${MANAGER_SSH_WAIT_TIMEOUT}"
  deadline=$(( $(date +%s) + timeout ))
  log "Waiting for SSH to manager ${SSH_TARGET} (timeout ${timeout}s)..."
  until ssh_run "true" >/dev/null 2>&1; do
    if [ "$(date +%s)" -ge "${deadline}" ]; then
      die "SSH to the manager was not ready after ${timeout}s (${SSH_TARGET}). Check: AWS security group allows tcp/22 from admin_cidr; ssh_private_key_path/ssh_key_name in ${TFVARS_FILE}; the manager is still booting (cloud-init takes 3-6 min). Then resume: $(resume_command)"
    fi
    sleep "${POLL_INTERVAL}"
  done
  log "SSH reachable: ${SSH_TARGET}"
}

wait_for_manager_ready() {
  local timeout deadline graceline=0 rc out last
  timeout="${MANAGER_READY_TIMEOUT}"
  deadline=$(( $(date +%s) + timeout ))
  last=""
  log "Waiting for manager bootstrap + Let's Encrypt TLS + DNS for ${API_HOSTNAME} (timeout ${timeout}s; cloud-init takes 3-6 min)..."
  while :; do
    rc=0
    out="$(manager_ready_probe 2>&1)" || rc=$?
    out="$(printf '%s' "${out}" | tr -d '\r' | tail -n 1)"
    if [ "${rc}" -eq 0 ]; then
      log "${out}"
      return 0
    fi
    if [ "${rc}" -eq 2 ]; then
      warn "Manager bootstrap reported an error: ${out}"
      show_manager_diagnostics
      die "Manager bootstrap failed. Fix the error shown above on the manager (candidate: sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh after checking /var/log/cloud-init-output.log), then resume: $(resume_command)"
    fi
    if [ "${rc}" -eq 255 ]; then out="SSH not reachable yet"; fi
    if [ "${rc}" -eq 3 ]; then
      if [ "${graceline}" -eq 0 ]; then graceline=$(( $(date +%s) + CERT_GRACE )); fi
      if [ "$(date +%s)" -ge "${graceline}" ]; then
        warn "Manager bootstrap finished, but DNS/TLS for ${API_HOSTNAME} is still not ready: ${out}"
        show_manager_diagnostics
        die "Manager is up but a trusted Let's Encrypt certificate/DNS is not ready for ${API_HOSTNAME}. Fix DNS (default sslip.io should resolve to ${MANAGER_PUBLIC_IP}; a custom api_hostname needs an A record), confirm the manager SG allows tcp/80 + tcp/443 from 0.0.0.0/0, then run 'sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh' on the manager and resume: $(resume_command)"
      fi
    fi
    if [ "${out}" != "${last}" ]; then log "wait-manager: ${out}"; last="${out}"; fi
    if [ "$(date +%s)" -ge "${deadline}" ]; then
      warn "Timed out after ${timeout}s waiting for the manager: ${out}"
      show_manager_diagnostics
      die "Manager not ready after ${timeout}s. Inspect the logs above, then resume: $(resume_command)"
    fi
    sleep "${POLL_INTERVAL}"
  done
}

step_wait_manager() {
  load_outputs
  require_outputs MANAGER_PUBLIC_IP MANAGER_SSH_COMMAND API_BASE_URL API_HOSTNAME
  ssh_configure
  ssh_forget_host "${SSH_HOST}"
  wait_for_ssh
  wait_for_manager_ready
  fetch_ops_basic_auth 1
}

step_sync_repo() {
  ensure_manager_ssh
  local remote_dir_q repo_url_q branch_q sync_script
  remote_dir_q="$(printf '%q' "${MANAGER_REPO_DIR}")"
  repo_url_q="$(printf '%q' "${REPO_URL}")"
  branch_q="$(printf '%q' "${REPO_BRANCH}")"
  log "Syncing repo on manager: ${MANAGER_REPO_DIR} <- ${REPO_URL} (branch ${REPO_BRANCH})"
  sync_script="$(cat <<'REMOTE'
set -euo pipefail
REPO_DIR="$1"
REPO_URL="$2"
BRANCH="$3"
export GIT_TERMINAL_PROMPT=0
if [ -d "$REPO_DIR/.git" ]; then
  git -C "$REPO_DIR" remote set-url origin "$REPO_URL"
  git -C "$REPO_DIR" fetch --prune origin "$BRANCH"
  git -C "$REPO_DIR" checkout "$BRANCH"
  git -C "$REPO_DIR" pull --ff-only origin "$BRANCH"
else
  if [ -e "$REPO_DIR" ] && [ -n "$(ls -A "$REPO_DIR" 2>/dev/null || true)" ]; then
    echo "ERROR: $REPO_DIR exists but is not a git clone; move it aside or set MANAGER_REPO_DIR." >&2
    exit 1
  fi
  mkdir -p "$(dirname "$REPO_DIR")"
  git clone --branch "$BRANCH" --single-branch "$REPO_URL" "$REPO_DIR"
fi
git -C "$REPO_DIR" rev-parse --short HEAD
echo "repo ready at $REPO_DIR"
REMOTE
)"
  if ! run_logged ssh_run "bash -s -- ${remote_dir_q} ${repo_url_q} ${branch_q}" <<< "${sync_script}"; then
    warn "Could not clone/pull the repository on the manager."
    warn "If the GitHub repo is private, clone it once on the manager with your credentials to ${MANAGER_REPO_DIR} (or set REPO_URL to a URL the manager can fetch), then re-run with --resume."
    return 1
  fi
  if ! run_logged ssh_run "mkdir -p $(printf '%q' "${MANAGER_REPO_DIR}/infra/aws/generated") && chmod 700 $(printf '%q' "${MANAGER_REPO_DIR}/infra/aws/generated")"; then
    warn "Could not create ${MANAGER_REPO_DIR}/infra/aws/generated on the manager."
    return 1
  fi
  if ! scp_to_manager "${OUTPUTS_FILE}" "${MANAGER_REPO_DIR}/infra/aws/generated/aws-outputs.env"; then
    warn "Could not copy ${OUTPUTS_FILE} to the manager."
    return 1
  fi
  if ! run_logged ssh_run "chmod 600 $(printf '%q' "${MANAGER_REPO_DIR}/infra/aws/generated/aws-outputs.env")"; then
    warn "Could not chmod the outputs file on the manager."
    return 1
  fi
  if [ -n "${GHCR_TOKEN:-}" ]; then
    log "GHCR_TOKEN is set: staging pull credentials on the manager (mode 600; removed after deploy-app.sh succeeds)"
    if ! printf 'GHCR_TOKEN=%q\nGHCR_USERNAME=%q\n' "${GHCR_TOKEN}" "${GHCR_USERNAME:-davidk4leido5}" | ssh_run "umask 077; cat > $(printf '%q' "${MANAGER_REPO_DIR}/infra/aws/generated/ghcr.env")"; then
      warn "Could not stage GHCR credentials on the manager."
      return 1
    fi
    log "GHCR credentials staged on the manager (not echoed; token kept out of logs and process args)."
  else
    ssh_run "rm -f $(printf '%q' "${MANAGER_REPO_DIR}/infra/aws/generated/ghcr.env")" >/dev/null 2>&1 || true
  fi
  log "Repo and Terraform outputs are ready on the manager."
}

step_preflight() {
  ensure_manager_ssh
  run_manager_step "infra/aws/capi/preflight.sh"
}

step_install_capi_tools() {
  ensure_manager_ssh
  run_manager_step "infra/aws/scripts/install-capi-tools.sh"
}

step_render_cluster() {
  ensure_manager_ssh
  run_manager_step "infra/aws/capi/render-cluster.sh"
}

step_apply_cluster() {
  ensure_manager_ssh
  run_manager_step "infra/aws/scripts/apply-cluster.sh"
}

step_install_addons() {
  ensure_manager_ssh
  if [ "${WITH_AUTOSCALER}" -eq 0 ]; then
    run_manager_step "infra/aws/scripts/install-addons.sh" --without-cluster-autoscaler
  else
    run_manager_step "infra/aws/scripts/install-addons.sh"
  fi
}

step_init_rds() {
  ensure_manager_ssh
  run_manager_step "infra/aws/scripts/init-rds.sh"
}

step_deploy_app() {
  ensure_manager_ssh
  local ghcr_env pre
  ghcr_env="${MANAGER_REPO_DIR}/infra/aws/generated/ghcr.env"
  pre=""
  if ssh_run "test -f $(printf '%q' "${ghcr_env}")" >/dev/null 2>&1; then
    pre="set -a; . $(printf '%q' "${ghcr_env}"); set +a; "
  fi
  if ! run_logged ssh_run "set -euo pipefail; cd $(printf '%q' "${MANAGER_REPO_DIR}"); ${pre}bash infra/aws/scripts/deploy-app.sh"; then
    warn "deploy-app.sh failed; staged GHCR credentials (if any) were kept on the manager for retry."
    return 1
  fi
  ssh_run "rm -f $(printf '%q' "${ghcr_env}")" >/dev/null 2>&1 || true
}

step_pages() {
  load_outputs
  require_outputs API_BASE_URL API_HOSTNAME GITHUB_PAGES_ORIGIN
  local api_base repo
  api_base="${API_BASE_URL%/}"
  repo="${GITHUB_REPO:-}"
  if [ -z "${repo}" ]; then repo="$(github_repo_slug "$(local_origin_url)")"; fi
  if [ "${SKIP_PAGES}" -eq 1 ]; then
    log "Skipping GitHub Pages wiring (--skip-pages). To wire it manually:"
    log "  gh variable set API_BASE_URL --repo ${repo:-<owner/repo>} --body '${api_base}'"
    log "  gh workflow run frontend-pages.yml --repo ${repo:-<owner/repo>} --ref ${PAGES_REF}"
    PAGES_RUN_URL=""
    return 0
  fi
  if [ -z "${repo}" ]; then die "Cannot determine the GitHub repo (set GITHUB_REPO=owner/repo)."; fi
  command -v gh >/dev/null 2>&1 || die "gh CLI not found on PATH; install gh and run 'gh auth login', or pass --skip-pages."
  log "Setting GitHub repo variable API_BASE_URL=${api_base} on ${repo}..."
  if ! run_logged gh variable set API_BASE_URL --repo "${repo}" --body "${api_base}"; then
    warn "gh variable set failed. Check 'gh auth status' and repository access (variables: write)."
    warn "Manual: gh variable set API_BASE_URL --repo ${repo} --body '${api_base}'"
    return 1
  fi
  log "Triggering frontend-pages.yml on ${repo} (ref ${PAGES_REF})..."
  if ! run_logged gh workflow run frontend-pages.yml --repo "${repo}" --ref "${PAGES_REF}"; then
    warn "gh workflow run failed."
    warn "Manual: gh workflow run frontend-pages.yml --repo ${repo} --ref ${PAGES_REF}"
    return 1
  fi
  PAGES_RUN_URL=""
  local attempt out run_url
  for ((attempt = 1; attempt <= 10; attempt++)); do
    out="$(gh run list --repo "${repo}" --workflow frontend-pages.yml --limit 1 --json databaseId,status,url --jq '.[0] | [.databaseId, .status, .url] | @tsv' 2>/dev/null | tr -d '\r' | head -n 1 || true)"
    if [ -n "${out}" ]; then
      run_url="$(printf '%s' "${out}" | awk -F '\t' '{print $3}')"
      if [ -n "${run_url}" ] && [ "${run_url}" != "null" ]; then
        PAGES_RUN_URL="${run_url}"
        log "Pages workflow run: ${out} (id/status/url)"
        break
      fi
    fi
    sleep 3
  done
  if [ -z "${PAGES_RUN_URL}" ]; then
    warn "Pages workflow was triggered, but its run URL could not be fetched yet. Check: gh run list --repo ${repo} --workflow frontend-pages.yml --limit 3"
  fi
}

run_step() {
  local name="$1" fn rc=0
  fn="step_${1//-/_}"
  CURRENT_STEP="${name}"
  section "Step: ${name}"
  if "${fn}"; then
    printf '%s\n' "${name}" > "${STATE_FILE}"
    log "Step '${name}' complete."
    CURRENT_STEP=""
    return 0
  else
    rc=$?
  fi
  warn "Step '${name}' failed (exit ${rc})."
  log "Log file: ${LOG_FILE}"
  log "Fix the issue above, then resume with:"
  log "  $(resume_command)"
  log "Or restart this step: $(resume_from_command "${name}")"
  HINT_PRINTED=1
  CURRENT_STEP=""
  exit "${rc}"
}

final_summary() {
  load_outputs
  require_outputs API_BASE_URL API_HOSTNAME GITHUB_PAGES_ORIGIN
  local api_base api_host pages_origin pages_url repo repo_name api_ok i
  api_base="${API_BASE_URL%/}"
  api_host="${API_HOSTNAME}"
  pages_origin="${GITHUB_PAGES_ORIGIN%/}"
  repo="${GITHUB_REPO:-}"
  if [ -z "${repo}" ]; then repo="$(github_repo_slug "$(local_origin_url)")"; fi
  repo_name="${repo#*/}"
  pages_url="${pages_origin}/"
  case "${pages_origin}" in
    https://*.github.io)
      if [ -n "${repo_name}" ]; then pages_url="${pages_origin}/${repo_name}/"; fi ;;
  esac

  api_ok=0
  if command -v curl >/dev/null 2>&1; then
    log "Checking API from this machine: ${api_base}/healthz"
    for ((i = 1; i <= API_VERIFY_RETRIES; i++)); do
      if curl -fsS --connect-timeout 10 --max-time 15 "${api_base}/healthz" >/dev/null 2>&1; then api_ok=1; break; fi
      sleep "${API_VERIFY_DELAY}"
    done
    if [ "${api_ok}" -eq 1 ]; then
      log "API healthz OK from this machine: ${api_base}/healthz"
    else
      warn "API healthz not reachable from this machine yet (${api_base}/healthz). deploy-app.sh verified it from the manager; check DNS (default sslip.io or your A record), manager SG tcp/443, and 'curl -v ${api_base}/healthz'."
    fi
  else
    warn "curl not found locally; skipping the laptop-side API smoke check."
  fi

  section "Summary"
  log "Bring-up complete."
  log "  API base URL  : ${api_base}"
  log "  API hostname  : ${api_host}"
  log "  Storefront    : ${pages_url}  (GITHUB_PAGES_ORIGIN=${pages_origin})"
  if [ "${SKIP_PAGES}" -eq 1 ]; then
    log "  GitHub Pages  : SKIPPED (--skip-pages)"
    log "    gh variable set API_BASE_URL --repo ${repo:-<owner/repo>} --body '${api_base}'"
    log "    gh workflow run frontend-pages.yml --repo ${repo:-<owner/repo>} --ref ${PAGES_REF}"
  elif [ -n "${PAGES_RUN_URL}" ]; then
    log "  GitHub Pages  : API_BASE_URL updated on ${repo}; workflow run ${PAGES_RUN_URL}"
  else
    log "  GitHub Pages  : API_BASE_URL updated on ${repo}; frontend-pages.yml triggered (run URL not fetched yet)"
  fi
  log "  Manager SSH   : ${MANAGER_SSH_COMMAND:-<see ${OUTPUTS_FILE}>}"
  if [ -s "${OPS_AUTH_LOCAL_FILE}" ]; then
    log "  Ops basic auth: user $(ops_auth_local_username); file ${OPS_AUTH_LOCAL_FILE}"
    log "    Retrieve from manager: ${MANAGER_SSH_COMMAND} 'sudo cat ${OPS_AUTH_REMOTE_FILE}'"
  else
    warn "Ops basic-auth credentials were not saved locally (${OPS_AUTH_LOCAL_FILE}); retrieve them on the manager with: sudo cat ${OPS_AUTH_REMOTE_FILE}"
  fi
  log "  Log file      : ${LOG_FILE}"
  log "Verification hints:"
  log "  curl -fsS ${api_base}/healthz"
  log "  curl -fsS ${api_base}/api/products | head -c 400"
  if [ "${SKIP_PAGES}" -eq 0 ] && [ -n "${repo}" ]; then
    log "  gh run list --repo ${repo} --workflow frontend-pages.yml --limit 3"
  fi
  log "  On the manager: cd ${MANAGER_REPO_DIR} && kubectl -n capi get cluster,machines && KUBECONFIG=infra/aws/generated/ecommerce-workload.kubeconfig kubectl -n ecommerce get pods,hpa,gateway"
  log "When done, stop all AWS charges with: bash infra/aws/scripts/aws-down.sh"
}

# -----------------------------------------------------------------------------------
# Run steps
# -----------------------------------------------------------------------------------
for ((i = START_INDEX; i < ${#STEP_ORDER[@]}; i++)); do
  run_step "${STEP_ORDER[$i]}"
done

CURRENT_STEP=""
final_summary
