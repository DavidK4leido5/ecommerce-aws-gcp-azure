# RDS PostgreSQL in the private DB subnets. The master password is generated and
# managed by RDS in Secrets Manager (manage_master_user_password = true): it never
# appears in Terraform configuration or state, only the secret ARN does.
# Initial database: the RDS default "postgres" database (db_name is not set).
# capi-dev's init-rds.sh connects to "postgres" and creates gateway_db,
# inventory_db, payments_db and per-service users.
#
# Teardown-friendly: skip_final_snapshot = true, deletion_protection = false,
# backup_retention_period = 1, apply_immediately = true.

resource "aws_db_subnet_group" "this" {
  count = var.create_rds ? 1 : 0

  name        = "${local.name_prefix}-db-subnets"
  description = "Private DB subnets for the ${local.name_prefix} RDS PostgreSQL instance"
  subnet_ids  = aws_subnet.private[*].id

  tags = {
    Name = "${local.name_prefix}-db-subnets"
  }
}

resource "aws_db_instance" "this" {
  count = var.create_rds ? 1 : 0

  identifier = "${local.name_prefix}-pg"

  engine         = "postgres"
  engine_version = var.rds_engine_version
  instance_class = var.rds_instance_class

  allocated_storage = var.rds_allocated_storage
  storage_type      = "gp3"
  storage_encrypted = true
  kms_key_id        = var.rds_kms_key_id != "" ? var.rds_kms_key_id : null

  # RDS creates the default "postgres" database; application databases are
  # created by init-rds.sh on the manager.
  db_name  = null
  username = var.rds_master_username
  port     = var.rds_port

  manage_master_user_password   = true
  master_user_secret_kms_key_id = var.rds_master_user_secret_kms_key_id != "" ? var.rds_master_user_secret_kms_key_id : null

  db_subnet_group_name   = aws_db_subnet_group.this[0].name
  vpc_security_group_ids = [aws_security_group.rds.id]
  publicly_accessible    = false
  multi_az               = var.rds_multi_az

  backup_retention_period    = var.rds_backup_retention_period
  skip_final_snapshot        = var.rds_skip_final_snapshot
  final_snapshot_identifier  = var.rds_skip_final_snapshot ? null : "${local.name_prefix}-pg-final"
  deletion_protection        = var.rds_deletion_protection
  auto_minor_version_upgrade = var.rds_auto_minor_version_upgrade
  apply_immediately          = true
  copy_tags_to_snapshot      = true

  tags = {
    Name = "${local.name_prefix}-pg"
  }
}
