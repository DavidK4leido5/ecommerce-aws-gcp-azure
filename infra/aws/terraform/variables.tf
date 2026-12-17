# ---------------------------------------------------------------------------
# Core / naming
# ---------------------------------------------------------------------------

variable "aws_region" {
  description = "AWS region for all resources (VPC, EC2, EIP, RDS, budget)."
  type        = string
  default     = "ap-southeast-1"

  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]$", var.aws_region))
    error_message = "aws_region must be an AWS region name such as ap-southeast-1."
  }
}

variable "cluster_name" {
  description = "CAPI Cluster name. Used for resource names, tags and the HAProxy Machine label selector cluster.x-k8s.io/cluster-name=<cluster_name>."
  type        = string
  default     = "ecommerce-workload"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,30}[a-z0-9]$", var.cluster_name))
    error_message = "cluster_name must be 3-32 characters, lowercase alphanumeric or hyphen, starting with a letter and ending with an alphanumeric character."
  }
}

variable "environment" {
  description = "Value for the Environment tag (Project=ecommerce-aws-gcp-azure, ManagedBy=terraform are fixed)."
  type        = string
  default     = "demo"
}

# ---------------------------------------------------------------------------
# Access / SSH
# ---------------------------------------------------------------------------

variable "admin_cidr" {
  description = "Your administrator public IP in CIDR form (for example 203.0.113.10/32). Used for SSH to the manager and workload nodes, direct HTTP debugging, and optional direct K8s API debugging. Required; 0.0.0.0/0 is rejected."
  type        = string

  validation {
    condition     = can(regex("^([0-9]{1,3}[.]){3}[0-9]{1,3}/([0-9]|[12][0-9]|3[0-2])$", var.admin_cidr)) && var.admin_cidr != "0.0.0.0/0"
    error_message = "admin_cidr must be an IPv4 CIDR such as 203.0.113.10/32 and must not be 0.0.0.0/0."
  }
}

variable "ssh_key_name" {
  description = "Name of the EC2 key pair used for the manager and (via CAPI AWSMachineTemplates) the workload nodes. Default reuses the key pair created in the AWS console."
  type        = string
  default     = "ec2-access-key-pair"

  validation {
    condition     = can(regex("^[A-Za-z0-9._ -]{1,255}$", var.ssh_key_name))
    error_message = "ssh_key_name must be 1-255 characters of letters, digits, spaces, dots, underscores or hyphens (EC2 key pair name rules)."
  }
}

variable "create_key_pair" {
  description = "Set to true to import a new EC2 key pair from ssh_public_key_path. Default false reuses the existing key pair named ssh_key_name (for example the console-created ec2-access-key-pair)."
  type        = bool
  default     = false
}

variable "ssh_public_key_path" {
  description = "Path to the SSH public key file to import when create_key_pair = true (ignored otherwise)."
  type        = string
  default     = ""

  validation {
    condition     = !var.create_key_pair || var.ssh_public_key_path != ""
    error_message = "ssh_public_key_path is required when create_key_pair = true."
  }
}

variable "ssh_private_key_path" {
  description = "Private key path used ONLY to format the MANAGER_SSH_COMMAND output. Does not need to exist at apply time and is never read by Terraform."
  type        = string
  default     = "~/.ssh/ec2-access-key-pair.pem"

  validation {
    condition     = var.ssh_private_key_path != ""
    error_message = "ssh_private_key_path must not be empty."
  }
}

# ---------------------------------------------------------------------------
# Networking
# ---------------------------------------------------------------------------

variable "vpc_cidr" {
  description = "CIDR block for the custom VPC."
  type        = string
  default     = "10.30.0.0/16"

  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0))
    error_message = "vpc_cidr must be a valid IPv4 CIDR block."
  }
}

