# Manager instance role. For a learning demo the manager gets AdministratorAccess so
# the CAPI/CAPA controllers (via IMDS from K3s pods), clusterawsadm bootstrap (CloudFormation
# + IAM roles), awscli and init-rds.sh (Secrets Manager) all work without hand-crafted
# policies. AmazonSSMManagedInstanceCore enables Session Manager as an SSH fallback.
# No IAM users or access keys are created. Tighten this role before any real workload.

data "aws_partition" "current" {}

locals {
  manager_assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Action    = "sts:AssumeRole"
        Principal = { Service = "ec2.amazonaws.com" }
      },
    ]
  })
}

resource "aws_iam_role" "manager" {
  name               = "${local.name_prefix}-manager-role"
  description        = "Manager EC2 role for CAPI/CAPA bootstrap demo (AdministratorAccess + SSM)"
  assume_role_policy = local.manager_assume_role_policy

  tags = {
    Name = "${local.name_prefix}-manager-role"
  }
}

resource "aws_iam_role_policy_attachment" "manager" {
  for_each = toset([
    "arn:${data.aws_partition.current.partition}:iam::aws:policy/AdministratorAccess",
    "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore",
  ])

  role       = aws_iam_role.manager.name
  policy_arn = each.value
}

resource "aws_iam_instance_profile" "manager" {
  name = "${local.name_prefix}-manager-profile"
  role = aws_iam_role.manager.name

  tags = {
    Name = "${local.name_prefix}-manager-profile"
  }
}
