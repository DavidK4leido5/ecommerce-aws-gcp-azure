#!/usr/bin/env bash
# Shared helpers for the AWS lifecycle scripts (aws-down.sh / aws-up.sh).
# Sourced by those scripts; do not execute directly. Runs on the operator machine
# (Git Bash on Windows, or Linux/macOS) from the repo root, never on the manager.
# Manager-side contracts live in infra/aws/scripts/lib.sh and the step scripts.

_LIFECYCLE_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${_LIFECYCLE_LIB_DIR}/../../.." && pwd)"
TERRAFORM_DIR="${REPO_ROOT}/infra/aws/terraform"
TFVARS_FILE="${TERRAFORM_DIR}/terraform.tfvars"
GENERATED_DIR="${REPO_ROOT}/infra/aws/generated"
OUTPUTS_FILE="${AWS_OUTPUTS_FILE:-${GENERATED_DIR}/aws-outputs.env}"
LOG_DIR="${GENERATED_DIR}/logs"
STATE_FILE="${GENERATED_DIR}/aws-up.state"
SSH_KNOWN_HOSTS="${GENERATED_DIR}/known_hosts"

MANAGER_REPO_DIR="${MANAGER_REPO_DIR:-/home/ubuntu/ecommerce-aws-gcp-azure}"
CAPA_CFN_STACK="${CAPA_CFN_STACK:-cluster-api-provider-aws-sigs-k8s-io}"
CAPA_CLUSTER_TAG_KEY_PREFIX="sigs.k8s.io/cluster-api-provider-aws/cluster"

# AWS_PROFILE / AWS_REGION / credentials are honoured from the environment (the same
# ones Terraform uses). Never read .env or *.pem files.
export AWS_PAGER=""
export TF_IN_AUTOMATION="${TF_IN_AUTOMATION:-1}"

LOG_FILE=""
AWS_ACCOUNT=""
SSH_TARGET=""
SSH_HOST=""
SSH_BASE=()
SSH_OPTS=()
ssh_configured=0

# --- Logging -----------------------------------------------------------------------

_init_log_line() {
  if [ -n "${LOG_FILE:-}" ]; then
    printf '%s\n' "$*" >> "${LOG_FILE}" 2>/dev/null || true
  fi
}

log() {
  local line
  line="[$(date -u +%H:%M:%S)] $*"
  printf '%s\n' "${line}"
  _init_log_line "${line}"
}

warn() {
  local line
  line="[$(date -u +%H:%M:%S)] WARN: $*"
  printf '%s\n' "${line}" >&2
  _init_log_line "${line}"
}

section() {
  printf '\n=== %s ===\n' "$*"
  _init_log_line ""
  _init_log_line "=== $* ==="
}

die() {
  local line
  line="[$(date -u +%H:%M:%S)] ERROR: $*"
  printf '%s\n' "${line}" >&2
  _init_log_line "${line}"
  exit 1
}

init_logging() {
  local prefix="$1" stamp
  mkdir -p "${LOG_DIR}"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  LOG_FILE="${LOG_DIR}/${prefix}-${stamp}.log"
  : > "${LOG_FILE}"
  log "Log file: ${LOG_FILE}"
}

# run_logged <command...>: run a command, tee stdout+stderr to the log, return its status.
run_logged() {
  local rc=0
  _init_log_line "[$(date -u +%H:%M:%S)] + $*"
  set +e
  "$@" 2>&1 | tee -a "${LOG_FILE}"
  rc=${PIPESTATUS[0]}
  set -e
  return "${rc}"
}

