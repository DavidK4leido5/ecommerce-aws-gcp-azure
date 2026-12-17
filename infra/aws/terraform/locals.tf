locals {
  common_tags = {
    Project     = "ecommerce-aws-gcp-azure"
    ManagedBy   = "terraform"
    Environment = var.environment
  }

  name_prefix = var.cluster_name

  availability_zones = length(var.availability_zones) > 0 ? var.availability_zones : slice(data.aws_availability_zones.available.names, 0, 2)

  # Fixed architecture ports (see README "Ports and endpoints"):
  #   manager K3s API        127.0.0.1:6444 (local only; HAProxy owns 6443)
  #   HAProxy HTTPS          *:443 -> all workload machines:30080 (TLS terminated here, NGF NodePort)
  #   HAProxy HTTP           *:80  -> ACME HTTP-01 webroot + 301 redirect to HTTPS
  #   HAProxy workload API   *:6443 -> control-plane machines:6443 (TCP passthrough)
  k3s_api_port       = 6444
  haproxy_api_port   = 6443
  haproxy_http_port  = 80
  haproxy_https_port = 443
  workload_nodeport  = 30080
  capi_namespace     = "capi"

  manager_hostname = "${var.cluster_name}-manager"

  # Public API hostname and HTTPS base URL. Default uses sslip.io wildcard DNS:
  # api.<EIP-with-dashes>.sslip.io resolves publicly to the manager Elastic IP, so
  # no CloudFront, DNS record or ACM certificate is needed. Override api_hostname
  # with your own FQDN (A record -> MANAGER_PUBLIC_IP) to use a custom domain;
  # Let's Encrypt issues the certificate for this exact name.
  api_hostname = var.api_hostname != "" ? var.api_hostname : "api.${replace(aws_eip.manager.public_ip, ".", "-")}.sslip.io"
  api_base_url = "https://${local.api_hostname}"

  # ACME contact email: explicit acme_email, otherwise budget_alert_email.
  # aws_instance.manager has a precondition that this is non-empty (Let's Encrypt
  # requires a contact email; see variables.tf).
  acme_email = var.acme_email != "" ? var.acme_email : var.budget_alert_email

  # RDS abstraction: Terraform-managed by default; existing instance via
  # create_rds = false + existing_rds_* overrides.
  rds_endpoint          = var.create_rds ? try(aws_db_instance.this[0].address, "") : var.existing_rds_endpoint
  rds_port              = var.create_rds ? try(aws_db_instance.this[0].port, var.rds_port) : var.existing_rds_port
  rds_master_secret_arn = var.create_rds ? try(aws_db_instance.this[0].master_user_secret[0].secret_arn, "") : var.existing_rds_master_secret_arn
  rds_master_username   = var.create_rds ? var.rds_master_username : var.existing_rds_master_username
  rds_db_name           = var.rds_db_name

  generated_dir    = "${path.module}/../generated"
  outputs_env_path = "${local.generated_dir}/aws-outputs.env"
}
