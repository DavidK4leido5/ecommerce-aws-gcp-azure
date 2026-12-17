# Local contract test. Runs entirely against mocked AWS/local providers:
# no AWS credentials, network calls, or state are needed and nothing is written.
#   terraform init -backend=false && terraform test
#
# Verifies the output contract consumed by capi-dev's scripts/runbook, the
# self-hosted HTTPS API hostname/base URL, ACME email fallback, budget gating
# and that a user's local terraform.tfvars-like values keep working.
# Test-level variables pin all asserted defaults because "terraform test" loads
# terraform.tfvars automatically.

mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["ap-southeast-1a", "ap-southeast-1b", "ap-southeast-1c"]
    }
  }

  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }

  mock_data "aws_ami" {
    defaults = {
      id = "ami-0123456789abcdef0"
    }
  }

  mock_resource "aws_db_instance" {
    defaults = {
      address = "ecommerce-workload-pg.abc123.ap-southeast-1.rds.amazonaws.com"
      port    = 5432
      master_user_secret = [
        {
          secret_arn    = "arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:rds!db-01234567-89ab-cdef-0123-456789abcdef-AbCdEf"
          secret_status = "active"
          kms_key_id    = "arn:aws:kms:ap-southeast-1:123456789012:key/01234567-89ab-cdef-0123-456789abcdef"
        },
      ]
    }
  }

  mock_resource "aws_eip" {
    defaults = {
      public_ip  = "203.0.113.50"
      public_dns = "ec2-203-0-113-50.ap-southeast-1.compute.amazonaws.com"
    }
  }

  mock_resource "aws_instance" {
    defaults = {
      id         = "i-0123456789abcdef0"
      private_ip = "10.30.0.10"
    }
  }

  mock_resource "aws_security_group" {
    defaults = {
      id = "sg-0123456789abcdef0"
    }
  }

  mock_resource "aws_vpc" {
    defaults = {
      id = "vpc-0123456789abcdef0"
    }
  }
}

mock_provider "local" {}

variables {
  # Pin the values this contract test asserts so a developer's local
  # terraform.tfvars (different key pair name, budget email/limit, AZ override,
  # etc.) does not change the expected defaults under test.
  aws_region           = "ap-southeast-1"
  admin_cidr           = "203.0.113.10/32"
  availability_zones   = []
  budget_alert_email   = "alerts@example.com"
  budget_limit_usd     = "100"
  create_key_pair      = false
  enable_budget        = true
  ssh_key_name         = "ec2-access-key-pair"
  ssh_private_key_path = "~/.ssh/ec2-access-key-pair.pem"
  ssh_public_key_path  = ""
  api_hostname         = ""
  acme_email           = ""
}

