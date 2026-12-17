# Local contract test. Runs entirely against mocked AWS/local providers:
# no AWS credentials, network calls, or state are needed and nothing is written.
#   terraform init -backend=false && terraform test
#
# Verifies the output contract consumed by capi-dev/runbook and key defaults.

mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["ap-southeast-1a", "ap-southeast-1b", "ap-southeast-1c"]
    }
  }

  mock_data "aws_ec2_managed_prefix_list" {
    defaults = {
      id = "pl-0123456789abcdef0"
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

  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      domain_name = "d111111abcdef8.cloudfront.net"
      id          = "E1234567890ABC"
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
  # terraform.tfvars (different key pair name, budget email, AZ override, etc.)
  # does not change the expected defaults under test.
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
}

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

  assert {
    condition     = output.cloudfront_api_url == "https://d111111abcdef8.cloudfront.net"
    error_message = "cloudfront_api_url must be https://<distribution domain name>."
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

  assert {
    condition = alltrue([
      for name in [
        "AWS_REGION", "CLUSTER_NAME", "VPC_ID", "PUBLIC_SUBNET_IDS", "PRIVATE_SUBNET_IDS",
        "SSH_KEY_NAME", "MANAGER_PUBLIC_IP", "MANAGER_PUBLIC_DNS", "MANAGER_SSH_COMMAND",
        "WORKLOAD_SECURITY_GROUP_ID", "RDS_ENDPOINT", "RDS_PORT", "RDS_MASTER_SECRET_ARN",
        "CLOUDFRONT_API_URL", "GITHUB_PAGES_ORIGIN", "ADMIN_CIDR",
        "RDS_MASTER_USERNAME", "RDS_DB_NAME", "MANAGER_PRIVATE_IP",
      ] : strcontains(local.aws_outputs_env, "export ${name}='")
    ])
    error_message = "Every contract variable plus the required extras must be exported by aws-outputs.env."
  }

  assert {
    condition     = strcontains(local.aws_outputs_env, "export AWS_REGION='ap-southeast-1'") && strcontains(local.aws_outputs_env, "export CLUSTER_NAME='ecommerce-workload'") && strcontains(local.aws_outputs_env, "export RDS_PORT='5432'") && strcontains(local.aws_outputs_env, "export CLOUDFRONT_API_URL='https://d111111abcdef8.cloudfront.net'") && strcontains(local.aws_outputs_env, "export RDS_DB_NAME='postgres'") && strcontains(local.aws_outputs_env, "export RDS_MASTER_USERNAME='dbadmin'")
    error_message = "aws-outputs.env must contain the expected static/contract values (single-quoted)."
  }

  assert {
    condition     = strcontains(local.aws_outputs_env, "export MANAGER_SSH_COMMAND='ssh -i ~/.ssh/ec2-access-key-pair.pem ubuntu@203.0.113.50'")
    error_message = "MANAGER_SSH_COMMAND must be exported single-quoted."
  }

  assert {
    condition     = !strcontains(local.aws_outputs_env, "export RDS_ENDPOINT=''") && !strcontains(local.aws_outputs_env, "export RDS_MASTER_SECRET_ARN=''") && !strcontains(local.aws_outputs_env, "export MANAGER_PUBLIC_DNS=''")
    error_message = "RDS endpoint/secret ARN and manager public DNS must not be empty in aws-outputs.env."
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
