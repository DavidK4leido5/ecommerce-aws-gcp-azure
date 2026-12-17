#!/usr/bin/env bash
# aws-down.sh - one-command full teardown of the AWS ecommerce stack (stops all AWS charges).
#
# Usage (run from the repo root in Git Bash on Windows; bash on Linux/macOS):
#   bash infra/aws/scripts/aws-down.sh                    # interactive confirmation
#   bash infra/aws/scripts/aws-down.sh --yes              # non-interactive teardown
#   bash infra/aws/scripts/aws-down.sh --keep-capa-iam    # keep the CAPA bootstrap CFN stack
#   bash infra/aws/scripts/aws-down.sh --help
#
# What it does, in order:
#   1. Preflight: aws/ssh/terraform, Terraform state, generated outputs, AWS identity, cluster/region.
#   2. Confirms the destructive action (type "yes"; skipped with --yes).
#   3. SSHes to the manager (MANAGER_SSH_COMMAND from aws-outputs.env) and deletes the CAPI
#      Cluster ecommerce-workload in namespace capi, waiting until CAPI Machines/AWSMachines
#      and the CAPA workload EC2 instances are gone. If the manager is unreachable, or CAPI
#      deletion does not finish, it falls back to terminating ONLY EC2 instances tagged
#      sigs.k8s.io/cluster-api-provider-aws/cluster/<cluster>=owned (never the manager EC2).
#   4. Deletes the CAPA bootstrap CloudFormation stack cluster-api-provider-aws-sigs-k8s-io
#      and waits for it to disappear (skip with --keep-capa-iam).
#   5. Runs terraform destroy -auto-approve in infra/aws/terraform (manager EC2, EIP, RDS,
#      security groups, IAM, VPC). RDS uses skip_final_snapshot=true: application data is NOT kept.
#   6. Verifies no EC2 instances, EBS volumes, EIPs, RDS instance, VPC, CloudFront distribution
#      (optional/legacy presence check) or CAPA CloudFormation stack remain for this stack.
#   7. Cleans stale local files under infra/aws/generated (outputs env, kubeconfigs, RDS app
#      credentials, rendered manifests, addon cache, state, known_hosts) and terraform tfplan.
#      Terraform state, .terraform/ and logs/ are kept.
#   8. Prints a summary and how to bring the stack back.
#
# Resume / failure behavior:
#   - Idempotent: re-run the same command after fixing the reported problem. Already-deleted
#     resources are skipped; a partially destroyed stack continues from Terraform state.
#   - RDS data is lost on teardown (no final snapshot). The old EIP/API hostname and GitHub
#     Pages API_BASE_URL stop working until the next aws-up.sh; Pages is not cleared here.
#   - If SSH to the manager fails, instance-level cleanup + terraform destroy still complete.
#   - Reads only infra/aws/generated/aws-outputs.env and infra/aws/terraform/terraform.tfvars;
#     never .env or *.pem files. Uses the same AWS_PROFILE / default credential chain as
#     Terraform. Logs: infra/aws/generated/logs/aws-down-<timestamp>.log.
#   - Requires aws CLI, ssh, and Terraform >= 1.9 (PATH or .tools/terraform/terraform.exe)
#     when Terraform state holds resources.
#   - CloudFront was removed from this stack; its residual check only reports legacy
#     distributions whose comment contains the cluster name.
#
# Env overrides: CLUSTER_NAME, AWS_REGION, CAPA_CFN_STACK, MANAGER_SSH_COMMAND,
#   TERRAFORM_BIN, POLL_INTERVAL (15), CAPI_DELETE_TIMEOUT (900), INSTANCE_GRACE (120),
#   INSTANCE_WAIT_TIMEOUT (600), CFN_DELETE_TIMEOUT (1200), SSH_CONNECT_TIMEOUT (10).
#   Run from Git Bash on Windows (WSL bash may not see the same ssh key path).
set -euo pipefail
# shellcheck source=lifecycle-lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lifecycle-lib.sh"

ASSUME_YES=0
KEEP_CAPA_IAM=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes|-y) ASSUME_YES=1; shift ;;
    --keep-capa-iam) KEEP_CAPA_IAM=1; shift ;;
    -h|--help) print_usage_from_header; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

