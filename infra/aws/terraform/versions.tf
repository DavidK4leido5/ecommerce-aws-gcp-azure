# Provider and Terraform version pins for the AWS baseline.
# Validated with Terraform 1.17.3, AWS provider 6.75.0, local provider 2.9.1
# (current releases as of December 2026; see README.md).
terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.75.0"
    }
    local = {
      source  = "hashicorp/local"
      version = "2.9.1"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = local.common_tags
  }
}