variable "public_subnet_cidrs" {
  description = "Two public subnet CIDRs in different AZs (manager + CAPI workload nodes). Nodes get public IPv4 addresses; there is no NAT gateway."
  type        = list(string)
  default     = ["10.30.0.0/24", "10.30.1.0/24"]

  validation {
    condition     = length(var.public_subnet_cidrs) == 2 && alltrue([for c in var.public_subnet_cidrs : can(cidrhost(c, 0))])
    error_message = "public_subnet_cidrs must contain exactly two valid IPv4 CIDR blocks."
  }
}

variable "private_subnet_cidrs" {
  description = "Two private subnet CIDRs in different AZs for the RDS DB subnet group. No route to the internet (no NAT)."
  type        = list(string)
  default     = ["10.30.10.0/24", "10.30.11.0/24"]

  validation {
    condition     = length(var.private_subnet_cidrs) == 2 && alltrue([for c in var.private_subnet_cidrs : can(cidrhost(c, 0))])
    error_message = "private_subnet_cidrs must contain exactly two valid IPv4 CIDR blocks."
  }
}

variable "availability_zones" {
  description = "Optional explicit list of two AZ names (for example [\"ap-southeast-1a\", \"ap-southeast-1b\"]). Leave empty to use the first two available AZs in the region."
  type        = list(string)
  default     = []

  validation {
    condition     = length(var.availability_zones) == 0 || length(var.availability_zones) == 2
    error_message = "availability_zones must be empty or contain exactly two AZ names."
  }
}

# ---------------------------------------------------------------------------
# Manager EC2 / cloud-init tooling
# ---------------------------------------------------------------------------

variable "manager_instance_type" {
  description = "Manager EC2 instance type (arm64; runs K3s + CAPI controllers). Default t4g.small (2 GB, Free Tier eligible) with a 2 GB swapfile added by bootstrap; set t4g.medium for 4 GB on a paid account."
  type        = string
  default     = "t4g.small"
}

variable "manager_ami_id" {
  description = "Optional explicit AMI ID for the manager. Leave empty to resolve the most recent Canonical Ubuntu 24.04 LTS arm64 (ebs-gp3) AMI (owner 099720109477) via aws_ami."
  type        = string
  default     = ""
}

variable "manager_volume_size" {
  description = "Root EBS volume size in GiB for the manager (gp3, encrypted)."
  type        = number
  default     = 30

  validation {
    condition     = var.manager_volume_size >= 8 && var.manager_volume_size <= 200
    error_message = "manager_volume_size must be between 8 and 200 GiB."
  }
}

variable "manager_k3s_version" {
  description = "Pinned K3s version for the manager (CAPI v1.15.0 supports management clusters on Kubernetes 1.34.x-1.37.x). Default v1.36.8+k3s1, released 2026-12-16."
  type        = string
  default     = "v1.36.8+k3s1"

  validation {
    condition     = can(regex("^v[0-9]+[.][0-9]+[.][0-9]+[+]k3s[0-9]+$", var.manager_k3s_version))
    error_message = "manager_k3s_version must look like v1.36.8+k3s1."
  }
}

variable "manager_helm_version" {
  description = "Pinned Helm 3 version installed on the manager (capi-dev addons use Helm-3-compatible charts)."
  type        = string
  default     = "v3.22.2"

  validation {
    condition     = can(regex("^v[0-9]+[.][0-9]+[.][0-9]+$", var.manager_helm_version))
    error_message = "manager_helm_version must look like v3.22.2."
  }
}

# ---------------------------------------------------------------------------
# RDS PostgreSQL
# ---------------------------------------------------------------------------

variable "create_rds" {
  description = "Create the Terraform-managed RDS PostgreSQL instance. Set false to use existing_rds_* overrides (that instance must be reachable from this VPC and its security group must allow 5432 from the manager/workload SGs)."
  type        = bool
  default     = true
}

variable "rds_instance_class" {
  description = "RDS instance class."
  type        = string
  default     = "db.t4g.micro"
}