init_logging "aws-down"
POLL_INTERVAL="${POLL_INTERVAL:-15}"
CAPI_DELETE_TIMEOUT="${CAPI_DELETE_TIMEOUT:-900}"
INSTANCE_GRACE="${INSTANCE_GRACE:-120}"
INSTANCE_WAIT_TIMEOUT="${INSTANCE_WAIT_TIMEOUT:-600}"
CFN_DELETE_TIMEOUT="${CFN_DELETE_TIMEOUT:-1200}"

RESIDUAL=()
MANAGER_REACHABLE=0
CAPI_DELETE_ISSUED=0
TF_DESTROY_OK=1
CAPA_TAG_KEY=""
VPC_ID=""

resume_command() {
  local s="bash infra/aws/scripts/aws-down.sh"
  if [ "${ASSUME_YES}" -eq 1 ]; then s+=" --yes"; fi
  if [ "${KEEP_CAPA_IAM}" -eq 1 ]; then s+=" --keep-capa-iam"; fi
  printf '%s\n' "${s}"
}

# -----------------------------------------------------------------------------------
# 1. Preflight
# -----------------------------------------------------------------------------------
section "Preflight"
require_cmd ssh
ensure_aws_cli
if [ ! -d "${TERRAFORM_DIR}" ]; then die "Terraform directory not found: ${TERRAFORM_DIR}"; fi
if tf_state_present; then resolve_terraform; fi

try_load_outputs
if [ "${OUTPUTS_LOADED}" -eq 1 ]; then
  log "Loaded outputs: ${OUTPUTS_FILE}"
else
  warn "No generated outputs at ${OUTPUTS_FILE}; using terraform.tfvars defaults (manager SSH cleanup needs MANAGER_SSH_COMMAND)."
fi

CLUSTER_NAME="${CLUSTER_NAME:-$(tfvars_value cluster_name)}"
CLUSTER_NAME="${CLUSTER_NAME:-ecommerce-workload}"
case "${CLUSTER_NAME}" in
  ''|*[!a-z0-9-]*|-*|*-) die "invalid CLUSTER_NAME '${CLUSTER_NAME}' (expected lowercase letters, digits, hyphens)" ;;
esac
if [ "${#CLUSTER_NAME}" -lt 3 ] || [ "${#CLUSTER_NAME}" -gt 32 ]; then
  die "invalid CLUSTER_NAME '${CLUSTER_NAME}' (expected 3-32 characters)"
fi

AWS_REGION="${AWS_REGION:-$(tfvars_value aws_region)}"
AWS_REGION="${AWS_REGION:-ap-southeast-1}"
case "${AWS_REGION}" in
  ''|*[!a-z0-9-]*) die "invalid AWS_REGION '${AWS_REGION}'" ;;
esac
CAPA_TAG_KEY="${CAPA_CLUSTER_TAG_KEY_PREFIX}/${CLUSTER_NAME}"
VPC_ID="${VPC_ID:-}"

log "Repo root: ${REPO_ROOT}"
log "Target: cluster ${CLUSTER_NAME} (namespace capi), region ${AWS_REGION}, CAPA stack ${CAPA_CFN_STACK}"
if [ "${OUTPUTS_LOADED}" -eq 1 ] && [ -n "${MANAGER_PUBLIC_IP:-}" ]; then
  log "Manager EIP: ${MANAGER_PUBLIC_IP}"
fi
check_aws_identity

if tf_state_present; then
  tf_ver="$("${TERRAFORM_BIN}" version | head -n 1)"
  log "Terraform state present: ${TERRAFORM_DIR}/terraform.tfstate (${tf_ver})"
else
  log "Terraform state: no resources in ${TERRAFORM_DIR}/terraform.tfstate (destroy will be skipped unless resources exist)."
fi

