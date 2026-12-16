locals {
  common_tags = {
    Project     = "ecommerce-aws-gcp-azure"
    ManagedBy   = "terraform"
    Environment = var.environment
  }

  name_prefix = var.cluster_name

  availability_zones = length(var.availability_zones) > 0 ? var.availability_zones : slice(data.aws_availability_zones.available.names, 0, 2)

  # Fixed architecture ports (see README "Ports and endpoints"):
  #   manager K3s API       127.0.0.1:6444 (local only; HAProxy owns 6443)
  #   HAProxy workload API  *:6443 -> control-plane machines:6443
  #   HAProxy HTTP          *:80   -> all workload machines:30080 (NGF NodePort)
  k3s_api_port      = 6444
  haproxy_api_port  = 6443
  haproxy_http_port = 80
  workload_nodeport = 30080
  capi_namespace    = "capi"

  manager_hostname = "${var.cluster_name}-manager"

  # RDS abstraction: Terraform-managed by default; existing instance via
  # create_rds = false + existing_rds_* overrides.
  rds_endpoint          = var.create_rds ? try(aws_db_instance.this[0].address, "") : var.existing_rds_endpoint
  rds_port              = var.create_rds ? try(aws_db_instance.this[0].port, var.rds_port) : var.existing_rds_port
  rds_master_secret_arn = var.create_rds ? try(aws_db_instance.this[0].master_user_secret[0].secret_arn, "") : var.existing_rds_master_secret_arn
  rds_master_username   = var.create_rds ? var.rds_master_username : var.existing_rds_master_username
  rds_db_name           = var.rds_db_name

  cloudfront_origin_id = "manager-eip"
  generated_dir        = "${path.module}/../generated"
  outputs_env_path     = "${local.generated_dir}/aws-outputs.env"
}