require_cmd() {
  local name
  for name in "$@"; do
    command -v "${name}" >/dev/null 2>&1 || die "required command '${name}' not found on PATH. Install it and re-run (see the script header for prerequisites)."
  done
}
# Resolve the AWS CLI even when the current Git Bash PATH lacks the winget install dir.
# Sets PATH for child processes and future commands; dies with actionable guidance otherwise.
ensure_aws_cli() {
  if command -v aws >/dev/null 2>&1; then return 0; fi
  local cand
  for cand in "${HOME}/AppData/Local/Programs/Amazon/AWSCLIV2/aws.exe" "/c/Program Files/Amazon/AWSCLIV2/aws.exe" "/usr/local/bin/aws" "/opt/homebrew/bin/aws"; do
    if [ -x "${cand}" ]; then
      PATH="$(dirname "${cand}"):${PATH}"
      export PATH
      log "aws CLI found outside PATH: ${cand}"
      return 0
    fi
  done
  die "required command 'aws' not found on PATH (AWS CLI v2). Install it with 'winget install --id Amazon.AWSCLI -e' and re-open Git Bash (checked %LOCALAPPDATA%\\Programs\\Amazon\\AWSCLIV2\\aws.exe too), then retry."
}

print_usage_from_header() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
}

# --- Confirmation ------------------------------------------------------------------
# ASSUME_YES=1 skips the prompt (--yes). Otherwise the operator must type "yes".
confirm_action() {
  local prompt="$1" reply=""
  if [ "${ASSUME_YES:-0}" -eq 1 ]; then
    log "Confirmation skipped (--yes)."
    return 0
  fi
  printf '\n%s\n\n' "${prompt}"
  if [ ! -t 0 ]; then
    printf '(stdin is not a terminal; type "yes" and press Enter, or re-run with --yes)\n'
  fi
  printf 'Type "yes" to continue (anything else aborts): '
  if ! IFS= read -r reply; then reply=""; fi
  reply="${reply//$'\r'/}"
  case "${reply}" in
    yes|YES|Yes) log "Confirmed by user."; return 0 ;;
  esac
  die "Aborted by user; no changes were made."
}

# --- Terraform ---------------------------------------------------------------------

resolve_terraform() {
  if [ -n "${TERRAFORM_BIN:-}" ]; then
    if [ ! -x "${TERRAFORM_BIN}" ] && ! command -v "${TERRAFORM_BIN}" >/dev/null 2>&1; then
      die "TERRAFORM_BIN='${TERRAFORM_BIN}' is not executable."
    fi
    return 0
  fi
  if command -v terraform >/dev/null 2>&1; then
    TERRAFORM_BIN="$(command -v terraform)"
    return 0
  fi
  local cand
  for cand in "${REPO_ROOT}/.tools/terraform/terraform.exe" "${REPO_ROOT}/.tools/terraform/terraform"; do
    if [ -x "${cand}" ]; then
      TERRAFORM_BIN="${cand}"
      return 0
    fi
  done
  die "terraform not found. Install Terraform >= 1.9 on PATH, use the portable binary at .tools/terraform/terraform.exe, or set TERRAFORM_BIN=/path/to/terraform."
}

# Run Terraform inside infra/aws/terraform (local state, terraform.tfvars and
# ../generated/aws-outputs.env are all resolved relative to that directory).
tf_run() {
  ( cd "${TERRAFORM_DIR}" && "${TERRAFORM_BIN}" "$@" )
}

# True when local Terraform state holds at least one resource (rough but dependency-free:
# state resources carry an "attributes" object; an empty state has "resources": []).
tf_state_present() {
  [ -f "${TERRAFORM_DIR}/terraform.tfstate" ] && grep -q '"attributes"' "${TERRAFORM_DIR}/terraform.tfstate" 2>/dev/null
}

# tfvars_value <key>: read a simple key = "value" / key = true / key = 0 from terraform.tfvars.
# Returns empty when the file or key is absent. Handles quoted values, unquoted values and
# trailing comments; multi-line lists/maps are not parsed (not needed for lifecycle inputs).
tfvars_value() {
  local key="$1"
  [ -f "${TFVARS_FILE}" ] || return 0
  awk -v key="${key}" '
    /^[[:space:]]*#/ { next }
    $0 ~ "^[[:space:]]*" key "[[:space:]]*=" {
      line = $0
      sub("^[[:space:]]*" key "[[:space:]]*=[[:space:]]*", "", line)
      sub("[[:space:]]+#.*$", "", line)
      sub("[[:space:]]+$", "", line)
      if (line ~ /^".*"$/) { line = substr(line, 2, length(line) - 2) }
      print line
      exit
    }
  ' "${TFVARS_FILE}"
}