# -----------------------------------------------------------------------------------
# 2. Confirmation
# -----------------------------------------------------------------------------------
STACK_ACTION="delete CloudFormation stack ${CAPA_CFN_STACK}"
if [ "${KEEP_CAPA_IAM}" -eq 1 ]; then STACK_ACTION="keep CloudFormation stack ${CAPA_CFN_STACK} (--keep-capa-iam)"; fi
CONFIRM_TEXT="$(cat <<EOF
FULL TEARDOWN - this permanently deletes the AWS stack '${CLUSTER_NAME}' in ${AWS_REGION} (account ${AWS_ACCOUNT}).
  - CAPI workload cluster '${CLUSTER_NAME}' (namespace capi) + its control-plane and worker EC2 instances
  - CAPA bootstrap IAM: ${STACK_ACTION}
  - Terraform baseline: manager EC2 + Elastic IP, RDS PostgreSQL, security groups, IAM role, VPC
  - RDS data is NOT snapshotted: all application data is lost
  - Local generated outputs/kubeconfigs/credentials and tfplan are cleaned; logs are kept
  - The old EIP/API hostname and GitHub Pages API_BASE_URL stop working until the next aws-up.sh
EOF
)"
confirm_action "${CONFIRM_TEXT}"

# -----------------------------------------------------------------------------------
# 3. CAPI workload cluster + CAPA workload instances
# -----------------------------------------------------------------------------------
section "Checking manager access"
if [ -n "${MANAGER_SSH_COMMAND:-}" ]; then
  SSH_SOFT_FAIL=1
  if ssh_configure && ssh_forget_host "${SSH_HOST}" && ssh_run "true" >/dev/null 2>&1; then
    MANAGER_REACHABLE=1
    log "Manager reachable: ${SSH_TARGET}"
  else
    warn "Manager is not reachable over SSH; skipping manager-side CAPI deletion and cleaning up CAPA-tagged instances directly."
  fi
  # shellcheck disable=SC2034  # read by _ssh_fail in lifecycle-lib.sh
  SSH_SOFT_FAIL=0
else
  warn "MANAGER_SSH_COMMAND is not available; skipping manager-side CAPI deletion and cleaning up CAPA-tagged instances directly."
fi

delete_capi_via_manager() {
  local remote rc=0 out line
  remote="export KUBECONFIG=\"\$HOME/.kube/config\"; if ! command -v kubectl >/dev/null 2>&1; then echo KUBECTL_MISSING; exit 3; fi; if ! kubectl get crd clusters.cluster.x-k8s.io >/dev/null 2>&1; then echo CAPI_CRDS_MISSING; exit 4; fi; if ! kubectl -n capi get cluster ${CLUSTER_NAME} >/dev/null 2>&1; then echo CLUSTER_ABSENT; exit 0; fi; kubectl -n capi delete cluster ${CLUSTER_NAME} --wait=false"
  out="$(ssh_run "${remote}" 2>&1)" || rc=$?
  while IFS= read -r line; do
    if [ -n "${line}" ]; then log "manager: ${line}"; fi
  done <<< "${out}"
  case "${rc}" in
    0) return 0 ;;
    3) warn "kubectl is not available on the manager; using CAPA-tagged EC2 instance cleanup."; return 2 ;;
    4) warn "CAPI CRDs are not installed on the manager; using CAPA-tagged EC2 instance cleanup."; return 2 ;;
    *) warn "kubectl delete cluster failed on the manager (exit ${rc}); using CAPA-tagged EC2 instance cleanup."; return 2 ;;
  esac
}

capi_probe_manager() {
  local cmd out rc=0
  cmd="bash -s -- ${CLUSTER_NAME}"
  out="$(ssh_run "${cmd}" 2>/dev/null <<'REMOTE'
set -u
CLUSTER="$1"
export KUBECONFIG="$HOME/.kube/config"
if ! command -v kubectl >/dev/null 2>&1; then echo "kubectl-missing"; exit 2; fi
if ! kubectl get --raw=/readyz >/dev/null 2>&1; then echo "kube-api-unreachable"; exit 2; fi
remaining=""
if kubectl -n capi get cluster "$CLUSTER" >/dev/null 2>&1; then remaining="cluster"; fi
m="$(kubectl -n capi get machines -l "cluster.x-k8s.io/cluster-name=$CLUSTER" --no-headers 2>/dev/null | grep -c . || true)"
if [ "${m:-0}" -gt 0 ]; then remaining="${remaining:+$remaining, }machines=$m"; fi
am="$(kubectl -n capi get awsmachines --no-headers 2>/dev/null | grep -c . || true)"
if [ "${am:-0}" -gt 0 ]; then remaining="${remaining:+$remaining, }awsmachines=$am"; fi
if [ -n "$remaining" ]; then echo "$remaining"; exit 1; fi
echo "none"
exit 0
REMOTE
)" || rc=$?
  printf '%s\n' "${out}" | tr -d '\r' | tail -n 1
  return "${rc}"
}

