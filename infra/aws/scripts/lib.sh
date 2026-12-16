#!/usr/bin/env bash
# Shared helpers for the AWS manager-side scripts. Source this file; do not execute it.
# Runs on the Ubuntu 24.04 arm64 manager EC2 instance (Ubuntu user, passwordless sudo).
# The Terraform outputs file and generated secrets live under infra/aws/generated/ (gitignored).

set -euo pipefail

_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${_SCRIPT_DIR}/../../.." && pwd)"
GENERATED_DIR="${REPO_ROOT}/infra/aws/generated"
OUTPUTS_FILE="${AWS_OUTPUTS_FILE:-${GENERATED_DIR}/aws-outputs.env}"
WORKLOAD_KUBECONFIG="${WORKLOAD_KUBECONFIG:-${GENERATED_DIR}/ecommerce-workload.kubeconfig}"
export REPO_ROOT GENERATED_DIR OUTPUTS_FILE WORKLOAD_KUBECONFIG

log()  { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
warn() { printf 'WARN: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

require_cmd() {
  local name
  for name in "$@"; do
    command -v "${name}" >/dev/null 2>&1 || die "required command '${name}' not found on PATH"
  done
}

# Load KEY=VALUE pairs written by Terraform (infra/aws/generated/aws-outputs.env) and export them.
load_outputs() {
  [ -f "${OUTPUTS_FILE}" ] || die "Terraform outputs file not found: ${OUTPUTS_FILE}. Run terraform apply first, or set AWS_OUTPUTS_FILE."
  set -a
  # shellcheck disable=SC1090
  . "${OUTPUTS_FILE}"
  set +a
  PUBLIC_SUBNET_IDS="${PUBLIC_SUBNET_IDS:-}"
  PUBLIC_SUBNET_IDS="${PUBLIC_SUBNET_IDS// /}"
  PUBLIC_SUBNET_IDS="${PUBLIC_SUBNET_IDS//$'\r'/}"
}

# Fail with a clear list of missing/empty outputs.
require_outputs() {
  local missing=0 var
  for var in "$@"; do
    if [ -z "${!var:-}" ]; then
      printf 'ERROR: required output %s is empty or missing in %s\n' "${var}" "${OUTPUTS_FILE}" >&2
      missing=1
    fi
  done
  if [ "${missing}" -ne 0 ]; then
    die "fix ${OUTPUTS_FILE} (re-run terraform apply or check infra/aws/generated/aws-outputs.env)"
  fi
}

require_workload_kubeconfig() {
  [ -s "${WORKLOAD_KUBECONFIG}" ] || die "workload kubeconfig not found at ${WORKLOAD_KUBECONFIG}. Run infra/aws/scripts/apply-cluster.sh first, or set WORKLOAD_KUBECONFIG."
  chmod 600 "${WORKLOAD_KUBECONFIG}" 2>/dev/null || true
}

# kubectl against the workload cluster (never the manager K3s cluster).
kube_workload() {
  kubectl --kubeconfig "${WORKLOAD_KUBECONFIG}" "$@"
}

# wait_for <timeout-seconds> <human description> <command...>
wait_for() {
  local timeout_secs="$1" description="$2"
  shift 2
  local deadline=$(( $(date +%s) + timeout_secs ))
  until "$@" >/dev/null 2>&1; do
    if [ "$(date +%s)" -ge "${deadline}" ]; then
      die "timed out after ${timeout_secs}s waiting for: ${description}"
    fi
    sleep 3
  done
}

# Print the resolved repo root; handy for manual checks.
repo_root() { printf '%s\n' "${REPO_ROOT}"; }