# --- Terraform outputs / env file --------------------------------------------------

try_load_outputs() {
  OUTPUTS_LOADED=0
  if [ -f "${OUTPUTS_FILE}" ]; then
    set -a
    # shellcheck disable=SC1090
    . "${OUTPUTS_FILE}"
    set +a
    OUTPUTS_LOADED=1
  fi
  API_BASE_URL="${API_BASE_URL:-}"
  API_HOSTNAME="${API_HOSTNAME:-}"
  API_BASE_URL="${API_BASE_URL%/}"
}

load_outputs() {
  [ -f "${OUTPUTS_FILE}" ] || die "Terraform outputs file not found: ${OUTPUTS_FILE}. Run terraform apply (or aws-up.sh) first, or set AWS_OUTPUTS_FILE."
  try_load_outputs
}

require_outputs() {
  local missing=0 var
  for var in "$@"; do
    if [ -z "${!var:-}" ]; then
      printf 'ERROR: required output %s is empty or missing in %s\n' "${var}" "${OUTPUTS_FILE}" >&2
      missing=1
    fi
  done
  if [ "${missing}" -ne 0 ]; then
    die "fix ${OUTPUTS_FILE} (re-run terraform apply or check the Terraform outputs)."
  fi
}

# --- AWS helpers -------------------------------------------------------------------

aws_identity_account() {
  aws sts get-caller-identity --query Account --output text 2>/dev/null | tr -d '\r\n'
}

# Sets AWS_ACCOUNT and logs it; dies with actionable guidance when credentials fail.
check_aws_identity() {
  AWS_ACCOUNT="$(aws_identity_account || true)"
  if [ -z "${AWS_ACCOUNT}" ] || [ "${AWS_ACCOUNT}" = "None" ]; then
    die "AWS credentials are not usable (aws sts get-caller-identity failed). Configure AWS_PROFILE / AWS credentials for the same account you use with Terraform, then retry."
  fi
  log "AWS account: ${AWS_ACCOUNT} (profile: ${AWS_PROFILE:-<unset: default credential chain>})"
}

# --- Git / GitHub helpers ----------------------------------------------------------

local_origin_url() {
  git -C "${REPO_ROOT}" remote get-url origin 2>/dev/null || true
}

# Normalise a GitHub SSH origin to an HTTPS clone URL the manager can fetch without keys.
repo_url_https() {
  local origin="$1"
  case "${origin}" in
    git@github.com:*) printf 'https://github.com/%s\n' "${origin#git@github.com:}" ;;
    ssh://git@github.com/*) printf 'https://github.com/%s\n' "${origin#ssh://git@github.com/}" ;;
    *) printf '%s\n' "${origin}" ;;
  esac
}