capa_instance_lines() {
  local out
  out="$(aws ec2 describe-instances --region "${AWS_REGION}" \
    --filters "Name=tag:${CAPA_TAG_KEY},Values=owned" "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down" \
    --query 'Reservations[].Instances[].[InstanceId,State.Name,InstanceType]' --output text)" || return 1
  printf '%s\n' "${out}" | tr -d '\r' | sed '/^[[:space:]]*$/d'
}

capa_instance_ids() {
  local lines
  lines="$(capa_instance_lines)" || return 1
  printf '%s\n' "${lines}" | awk 'NF {print $1}' | tr '\n' ' ' | sed 's/[[:space:]]*$//'
}

if [ "${MANAGER_REACHABLE}" -eq 1 ]; then
  section "Deleting CAPI workload cluster via manager"
  if delete_capi_via_manager; then
    CAPI_DELETE_ISSUED=1
    log "CAPI Cluster '${CLUSTER_NAME}' deletion requested; waiting for Machines/AWSMachines/instances to disappear..."
    capi_deadline=$(( $(date +%s) + CAPI_DELETE_TIMEOUT ))
    empty_since=0
    while :; do
      probe_rc=0
      probe_out="$(capi_probe_manager 2>&1)" || probe_rc=$?
      probe_out="$(printf '%s' "${probe_out}" | tr -d '\r' | tail -n 1)"
      ids_ok=1
      ids="$(capa_instance_ids)" || ids_ok=0
      if [ "${probe_rc}" -eq 0 ]; then
        log "CAPI objects are gone from the manager (${probe_out})."
        break
      fi
      if [ "${probe_rc}" -eq 2 ] || [ "${probe_rc}" -eq 255 ]; then
        warn "Manager CAPI probe failed (exit ${probe_rc}: ${probe_out:-no output}); switching to instance-level cleanup."
        MANAGER_REACHABLE=0
        break
      fi
      inst_count=0
      if [ "${ids_ok}" -eq 1 ] && [ -n "${ids}" ]; then
        inst_count="$(printf '%s\n' "${ids}" | wc -w | tr -d ' ')"
      fi
      if [ "${ids_ok}" -eq 1 ] && [ -z "${ids}" ]; then
        if [ "${empty_since}" -eq 0 ]; then empty_since="$(date +%s)"; fi
        if [ $(( $(date +%s) - empty_since )) -ge 60 ]; then
          warn "CAPI objects still remain (${probe_out}) but no CAPA instances are left; they will be discarded when Terraform destroys the manager."
          break
        fi
      else
        empty_since=0
      fi
      if [ "$(date +%s)" -ge "${capi_deadline}" ]; then
        warn "Timed out after ${CAPI_DELETE_TIMEOUT}s waiting for CAPI objects (${probe_out:-unknown}); trying CAPA-tagged instance cleanup."
        if [ "${MANAGER_REACHABLE}" -eq 1 ]; then
          run_logged ssh_run "export KUBECONFIG=\"\$HOME/.kube/config\"; kubectl -n capi get cluster,machines,awsmachines -o wide 2>&1 || true" || true
        fi
        break
      fi
      log "waiting: CAPI objects: ${probe_out:-present}; CAPA EC2 instances: ${inst_count}"
      sleep "${POLL_INTERVAL}"
    done
  else
    CAPI_DELETE_ISSUED=0
    warn "CAPI deletion via the manager could not be issued; falling back to CAPA-tagged EC2 instance cleanup."
  fi
fi

