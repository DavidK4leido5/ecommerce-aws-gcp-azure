# Manager EC2 instance: Ubuntu 24.04 LTS arm64 (t4g.medium) running K3s (CAPI
# management cluster), HAProxy, Helm, AWS CLI v2, psql client and the CAPI
# tooling prerequisites. The instance profile is attached before boot so CAPA
# controllers can call AWS via IMDS (hop limit 2) and SSM can register.
#
# User data is rendered from templates/ and files/ in this module and delivered
# gzip+base64 encoded (EC2 user data is limited to 16 KB; the rendered YAML is
# larger because it embeds the bootstrap and HAProxy sync scripts).

# Current Canonical Ubuntu 24.04 LTS arm64 (ebs-gp3) AMI. The name pattern matches
# the official image names published by Canonical (owner 099720109477), e.g.
# ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-20261211. Override
# with manager_ami_id (for example the ami-... returned by the EC2 console or
# Canonical's image locator) if you need a specific image.
data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"]

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*"]
  }

  filter {
    name   = "architecture"
    values = ["arm64"]
  }

  filter {
    name   = "root-device-type"
    values = ["ebs"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

resource "aws_key_pair" "manager" {
  count = var.create_key_pair ? 1 : 0

  key_name   = var.ssh_key_name
  public_key = var.create_key_pair && var.ssh_public_key_path != "" ? file(pathexpand(var.ssh_public_key_path)) : ""

  tags = {
    Name = var.ssh_key_name
  }

  lifecycle {
    precondition {
      condition     = var.ssh_public_key_path != "" && fileexists(pathexpand(var.ssh_public_key_path))
      error_message = "create_key_pair = true requires ssh_public_key_path to point at an existing SSH public key file (for example ~/.ssh/ecommerce-aws.pub)."
    }
  }
}

locals {
  manager_env = templatefile("${path.module}/templates/manager.env.tftpl", {
    aws_region         = var.aws_region
    cluster_name       = var.cluster_name
    capi_namespace     = local.capi_namespace
    manager_public_ip  = aws_eip.manager.public_ip
    manager_public_dns = aws_eip.manager.public_dns
    k3s_version        = var.manager_k3s_version
    k3s_api_port       = local.k3s_api_port
    helm_version       = var.manager_helm_version
    haproxy_api_port   = local.haproxy_api_port
    haproxy_http_port  = local.haproxy_http_port
    workload_nodeport  = local.workload_nodeport
  })

  k3s_config = templatefile("${path.module}/files/k3s-config.yaml.tftpl", {
    hostname = local.manager_hostname
  })

  manager_user_data = templatefile("${path.module}/templates/user-data.yaml.tftpl", {
    hostname             = local.manager_hostname
    manager_env          = local.manager_env
    bootstrap_script     = file("${path.module}/files/bootstrap.sh")
    haproxy_sync_script  = file("${path.module}/files/haproxy-sync.sh")
    haproxy_cfg_template = file("${path.module}/files/haproxy.cfg.tmpl")
    eip_loopback_service = file("${path.module}/files/eip-loopback.service")
    haproxy_sync_service = file("${path.module}/files/haproxy-sync.service")
    haproxy_sync_timer   = file("${path.module}/files/haproxy-sync.timer")
    k3s_config           = local.k3s_config
    kubeconfig_profile   = file("${path.module}/files/kubeconfig.sh")
  })
}

resource "aws_instance" "manager" {
  ami                    = var.manager_ami_id != "" ? var.manager_ami_id : data.aws_ami.ubuntu.id
  instance_type          = var.manager_instance_type
  subnet_id              = aws_subnet.public[0].id
  vpc_security_group_ids = [aws_security_group.manager.id]
  iam_instance_profile   = aws_iam_instance_profile.manager.name
  key_name               = var.ssh_key_name

  associate_public_ip_address          = true
  instance_initiated_shutdown_behavior = "stop"

  # gzip+base64 so the embedded scripts fit the 16 KB EC2 user-data limit.
  # Change user_data_replace_on_change only if you want user-data edits to
  # recreate the manager (which wipes K3s state on the root volume).
  user_data                   = null
  user_data_base64            = base64gzip(local.manager_user_data)
  user_data_replace_on_change = false

  # IMDSv2 only; hop limit 2 lets CAPA/CAPI controller pods reach the instance
  # profile credentials at 169.254.169.254.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
    http_protocol_ipv6          = "disabled"
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.manager_volume_size
    encrypted             = true
    delete_on_termination = true

    tags = {
      Name = "${local.name_prefix}-manager-root"
    }
  }

  tags = {
    Name = "${local.name_prefix}-manager"
  }

  depends_on = [
    aws_iam_instance_profile.manager,
    aws_iam_role_policy_attachment.manager,
    aws_internet_gateway.this,
    aws_route.public_default,
    aws_route_table_association.public,
  ]

  lifecycle {
    # The Ubuntu AMI is resolved from SSM at apply time; a newly published AMI
    # must not silently replace the manager (which would wipe K3s/CAPI state).
    # To pick up a new AMI: terraform apply -replace=aws_instance.manager.
    ignore_changes = [ami]
  }
}

# Elastic IP: public IPv4 for SSH, the CloudFront origin (public DNS) and the
# workload control-plane endpoint (public DNS, mapped to the private IP inside
# the VPC by /etc/hosts on the nodes and on the manager).
resource "aws_eip" "manager" {
  domain = "vpc"

  tags = {
    Name = "${local.name_prefix}-manager-eip"
  }

  depends_on = [aws_internet_gateway.this]
}

resource "aws_eip_association" "manager" {
  allocation_id = aws_eip.manager.id
  instance_id   = aws_instance.manager.id

  depends_on = [aws_internet_gateway.this]
}