# ---------------------------------------------------------------------------
# Default path: sslip.io API hostname, acme_email falls back to budget email
# ---------------------------------------------------------------------------
run "defaults_contract" {
  command = apply

  assert {
    condition     = output.cluster_name == "ecommerce-workload"
    error_message = "cluster_name must default to ecommerce-workload (used by CAPI manifests and HAProxy label selector)."
  }

  assert {
    condition     = output.aws_region == "ap-southeast-1"
    error_message = "aws_region must default to ap-southeast-1."
  }

  assert {
    condition     = output.ssh_key_name == "ec2-access-key-pair"
    error_message = "ssh_key_name must default to the existing console key pair ec2-access-key-pair."
  }

  assert {
    condition     = output.manager_public_ip == "203.0.113.50"
    error_message = "manager_public_ip must expose the Elastic IP."
  }

  assert {
    condition     = output.manager_public_dns == "ec2-203-0-113-50.ap-southeast-1.compute.amazonaws.com"
    error_message = "manager_public_dns must expose the Elastic IP public DNS name."
  }

  assert {
    condition     = output.manager_ssh_command == "ssh -i ~/.ssh/ec2-access-key-pair.pem ubuntu@203.0.113.50"
    error_message = "manager_ssh_command must use ssh_private_key_path and the manager EIP."
  }

  # Self-hosted HTTPS API: default api.<EIP-with-dashes>.sslip.io, no CloudFront.
  assert {
    condition     = output.api_hostname == "api.203-0-113-50.sslip.io"
    error_message = "api_hostname must default to api.<EIP-with-dashes>.sslip.io."
  }

  assert {
    condition     = output.api_base_url == "https://api.203-0-113-50.sslip.io"
    error_message = "api_base_url must be https://<api_hostname> with no trailing slash."
  }

  assert {
    condition     = local.api_base_url == "https://api.203-0-113-50.sslip.io" && !endswith(local.api_base_url, "/")
    error_message = "local.api_base_url must not have a trailing slash."
  }

  # acme_email empty -> fallback to budget_alert_email.
  assert {
    condition     = local.acme_email == "alerts@example.com"
    error_message = "acme_email must fall back to budget_alert_email when empty."
  }

  assert {
    condition     = local.budget_enabled == true
    error_message = "budget must be enabled when enable_budget=true, email is set and limit > 0."
  }

  assert {
    condition     = output.rds_endpoint == "ecommerce-workload-pg.abc123.ap-southeast-1.rds.amazonaws.com"
    error_message = "rds_endpoint must expose the RDS address."
  }

  assert {
    condition     = output.rds_port == 5432
    error_message = "rds_port must default to 5432."
  }

  assert {
    condition     = output.rds_master_username == "dbadmin"
    error_message = "rds_master_username must default to dbadmin."
  }

  assert {
    condition     = output.rds_db_name == "postgres"
    error_message = "rds_db_name must default to postgres."
  }

  assert {
    condition     = output.github_pages_origin == "https://davidk4leido5.github.io"
    error_message = "github_pages_origin must default to the GitHub Pages origin."
  }

  assert {
    condition     = output.admin_cidr == "203.0.113.10/32"
    error_message = "admin_cidr must be exported unchanged."
  }

  assert {
    condition     = output.workload_security_group_id == "sg-0123456789abcdef0"
    error_message = "workload_security_group_id must expose the single workload SG."
  }

  assert {
    condition     = length(output.public_subnet_ids) == 2 && length(output.private_subnet_ids) == 2
    error_message = "There must be exactly two public and two private subnets."
  }

  assert {
    condition     = length(output.availability_zones) == 2
    error_message = "Two AZs must be selected."
  }

  assert {
    condition     = output.manager_instance_id == "i-0123456789abcdef0"
    error_message = "manager_instance_id extra output must expose the manager instance."
  }

  # Env file exports every contract variable plus required extras; no CloudFront.
  assert {
    condition = alltrue([
      for name in [
        "AWS_REGION", "CLUSTER_NAME", "VPC_ID", "PUBLIC_SUBNET_IDS", "PRIVATE_SUBNET_IDS",
        "SSH_KEY_NAME", "MANAGER_PUBLIC_IP", "MANAGER_PUBLIC_DNS", "MANAGER_SSH_COMMAND",
        "WORKLOAD_SECURITY_GROUP_ID", "RDS_ENDPOINT", "RDS_PORT", "RDS_MASTER_SECRET_ARN",
        "API_BASE_URL", "API_HOSTNAME", "GITHUB_PAGES_ORIGIN", "ADMIN_CIDR",
        "RDS_MASTER_USERNAME", "RDS_DB_NAME", "MANAGER_PRIVATE_IP",
      ] : strcontains(local.aws_outputs_env, "export ${name}='")
    ])
    error_message = "Every contract variable plus the required extras must be exported by aws-outputs.env."
  }

  assert {
    condition     = !strcontains(local.aws_outputs_env, "CLOUDFRONT") && !strcontains(local.aws_outputs_env, "cloudfront")
    error_message = "CloudFront variables must not appear in aws-outputs.env."
  }

  assert {
    condition     = strcontains(local.aws_outputs_env, "export API_BASE_URL='https://api.203-0-113-50.sslip.io'") && strcontains(local.aws_outputs_env, "export API_HOSTNAME='api.203-0-113-50.sslip.io'")
    error_message = "API_BASE_URL and API_HOSTNAME must be exported for the default sslip.io hostname."
  }

  assert {
    condition     = strcontains(local.aws_outputs_env, "export AWS_REGION='ap-southeast-1'") && strcontains(local.aws_outputs_env, "export CLUSTER_NAME='ecommerce-workload'") && strcontains(local.aws_outputs_env, "export RDS_PORT='5432'") && strcontains(local.aws_outputs_env, "export RDS_DB_NAME='postgres'") && strcontains(local.aws_outputs_env, "export RDS_MASTER_USERNAME='dbadmin'")
    error_message = "aws-outputs.env must contain the expected static contract values (single-quoted)."
  }

  assert {
    condition     = strcontains(local.aws_outputs_env, "export MANAGER_SSH_COMMAND='ssh -i ~/.ssh/ec2-access-key-pair.pem ubuntu@203.0.113.50'")
    error_message = "MANAGER_SSH_COMMAND must be exported single-quoted."
  }

  assert {
    condition     = !strcontains(local.aws_outputs_env, "export RDS_ENDPOINT=''") && !strcontains(local.aws_outputs_env, "export RDS_MASTER_SECRET_ARN=''") && !strcontains(local.aws_outputs_env, "export MANAGER_PUBLIC_DNS=''") && !strcontains(local.aws_outputs_env, "export API_BASE_URL=''") && !strcontains(local.aws_outputs_env, "export API_HOSTNAME=''")
    error_message = "RDS endpoint/secret ARN, manager public DNS, API base URL and API hostname must not be empty."
  }

  assert {
    condition     = strcontains(local.aws_outputs_env, "export PUBLIC_SUBNET_IDS='${join(",", output.public_subnet_ids)}'") && strcontains(join(",", output.public_subnet_ids), ",")
    error_message = "PUBLIC_SUBNET_IDS must be a comma-separated list of both subnet IDs."
  }

  assert {
    condition     = strcontains(local.aws_outputs_env, "export RDS_MASTER_SECRET_ARN='arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:rds!db-")
    error_message = "RDS_MASTER_SECRET_ARN must be exported from the RDS-managed master secret."
  }
}