section "Cleaning up CAPA workload EC2 instances"
grace="${INSTANCE_GRACE}"
if [ "${MANAGER_REACHABLE}" -ne 1 ] || [ "${CAPI_DELETE_ISSUED}" -ne 1 ]; then grace=0; fi
inst_deadline=$(( $(date +%s) + INSTANCE_WAIT_TIMEOUT ))
grace_deadline=$(( $(date +%s) + grace ))
forced=0
while :; do
  ids_ok=1
  inst_lines="$(capa_instance_lines)" || ids_ok=0
  if [ "${ids_ok}" -ne 1 ]; then
    die "aws ec2 describe-instances failed while waiting for CAPA instances; check AWS credentials/region and re-run: $(resume_command)"
  fi
  if [ -z "${inst_lines}" ]; then
    log "No CAPA workload EC2 instances remain."
    break
  fi
  if [ "$(date +%s)" -ge "${inst_deadline}" ]; then
    warn "CAPA instances still present after ${INSTANCE_WAIT_TIMEOUT}s:"
    while IFS= read -r line; do
      if [ -n "${line}" ]; then warn "  ${line}"; fi
    done <<< "${inst_lines}"
    die "Workload EC2 instances are still terminating/present. Re-run once they are gone (or terminate them in the AWS console): $(resume_command)"
  fi
  if [ "${forced}" -eq 0 ] && [ "$(date +%s)" -ge "${grace_deadline}" ]; then
    term_ids="$(printf '%s\n' "${inst_lines}" | awk '$2 != "shutting-down" && $2 != "terminated" {print $1}')"
    if [ -n "${term_ids}" ]; then
      warn "Force-terminating CAPA-tagged workload instances (fallback): ${term_ids}"
      # shellcheck disable=SC2086
      if ! run_logged aws ec2 terminate-instances --region "${AWS_REGION}" --instance-ids ${term_ids} --query 'TerminatingInstances[].[InstanceId,CurrentState.Name]' --output text; then
        die "aws ec2 terminate-instances failed for: ${term_ids}. Fix AWS access or terminate them in the console, then re-run: $(resume_command)"
      fi
    else
      log "Remaining CAPA instances are already shutting-down; waiting."
    fi
    forced=1
  else
    inst_summary="$(printf '%s\n' "${inst_lines}" | awk 'NF {printf "%s(%s) ", $1, $2}')"
    log "waiting for CAPA workload instances to terminate: ${inst_summary}"
  fi
  sleep "${POLL_INTERVAL}"
done

# -----------------------------------------------------------------------------------
# 4. CAPA bootstrap CloudFormation stack
# -----------------------------------------------------------------------------------
section "Cleaning up CAPA bootstrap CloudFormation stack"
STACK_OK=1
if [ "${KEEP_CAPA_IAM}" -eq 1 ]; then
  log "Keeping CloudFormation stack '${CAPA_CFN_STACK}' (--keep-capa-iam). It creates IAM roles/profiles only (no compute charges); install-capi-tools.sh updates it on the next up."