# Extract owner/repo from a GitHub origin URL; prints nothing when it is not GitHub.
github_repo_slug() {
  local origin="$1" slug
  case "${origin}" in
    https://github.com/*) slug="${origin#https://github.com/}" ;;
    http://github.com/*) slug="${origin#http://github.com/}" ;;
    git@github.com:*) slug="${origin#git@github.com:}" ;;
    ssh://git@github.com/*) slug="${origin#ssh://git@github.com/}" ;;
    *) slug="" ;;
  esac
  slug="${slug%.git}"
  slug="${slug%/}"
  case "${slug}" in
    */*) printf '%s\n' "${slug}" ;;
    *) printf '\n' ;;
  esac
}

# --- SSH / SCP (to the manager, using MANAGER_SSH_COMMAND) -------------------------

# Soft-fail variant for aws-down: return 1 instead of exiting when the manager cannot
# be configured, so teardown can fall back to direct instance cleanup.
_ssh_fail() {
  if [ "${SSH_SOFT_FAIL:-0}" -eq 1 ]; then
    warn "$*"
    return 1
  fi
  die "$*"
}

# Parse MANAGER_SSH_COMMAND (e.g. "ssh -i ~/.ssh/key ubuntu@1.2.3.4", single-quoted in
# aws-outputs.env) into SSH_BASE + SSH_TARGET so commands can be appended safely.
ssh_configure() {
  if [ "${ssh_configured}" -eq 1 ]; then return 0; fi
  local i n key=""
  if [ -z "${MANAGER_SSH_COMMAND:-}" ]; then
    _ssh_fail "MANAGER_SSH_COMMAND is not set. Run terraform apply (or aws-up.sh) so ${OUTPUTS_FILE} exists." || return 1
  fi
  # The value is generated by Terraform from terraform.tfvars; eval is the documented way
  # to expand its options (including a leading ~ in the key path).
  eval "set -- ${MANAGER_SSH_COMMAND}"
  if [ "$#" -lt 2 ] || [ "$1" != "ssh" ]; then
    _ssh_fail "unexpected MANAGER_SSH_COMMAND: '${MANAGER_SSH_COMMAND}' (expected 'ssh -i <key> ubuntu@<eip>')" || return 1
  fi
  SSH_TARGET="${!#}"
  SSH_BASE=( "${@:1:$(($#-1))}" )
  SSH_HOST="${SSH_TARGET##*@}"
  i=0
  n=${#SSH_BASE[@]}
  while [ "${i}" -lt "${n}" ]; do
    if [ "${SSH_BASE[$i]}" = "-i" ] && [ $((i + 1)) -lt "${n}" ]; then
      key="${SSH_BASE[$((i + 1))]}"
      break
    fi
    i=$((i + 1))
  done
  if [ -n "${key}" ] && [ ! -r "${key}" ]; then
    _ssh_fail "SSH private key is not readable: '${key}' (from MANAGER_SSH_COMMAND; check ssh_private_key_path in ${TFVARS_FILE})." || return 1
  fi
  mkdir -p "${GENERATED_DIR}"
  SSH_OPTS=(
    -o BatchMode=yes
    -o ConnectTimeout="${SSH_CONNECT_TIMEOUT:-10}"
    -o ServerAliveInterval=30
    -o ServerAliveCountMax=40
    -o StrictHostKeyChecking=accept-new
    -o UserKnownHostsFile="${SSH_KNOWN_HOSTS}"
    -o LogLevel=ERROR
  )
  ssh_configured=1
}

# Drop the cached host key for the current manager EIP from our stack-scoped known_hosts.
# The manager is ephemeral and EIP-based: recreated stacks can reuse an EIP with a new host
# key, so trust-on-first-use is refreshed per lifecycle run (known_hosts is gitignored).
ssh_forget_host() {
  local host="${1:-${SSH_HOST:-}}"
  [ -n "${host}" ] || return 0
  command -v ssh-keygen >/dev/null 2>&1 || return 0
  mkdir -p "${GENERATED_DIR}"
  ssh-keygen -R "${host}" -f "${SSH_KNOWN_HOSTS}" >/dev/null 2>&1 || true
  rm -f "${SSH_KNOWN_HOSTS}.old"
}

# ssh_run <remote-command-string>: run one command on the manager; stdin is inherited.
ssh_run() {
  if [ "${ssh_configured}" -ne 1 ]; then die "internal error: ssh_configure was not called"; fi
  "${SSH_BASE[@]}" "${SSH_OPTS[@]}" "${SSH_TARGET}" "$1"
}

# scp_to_manager <local-file> <remote-absolute-path>
scp_to_manager() {
  local src="$1" dst="$2" scp_bin="scp"
  local -a args
  if [ "${ssh_configured}" -ne 1 ]; then die "internal error: ssh_configure was not called"; fi
  args=( "${SSH_BASE[@]:1}" )
  run_logged "${scp_bin}" "${args[@]}" "${SSH_OPTS[@]}" "${src}" "${SSH_TARGET}:${dst}"
}