variable "rds_engine_version" {
  description = "RDS PostgreSQL engine version (major or full minor). Default 17.12 is the current PostgreSQL 17 minor on RDS as of December 2026; override to 18.x if desired."
  type        = string
  default     = "17.12"

  validation {
    condition     = can(regex("^[0-9]+([.][0-9]+)?$", var.rds_engine_version))
    error_message = "rds_engine_version must be a PostgreSQL version such as 17 or 17.12."
  }
}

variable "rds_allocated_storage" {
  description = "RDS storage size in GiB (gp3, encrypted)."
  type        = number
  default     = 20

  validation {
    condition     = var.rds_allocated_storage >= 20 && var.rds_allocated_storage <= 400
    error_message = "rds_allocated_storage must be between 20 and 400 GiB."
  }
}

variable "rds_port" {
  description = "RDS PostgreSQL port."
  type        = number
  default     = 5432

  validation {
    condition     = var.rds_port >= 1 && var.rds_port <= 65535
    error_message = "rds_port must be a valid TCP port."
  }
}

variable "rds_master_username" {
  description = "RDS master username (the password is generated and managed by RDS in Secrets Manager; never set in Terraform)."
  type        = string
  default     = "dbadmin"

  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{0,62}$", var.rds_master_username)) && var.rds_master_username != "postgres"
    error_message = "rds_master_username must start with a lowercase letter, contain only lowercase letters/digits/underscores, and must not be 'postgres'."
  }
}

variable "rds_db_name" {
  description = "Logical default database name reported in outputs (RDS PostgreSQL always provides the 'postgres' database; init-rds.sh creates gateway_db/inventory_db/payments_db)."
  type        = string
  default     = "postgres"

  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{0,62}$", var.rds_db_name))
    error_message = "rds_db_name must be a valid lowercase PostgreSQL identifier."
  }
}

variable "rds_backup_retention_period" {
  description = "Automated backup retention in days (1 for the demo; 0 disables backups)."
  type        = number
  default     = 1

  validation {
    condition     = var.rds_backup_retention_period >= 0 && var.rds_backup_retention_period <= 35
    error_message = "rds_backup_retention_period must be between 0 and 35 days."
  }
}

variable "rds_skip_final_snapshot" {
  description = "Skip the final snapshot on destroy (true for easy teardown)."
  type        = bool
  default     = true
}

variable "rds_deletion_protection" {
  description = "RDS deletion protection (false for easy teardown)."
  type        = bool
  default     = false
}

variable "rds_multi_az" {
  description = "Deploy RDS Multi-AZ (roughly doubles RDS cost; false for the demo)."
  type        = bool
  default     = false
}

variable "rds_auto_minor_version_upgrade" {
  description = "Let RDS auto-upgrade minor versions during the maintenance window. False keeps the pinned rds_engine_version stable."
  type        = bool
  default     = false
}

variable "rds_kms_key_id" {
  description = "Optional KMS key ID/ARN for RDS storage encryption. Leave empty to use the AWS-managed key (aws/rds)."
  type        = string
  default     = ""
}

variable "rds_master_user_secret_kms_key_id" {
  description = "Optional KMS key ID/ARN for the RDS-managed master password secret. Leave empty to use the AWS-managed Secrets Manager key (aws/secretsmanager)."
  type        = string
  default     = ""
}

# Existing-RDS mode overrides (used only when create_rds = false)
variable "existing_rds_endpoint" {
  description = "Existing RDS endpoint hostname (used only when create_rds = false)."
  type        = string
  default     = ""

  validation {
    condition     = var.create_rds || var.existing_rds_endpoint != ""
    error_message = "existing_rds_endpoint is required when create_rds = false."
  }
}

variable "existing_rds_port" {
  description = "Existing RDS port (used only when create_rds = false)."
  type        = number
  default     = 5432
}

variable "existing_rds_master_secret_arn" {
  description = "Secrets Manager ARN of the existing RDS master user secret (JSON with username/password), used only when create_rds = false."
  type        = string
  default     = ""

  validation {
    condition     = var.create_rds || var.existing_rds_master_secret_arn != ""
    error_message = "existing_rds_master_secret_arn is required when create_rds = false."
  }
}