else
  status="$(aws cloudformation describe-stacks --stack-name "${CAPA_CFN_STACK}" --region "${AWS_REGION}" --query 'Stacks[0].StackStatus' --output text 2>/dev/null | tr -d '\r' || true)"
  case "${status}" in
    ""|None|DELETE_COMPLETE)
      log "CAPA CloudFormation stack '${CAPA_CFN_STACK}' not present (already deleted)." ;;
    DELETE_FAILED)
      warn "CAPA CloudFormation stack '${CAPA_CFN_STACK}' is in DELETE_FAILED state."
      STACK_OK=0 ;;
    DELETE_IN_PROGRESS)
      log "CAPA CloudFormation stack deletion already in progress..." ;;
    *)
      log "Deleting CAPA CloudFormation stack '${CAPA_CFN_STACK}' (status: ${status})..."
      if ! run_logged aws cloudformation delete-stack --stack-name "${CAPA_CFN_STACK}" --region "${AWS_REGION}"; then
        warn "aws cloudformation delete-stack failed."
        STACK_OK=0
      fi ;;
  esac
  if [ "${STACK_OK}" -eq 1 ] && [ -n "${status}" ] && [ "${status}" != "None" ] && [ "${status}" != "DELETE_COMPLETE" ]; then
    cfn_deadline=$(( $(date +%s) + CFN_DELETE_TIMEOUT ))
    while :; do
      status="$(aws cloudformation describe-stacks --stack-name "${CAPA_CFN_STACK}" --region "${AWS_REGION}" --query 'Stacks[0].StackStatus' --output text 2>/dev/null | tr -d '\r' || true)"
      case "${status}" in
        ""|None|DELETE_COMPLETE)
          log "CAPA CloudFormation stack deleted."
          break ;;
        DELETE_FAILED)
          warn "CAPA CloudFormation stack deletion failed (DELETE_FAILED); recent events:"
          aws cloudformation describe-stack-events --stack-name "${CAPA_CFN_STACK}" --region "${AWS_REGION}" --max-items 10 --query 'StackEvents[].[ResourceStatus,LogicalResourceId,ResourceStatusReason]' --output text 2>/dev/null | tr -d '\r' | sed '/^[[:space:]]*$/d' | while IFS= read -r ev; do warn "  ${ev}"; done || true
          STACK_OK=0
          break ;;
        *)
          if [ "$(date +%s)" -ge "${cfn_deadline}" ]; then
            warn "Timed out after ${CFN_DELETE_TIMEOUT}s waiting for CloudFormation stack deletion (status: ${status})."
            STACK_OK=0
            break
          fi
          log "waiting for CloudFormation stack deletion (status: ${status})..."
          sleep "${POLL_INTERVAL}" ;;
      esac
    done
  fi
fi

# -----------------------------------------------------------------------------------
# 5. Terraform destroy
# -----------------------------------------------------------------------------------
section "Destroying Terraform baseline"
TF_DESTROY_OK=1
if tf_state_present; then
  resolve_terraform
  tf_ver="$("${TERRAFORM_BIN}" version | head -n 1)"
  log "Terraform: ${tf_ver}"
  if ! run_logged tf_run init -input=false -no-color; then
    warn "terraform init failed; cannot destroy the baseline."
    TF_DESTROY_OK=0
  else
    state_list="$(tf_run state list 2>/dev/null || true)"
    if [ -z "${state_list}" ]; then
      log "Terraform state contains no resources; skipping destroy."
    else
      log "Terraform resources in state: $(printf '%s\n' "${state_list}" | wc -l | tr -d ' ')"
      if run_logged tf_run destroy -auto-approve -input=false -no-color; then
        log "terraform destroy completed."
      else
        warn "terraform destroy failed; Terraform state and generated outputs are kept so you can fix and re-run."
        TF_DESTROY_OK=0
      fi
    fi
  fi
else
  log "No Terraform resources in state (terraform.tfstate missing or empty); skipping terraform destroy."
fi

# -----------------------------------------------------------------------------------
# 6. Residual verification
# -----------------------------------------------------------------------------------
remaining_ec2_lines() {
  local out="" part
  part="$(aws ec2 describe-instances --region "${AWS_REGION}" \
    --filters "Name=tag:${CAPA_TAG_KEY},Values=owned" "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down" \
    --query 'Reservations[].Instances[].[InstanceId,State.Name,InstanceType]' --output text)" || return 1
  out+="${part}"$'\n'
  part="$(aws ec2 describe-instances --region "${AWS_REGION}" \
    --filters "Name=tag:Name,Values=${CLUSTER_NAME}-*" "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down" \
    --query 'Reservations[].Instances[].[InstanceId,State.Name,InstanceType]' --output text)" || return 1
  out+="${part}"$'\n'
  if [ -n "${VPC_ID:-}" ]; then
    part="$(aws ec2 describe-instances --region "${AWS_REGION}" \
      --filters "Name=vpc-id,Values=${VPC_ID}" "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down" \
      --query 'Reservations[].Instances[].[InstanceId,State.Name,InstanceType]' --output text)" || return 1
    out+="${part}"$'\n'
  fi
  printf '%s\n' "${out}" | tr -d '\r' | sed '/^[[:space:]]*$/d' | sort -u
}