# ---------------------------------------------------------------------------
# Custom domain: api_hostname + explicit acme_email, budget email empty
# ---------------------------------------------------------------------------
run "custom_api_hostname" {
  command = apply

  variables {
    api_hostname       = "api.example.com"
    acme_email         = "acme@example.com"
    budget_alert_email = ""
  }

  assert {
    condition     = output.api_hostname == "api.example.com"
    error_message = "A custom api_hostname must be used verbatim."
  }

  assert {
    condition     = output.api_base_url == "https://api.example.com"
    error_message = "api_base_url must be https://<custom api_hostname>."
  }

  assert {
    condition     = local.acme_email == "acme@example.com"
    error_message = "Explicit acme_email must take precedence over budget_alert_email."
  }

  assert {
    condition     = strcontains(local.aws_outputs_env, "export API_BASE_URL='https://api.example.com'") && strcontains(local.aws_outputs_env, "export API_HOSTNAME='api.example.com'")
    error_message = "aws-outputs.env must export the custom API base URL/hostname."
  }

  assert {
    condition     = local.budget_enabled == false
    error_message = "Budget must be skipped when budget_alert_email is empty."
  }
}

# ---------------------------------------------------------------------------
# Values like the user's local terraform.tfvars: budget email set, limit "0",
# no api_hostname, no acme_email. Must plan/apply cleanly:
#   - default sslip.io API hostname
#   - acme_email falls back to budget_alert_email
#   - budget is skipped because limit is 0 (AWS Budgets needs a positive limit)
# ---------------------------------------------------------------------------
run "user_tfvars_like_budget_zero" {
  command = apply

  variables {
    api_hostname         = ""
    acme_email           = ""
    budget_alert_email   = "developer.work.david@gmail.com"
    budget_limit_usd     = "0"
    enable_budget        = true
    ssh_key_name         = "ecommerce-aws"
    ssh_private_key_path = "~/.ssh/ecommerce-aws"
  }

  assert {
    condition     = output.api_hostname == "api.203-0-113-50.sslip.io" && output.api_base_url == "https://api.203-0-113-50.sslip.io"
    error_message = "Defaults must work with the user's tfvars shape (no api_hostname/acme_email)."
  }

  assert {
    condition     = local.acme_email == "developer.work.david@gmail.com"
    error_message = "acme_email must fall back to the user's budget_alert_email."
  }

  assert {
    condition     = local.budget_enabled == false
    error_message = "budget_limit_usd = 0 must skip budget creation instead of failing at AWS."
  }

  assert {
    condition     = output.ssh_key_name == "ecommerce-aws" && output.manager_ssh_command == "ssh -i ~/.ssh/ecommerce-aws ubuntu@203.0.113.50"
    error_message = "Custom key pair name/private key path must flow through to outputs."
  }
}