variable "existing_rds_master_username" {
  description = "Master username of the existing RDS instance (used only when create_rds = false)."
  type        = string
  default     = "dbadmin"

  validation {
    condition     = var.create_rds || var.existing_rds_master_username != ""
    error_message = "existing_rds_master_username is required when create_rds = false."
  }
}

# ---------------------------------------------------------------------------
# Self-hosted HTTPS API on the manager (HAProxy :443 + Let's Encrypt via certbot)
# and storefront origin
# ---------------------------------------------------------------------------

variable "api_hostname" {
  description = "Public hostname for the API served by HAProxy on the manager (:443, Let's Encrypt certificate). Leave empty for the default api.<EIP-with-dashes>.sslip.io, which sslip.io wildcard DNS resolves to the manager Elastic IP automatically (no DNS setup). Set your own lowercase FQDN (for example api.example.com) and point its A record at MANAGER_PUBLIC_IP to use a custom domain; Let's Encrypt issues a certificate for this exact name."
  type        = string
  default     = ""

  validation {
    condition     = var.api_hostname == "" || (length(var.api_hostname) <= 253 && can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$", var.api_hostname)))
    error_message = "api_hostname must be empty (default sslip.io hostname) or a lowercase DNS name with at least one dot, such as api.example.com (no scheme, port or path)."
  }
}

variable "acme_email" {
  description = "Contact email for Let's Encrypt registration and expiry notices. Leave empty to fall back to budget_alert_email; if both are empty, terraform plan/apply fails because Let's Encrypt requires a contact email."
  type        = string
  default     = ""

  validation {
    condition     = var.acme_email == "" || can(regex("^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+[.][A-Za-z]{2,}$", var.acme_email))
    error_message = "acme_email must be empty or a valid email address such as you@example.com."
  }
}

variable "github_pages_origin" {
  description = "Origin of the static storefront on GitHub Pages (scheme + host, no trailing slash). Exported as GITHUB_PAGES_ORIGIN and intended for the gateway CORS_ORIGINS; the Pages site calls the API at API_BASE_URL."
  type        = string
  default     = "https://davidk4leido5.github.io"

  validation {
    condition     = can(regex("^https://[A-Za-z0-9.-]+(:[0-9]+)?$", var.github_pages_origin))
    error_message = "github_pages_origin must be an https:// origin without a path or trailing slash, e.g. https://davidk4leido5.github.io."
  }
}

# ---------------------------------------------------------------------------
# Optional AWS Budget
# ---------------------------------------------------------------------------

variable "enable_budget" {
  description = "Enable the monthly AWS Budget when budget_alert_email is set and budget_limit_usd is greater than 0. With the default empty email, or a limit of 0, no budget is created."
  type        = bool
  default     = true
}

variable "budget_alert_email" {
  description = "Email address for AWS Budget alerts. Also used as the Let's Encrypt contact email (acme_email) when acme_email is empty. Leave empty to skip budget creation (then acme_email must be set)."
  type        = string
  default     = ""

  validation {
    condition     = var.budget_alert_email == "" || can(regex("^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+[.][A-Za-z]{2,}$", var.budget_alert_email))
    error_message = "budget_alert_email must be empty or a valid email address such as you@example.com."
  }
}

variable "budget_limit_usd" {
  description = "Monthly AWS Budget limit in USD (account-wide COST budget). Alerts fire at 80% actual and 100% forecasted. Set to \"0\" to skip creating the budget (AWS Budgets requires a positive limit; useful to keep budget_alert_email for ACME while opting out of budget creation)."
  type        = string
  default     = "100"

  validation {
    condition     = can(regex("^[0-9]+([.][0-9]{1,2})?$", var.budget_limit_usd))
    error_message = "budget_limit_usd must be a non-negative number such as 100 or 100.50 (0 disables budget creation)."
  }
}