remaining_volume_lines() {
  local out="" part
  part="$(aws ec2 describe-volumes --region "${AWS_REGION}" \
    --filters "Name=tag:${CAPA_TAG_KEY},Values=owned" "Name=status,Values=creating,available,in-use,deleting,error" \
    --query 'Volumes[].[VolumeId,State,Size]' --output text)" || return 1
  out+="${part}"$'\n'
  part="$(aws ec2 describe-volumes --region "${AWS_REGION}" \
    --filters "Name=tag:Name,Values=${CLUSTER_NAME}-*" "Name=status,Values=creating,available,in-use,deleting,error" \
    --query 'Volumes[].[VolumeId,State,Size]' --output text)" || return 1
  out+="${part}"$'\n'
  printf '%s\n' "${out}" | tr -d '\r' | sed '/^[[:space:]]*$/d' | sort -u
}

remaining_eip_lines() {
  aws ec2 describe-addresses --region "${AWS_REGION}" \
    --filters "Name=tag:Name,Values=${CLUSTER_NAME}-manager-eip" \
    --query 'Addresses[].[AllocationId,PublicIp,AssociationId]' --output text 2>/dev/null | tr -d '\r' | sed '/^[[:space:]]*$/d'
}

remaining_rds_lines() {
  aws rds describe-db-instances --region "${AWS_REGION}" \
    --filters "Name=db-instance-id,Values=${CLUSTER_NAME}-pg" \
    --query 'DBInstances[].[DBInstanceIdentifier,DBInstanceStatus]' --output text 2>/dev/null | tr -d '\r' | sed '/^[[:space:]]*$/d'
}

remaining_vpc_lines() {
  aws ec2 describe-vpcs --region "${AWS_REGION}" \
    --filters "Name=tag:Name,Values=${CLUSTER_NAME}-vpc" \
    --query 'Vpcs[].[VpcId,State]' --output text 2>/dev/null | tr -d '\r' | sed '/^[[:space:]]*$/d'
}

remaining_cf_lines() {
  local out
  out="$(aws cloudfront list-distributions \
    --query "DistributionList.Items[?contains(Comment || '', '${CLUSTER_NAME}')].[Id,Status,Comment]" --output text 2>/dev/null)" || return 1
  # An empty list prints the literal 'None' with --output text; that is not a distribution.
  printf '%s\n' "${out}" | tr -d '\r' | sed '/^[[:space:]]*$/d; /^None$/d'
}

add_residual() {
  RESIDUAL+=( "$1" )
  warn "residual: $1"
}

check_residuals() {
  local lines line status
  if lines="$(remaining_ec2_lines)"; then
    while IFS= read -r line; do
      if [ -n "${line}" ]; then add_residual "EC2 instance: ${line}"; fi
    done <<< "${lines}"
  else
    add_residual "EC2 residual check failed (aws ec2 describe-instances error)"
  fi
  if lines="$(remaining_volume_lines)"; then
    while IFS= read -r line; do
      if [ -n "${line}" ]; then add_residual "EBS volume: ${line}"; fi
    done <<< "${lines}"
  else
    add_residual "EBS residual check failed (aws ec2 describe-volumes error)"
  fi
  if lines="$(remaining_eip_lines)"; then
    while IFS= read -r line; do
      if [ -n "${line}" ]; then add_residual "Elastic IP: ${line}"; fi
    done <<< "${lines}"
  else
    add_residual "Elastic IP residual check failed (aws ec2 describe-addresses error)"
  fi
  if lines="$(remaining_rds_lines)"; then
    while IFS= read -r line; do
      if [ -n "${line}" ]; then add_residual "RDS instance: ${line}"; fi
    done <<< "${lines}"
  else
    add_residual "RDS residual check failed (aws rds describe-db-instances error)"
  fi
  if lines="$(remaining_vpc_lines)"; then
    while IFS= read -r line; do
      if [ -n "${line}" ]; then add_residual "VPC: ${line}"; fi
    done <<< "${lines}"
  else
    add_residual "VPC residual check failed (aws ec2 describe-vpcs error)"
  fi
  if lines="$(remaining_cf_lines)"; then
    while IFS= read -r line; do
      if [ -n "${line}" ]; then add_residual "CloudFront distribution (legacy): ${line}"; fi
    done <<< "${lines}"
  else
    warn "CloudFront residual check skipped (aws cloudfront list-distributions unavailable; CloudFront is not part of this stack)."
  fi
  if [ "${KEEP_CAPA_IAM}" -eq 0 ]; then
    status="$(aws cloudformation describe-stacks --stack-name "${CAPA_CFN_STACK}" --region "${AWS_REGION}" --query 'Stacks[0].StackStatus' --output text 2>/dev/null | tr -d '\r' || true)"
    case "${status}" in
      ""|None|DELETE_COMPLETE) : ;;
      *) add_residual "CAPA CloudFormation stack ${CAPA_CFN_STACK} (status: ${status})" ;;
    esac
  fi
}

