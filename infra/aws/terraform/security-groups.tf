# Security groups. Simple, explicit rules for the learning demo:
#   manager SG  - all traffic from the VPC + itself, SSH from admin_cidr, HTTP 80
#                 from CloudFront's origin-facing prefix list (+ admin_cidr for
#                 debugging), 6443 from admin_cidr for optional direct API checks.
#   workload SG - all traffic from the VPC + itself (Calico/IPIP/VXLAN, etcd,
#                 kubelet, kube-proxy, NodePorts), SSH 22 from admin_cidr.
#                 CAPI attaches this single SG to every workload node via
#                 AWSCluster.spec.network.securityGroupOverrides (all 4 roles).
#   RDS SG      - 5432 from the manager SG and the workload SG only.
# All SGs allow all egress (image pulls, AWS APIs, CloudFront origin is inbound).
#
# `admin_cidr` gets 6443 on the manager for optional direct API debugging; normal
# bootstrap traffic is manager<->nodes over VPC private IPs (nodes map
# MANAGER_PUBLIC_DNS to MANAGER_PRIVATE_IP in /etc/hosts; the manager's EIP is on
# loopback so CAPI controller pods reach the public endpoint locally), so 6443
# does NOT need to be open to 0.0.0.0/0.

data "aws_ec2_managed_prefix_list" "cloudfront_origin_facing" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

# --- Manager ------------------------------------------------------------------

resource "aws_security_group" "manager" {
  name        = "${local.name_prefix}-manager-sg"
  description = "Manager EC2: SSH, CloudFront-facing HTTP 80, K8s API from admin, all VPC traffic"
  vpc_id      = aws_vpc.this.id

  tags = {
    Name = "${local.name_prefix}-manager-sg"
  }
}

resource "aws_vpc_security_group_ingress_rule" "manager_from_vpc_all" {
  security_group_id = aws_security_group.manager.id
  description       = "All protocols from the VPC CIDR (workload nodes, CAPI bootstrap, internal clients)"
  ip_protocol       = "-1"
  cidr_ipv4         = var.vpc_cidr
}

resource "aws_vpc_security_group_ingress_rule" "manager_from_self_all" {
  security_group_id            = aws_security_group.manager.id
  description                  = "All protocols from the manager security group itself"
  ip_protocol                  = "-1"
  referenced_security_group_id = aws_security_group.manager.id
}

resource "aws_vpc_security_group_ingress_rule" "manager_ssh_admin" {
  security_group_id = aws_security_group.manager.id
  description       = "SSH from the administrator IP"
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
  cidr_ipv4         = var.admin_cidr
}

resource "aws_vpc_security_group_ingress_rule" "manager_http_cloudfront" {
  security_group_id = aws_security_group.manager.id
  description       = "HTTP 80 from CloudFront origin-facing servers (CloudFront -> manager EIP -> HAProxy -> NGF)"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront_origin_facing.id
}

resource "aws_vpc_security_group_ingress_rule" "manager_http_admin" {
  security_group_id = aws_security_group.manager.id
  description       = "HTTP 80 from the administrator IP for direct debugging"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = var.admin_cidr
}

resource "aws_vpc_security_group_ingress_rule" "manager_k8s_api_admin" {
  security_group_id = aws_security_group.manager.id
  description       = "Workload Kubernetes API through HAProxy from the administrator IP (optional direct checks; TLS passthrough)"
  ip_protocol       = "tcp"
  from_port         = local.haproxy_api_port
  to_port           = local.haproxy_api_port
  cidr_ipv4         = var.admin_cidr
}

resource "aws_vpc_security_group_egress_rule" "manager_egress_all" {
  security_group_id = aws_security_group.manager.id
  description       = "All outbound traffic"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# --- Workload nodes (CAPI control plane + workers) ----------------------------

resource "aws_security_group" "workload" {
  name        = "${local.name_prefix}-workload-sg"
  description = "CAPI workload nodes (control plane + gateway/inventory/payments workers): cluster traffic + admin SSH"
  vpc_id      = aws_vpc.this.id

  tags = {
    Name = "${local.name_prefix}-workload-sg"
  }
}

resource "aws_vpc_security_group_ingress_rule" "workload_from_vpc_all" {
  security_group_id = aws_security_group.workload.id
  description       = "All protocols from the VPC CIDR (manager HAProxy/CAPI -> 6443/30080/22, RDS clients, cluster traffic)"
  ip_protocol       = "-1"
  cidr_ipv4         = var.vpc_cidr
}

resource "aws_vpc_security_group_ingress_rule" "workload_from_self_all" {
  security_group_id            = aws_security_group.workload.id
  description                  = "All protocols between workload nodes (Calico IPIP/VXLAN, etcd 2379/2380, kubelet 10250, kube-proxy, NodePorts)"
  ip_protocol                  = "-1"
  referenced_security_group_id = aws_security_group.workload.id
}

resource "aws_vpc_security_group_ingress_rule" "workload_ssh_admin" {
  security_group_id = aws_security_group.workload.id
  description       = "SSH from the administrator IP"
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
  cidr_ipv4         = var.admin_cidr
}

resource "aws_vpc_security_group_egress_rule" "workload_egress_all" {
  security_group_id = aws_security_group.workload.id
  description       = "All outbound traffic (GHCR image pulls, AWS APIs, RDS)"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# --- RDS ----------------------------------------------------------------------

resource "aws_security_group" "rds" {
  name        = "${local.name_prefix}-rds-sg"
  description = "RDS PostgreSQL: 5432 from the manager and workload security groups only"
  vpc_id      = aws_vpc.this.id

  tags = {
    Name = "${local.name_prefix}-rds-sg"
  }
}

resource "aws_vpc_security_group_ingress_rule" "rds_postgres_from_manager" {
  security_group_id            = aws_security_group.rds.id
  description                  = "PostgreSQL 5432 from the manager (init-rds.sh, ad-hoc psql)"
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.manager.id
}

resource "aws_vpc_security_group_ingress_rule" "rds_postgres_from_workload" {
  security_group_id            = aws_security_group.rds.id
  description                  = "PostgreSQL 5432 from workload nodes (migration Jobs and gateway/inventory/payments pods)"
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.workload.id
}

resource "aws_vpc_security_group_egress_rule" "rds_egress_all" {
  security_group_id = aws_security_group.rds.id
  description       = "All outbound traffic"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}