# ---------------------------------------------------------------------------
# Ops dashboard basic auth: HAProxy userlist/auth rules and credential plumbing
# are embedded in the manager user-data. No credentials are exported by Terraform.
# ---------------------------------------------------------------------------
run "ops_basic_auth_contract" {
  command = apply

  assert {
    condition = alltrue([
      for snippet in [
        "userlist ops_users",
        "user $${OPS_AUTH_USER} insecure-password '$${OPS_AUTH_PASSWORD}'",
        "acl ops_path path_beg /ops /api/ops",
        "acl ops_auth_ok http_auth(ops_users)",
        "http-request auth realm \"Northstar Ops\" if ops_path !ops_auth_ok",
      ] : strcontains(local.manager_user_data, snippet)
    ])
    error_message = "HAProxy must declare the ops_users userlist populated from OPS_AUTH_USER/OPS_AUTH_PASSWORD and require HTTP Basic Auth for /ops and /api/ops only."
  }

  assert {
    condition = alltrue([
      for snippet in [
        "/etc/haproxy/ops-basic-auth.env",
        "openssl rand -hex 16",
        "envsubst '$${OPS_AUTH_USER} $${OPS_AUTH_PASSWORD}'",
      ] : strcontains(local.manager_user_data, snippet)
    ])
    error_message = "Bootstrap must generate ops basic-auth credentials once into /etc/haproxy/ops-basic-auth.env and haproxy-sync.sh must substitute them with envsubst."
  }

  assert {
    condition     = strcontains(local.manager_user_data, "chmod 0600 \"$tmp\"") && length(regexall("http-request auth realm", local.manager_user_data)) == 1
    error_message = "The rendered HAProxy config (which contains the plaintext ops password) must be root-only 0600 and carry exactly one auth rule for the HTTPS frontend."
  }

  assert {
    condition     = !strcontains(local.aws_outputs_env, "OPS_AUTH") && !strcontains(local.aws_outputs_env, "ops-basic-auth")
    error_message = "Ops basic-auth credentials must never be exposed through Terraform outputs or aws-outputs.env."
  }
}

# ---------------------------------------------------------------------------
# Let's Encrypt requires a contact email: both acme_email and
# budget_alert_email empty must fail the plan with a clear precondition error.
# ---------------------------------------------------------------------------
run "missing_acme_email_rejected" {
  command = plan

  variables {
    acme_email         = ""
    budget_alert_email = ""
  }

  expect_failures = [aws_instance.manager]
}

# Invalid custom hostname (scheme included) must be rejected by validation.
run "invalid_api_hostname_rejected" {
  command = plan

  variables {
    api_hostname = "https://api.example.com"
  }

  expect_failures = [var.api_hostname]
}