section "Verifying AWS resources are gone"
check_residuals
if [ "${TF_DESTROY_OK}" -ne 1 ]; then
  add_residual "Terraform destroy did not complete (state preserved; fix and re-run aws-down.sh)"
fi

# -----------------------------------------------------------------------------------
# 7. Local cleanup
# -----------------------------------------------------------------------------------
clean_generated_stale() {
  rm -f "${OUTPUTS_FILE}" "${GENERATED_DIR}/ecommerce-workload.kubeconfig" "${GENERATED_DIR}/rds-app-credentials.env" "${GENERATED_DIR}/ops-basic-auth.txt" "${GENERATED_DIR}/ghcr.env" "${GENERATED_DIR}/aws-up.state" "${GENERATED_DIR}/known_hosts" "${GENERATED_DIR}/known_hosts.old"
  rm -f "${GENERATED_DIR}"/*.kubeconfig "${GENERATED_DIR}"/*.tmp 2>/dev/null || true
  rm -rf "${GENERATED_DIR}/capi-rendered" "${GENERATED_DIR}/addons"
  return 0
}

section "Cleaning local stale files"
rm -f "${TERRAFORM_DIR}/tfplan"
log "Removed stale plan file: ${TERRAFORM_DIR}/tfplan (if present)"
if [ "${TF_DESTROY_OK}" -eq 1 ]; then
  clean_generated_stale
  log "Cleaned stale deployment files under ${GENERATED_DIR} (kept logs/):"
  log "  aws-outputs.env, kubeconfigs, rds-app-credentials.env, ops-basic-auth.txt, ghcr.env, capi-rendered/, addons/, aws-up.state, known_hosts"
else
  warn "Terraform destroy did not complete: keeping ${OUTPUTS_FILE} and known_hosts for retry (tfplan removed)."
fi

# -----------------------------------------------------------------------------------
# 8. Summary
# -----------------------------------------------------------------------------------
section "Summary"
if [ "${#RESIDUAL[@]}" -eq 0 ]; then
  log "AWS stack '${CLUSTER_NAME}' is fully torn down. No ongoing AWS charges from this stack."
  log "  CAPI workload cluster : deleted (or already absent)"
  log "  CAPA EC2 instances    : none remain"
  if [ "${KEEP_CAPA_IAM}" -eq 1 ]; then
    log "  CAPA CFN stack        : kept (--keep-capa-iam); IAM only, no compute charges"
  else
    log "  CAPA CFN stack        : deleted (or not present)"
  fi
  log "  Terraform baseline    : destroyed (EC2/EIP/RDS/SGs/IAM/VPC)"
  log "  Residual checks       : EC2/EBS/EIP/RDS/VPC/CloudFront(legacy)/CFN stack clear"
  log "  Local cleanup         : stale generated files + tfplan removed; Terraform state, .terraform/ and logs kept"
  log "  Log file              : ${LOG_FILE}"
  log "Next: recreate and redeploy with: bash infra/aws/scripts/aws-up.sh"
  log "Note: RDS data was not snapshotted; the EIP/API hostname will change on next up, and aws-up.sh updates GitHub Pages API_BASE_URL and triggers frontend-pages.yml."
  exit 0
fi

warn "Teardown finished with ${#RESIDUAL[@]} residual/unfinished item(s) for stack '${CLUSTER_NAME}':"
for item in "${RESIDUAL[@]}"; do
  warn "  - ${item}"
done
warn "Fix the item(s) above, then re-run: $(resume_command)"
warn "Log file: ${LOG_FILE}"
exit 1
