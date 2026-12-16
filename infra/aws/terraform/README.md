# AWS Terraform baseline and manager bootstrap

Terraform for the ecommerce AWS phase: a custom VPC, RDS PostgreSQL, a self-hosted
manager EC2 instance (K3s + HAProxy + CAPI tooling prerequisites), a CloudFront
HTTPS API endpoint, and an optional AWS Budget. The manager runs the CAPI/CAPA
management cluster; the workload cluster (one kubeadm control plane plus
gateway, inventory and payments workers) is created by capi-dev's manifests in
`infra/aws/capi` using the outputs produced here.

**The user runs all AWS provisioning.** This module was written and validated
statically/locally only (no `terraform plan`/`apply` against AWS was run).

---

## 1. Architecture

```text
                              Internet
                                 │
          ┌──────────────────────┼───────────────────────────────┐
          │                      │                               │
  https://<dist>.cloudfront.net   ssh -i <key> ubuntu@<EIP>     (admin IP only)
  (CloudFront default TLS)        │                               │
          │                       │                    ┌──────────▼───────────┐
          │ Cache policy TTL 0    │                    │  Manager EC2         │
          │ all methods/headers   │                    │  t4g.medium Ubuntu   │
          ▼                       │                    │  24.04 arm64         │
  ┌───────────────┐  HTTP :80    │                    │  EIP + instance role │
  │  CloudFront   │──────────────┼───────────────────▶│  (Admin + SSM)       │
  │  origin-facing│  (prefix list│                    │                      │
  │  prefix list  │   → SG :80)  │                    │  K3s (CAPI mgmt)     │
  └───────────────┘              │                    │    API 127.0.0.1:6444│
                                 │                    │  HAProxy             │
                                 │                    │    *:80   ──┐        │
  ┌───────────────┐              │                    │    *:6443 ──┼──┐     │
  │ GitHub Pages  │  CORS fetch  │                    │  awscli v2, helm 3   │
  │ static store  │──────────────┘                    │  psql 16, jq, git    │
  └───────────────┘  (API base = CloudFront URL)      └──────┬───────┬───────┘
                                                             │       │
                       ┌─────────────────────────────────────┘       │
                       │  VPC 10.30.0.0/16 (public subnets 10.30.0.0/24,
                       │  10.30.1.0/24, 2 AZs, map_public_ip_on_launch=true)
                       │
          ┌────────────▼─────────────────────────────────────────────┐
          │  CAPI/CAPA workload cluster (created by capi-dev)        │
          │  -- handled by capi-dev's manifests, not this module --  │
          │  1x control plane t4g.medium  (kubeadm, :6443)           │
          │  gateway-md / inventory-md / payments-md (t4g.small)     │
          │  NGINX Gateway Fabric NodePort :30080                    │
          │  All nodes use WORKLOAD_SECURITY_GROUP_ID                │
          └────────────┬─────────────────────────────────────────────┘
                       │ 5432 (private)
          ┌────────────▼─────────────────────────────────────────────┐
          │  RDS PostgreSQL (db.t4g.micro, 20 GB gp3, encrypted)     │
          │  Private DB subnets 10.30.10.0/24 + 10.30.11.0/24 (2 AZ) │
          │  No NAT, no public access; master password managed by    │
          │  RDS in Secrets Manager (never in state)                 │
          └──────────────────────────────────────────────────────────┘
                       ▲
                       │ 5432 from manager SG and workload SG only ── RDS SG
```

### Traffic flows

| Flow | Path | Notes |
|------|------|-------|
| Storefront → API | GitHub Pages browser → `https://<dist>.cloudfront.net` → CloudFront → **HTTP :80** on manager EIP public DNS → HAProxy `:80` (HTTP mode) → all workload nodes `:30080` (NGF NodePort) → ecommerce-gateway → gRPC services | CloudFront terminates viewer TLS. Manager SG allows :80 from the CloudFront origin-facing managed prefix list (`com.amazonaws.global.cloudfront.origin-facing`) plus `admin_cidr` for debugging. |
| Workload control plane API | CAPI controllers/kubeadm/kubelet → `https://<MANAGER_PUBLIC_DNS>:6443` → resolves to manager private IP inside the VPC → HAProxy `:6443` (TCP/TLS passthrough) → control-plane machine `:6443` | TLS is terminated by the workload kube-apiserver; HAProxy does not inspect or terminate TLS. |
| Manager local access to the EIP | CAPI controller pods → `<MANAGER_PUBLIC_DNS>` → EIP → the EIP is added to `lo` on the manager, so the connection stays local and hits HAProxy | Avoids relying on an internet hairpin; pods do not read the manager's `/etc/hosts`. |
| Workload node → endpoint | kubeadm/kubelet resolve `<MANAGER_PUBLIC_DNS>` through a `/etc/hosts` entry injected by capi-dev's KubeadmConfigTemplates: `<MANAGER_PRIVATE_IP> <MANAGER_PUBLIC_DNS>` | Traffic stays in the VPC (source = private IP, allowed by "all from VPC CIDR"). No 0.0.0.0/0 rule on 6443. |
| Manager / pods → RDS | Manager SG / workload SG → RDS SG :5432 → RDS private endpoint | App pods connect with `sslmode=require`. |
| SSH | Admin → manager EIP:22 and workload node public IPs:22 | Only `admin_cidr`. SSM Session Manager is an optional fallback on the manager. |

### Why the manager K3s API listens on 6444

HAProxy must own `:6443` (workload control-plane endpoint) and `:80` (CloudFront
origin) on the manager. K3s's own API server therefore listens on
`127.0.0.1:6444` (`https-listen-port: 6444` in `/etc/rancher/k3s/config.yaml`)
and Traefik is disabled (`disable: [traefik]`) so nothing else binds :80.
`kubectl` on the manager uses kubeconfigs that already point at
`https://127.0.0.1:6444`:

- `/etc/rancher/k3s/k3s.yaml` (mode 0644; used by root and `sudo kubectl` via the K3s kubectl symlink),
- `/home/ubuntu/.kube/config` (owner `ubuntu:ubuntu`, mode 0600; default for `ubuntu`),
- `KUBECONFIG=/home/ubuntu/.kube/config` in `/etc/profile.d/kubeconfig.sh`, `/etc/environment` and `/home/ubuntu/.bashrc`.

Plain `kubectl` works over non-interactive SSH as `ubuntu` (default
`~/.kube/config`) and as root (`/etc/rancher/k3s/k3s.yaml`).

---

## 2. What Terraform creates

| File | Resources |
|------|-----------|
| `vpc.tf` | VPC `10.30.0.0/16` (DNS hostnames/support), IGW, 2 public subnets `10.30.0.0/24` + `10.30.1.0/24` in 2 AZs (`map_public_ip_on_launch = true`, ELB/cluster tags), 2 private DB subnets `10.30.10.0/24` + `10.30.11.0/24` in the same 2 AZs, public route table default route to IGW, private route table with no routes (no NAT) |
| `security-groups.tf` | `<cluster>-manager-sg`, `<cluster>-workload-sg`, `<cluster>-rds-sg` plus explicit ingress/egress rule resources (see section 5) |
| `iam.tf` | `<cluster>-manager-role` (AdministratorAccess + AmazonSSMManagedInstanceCore), `<cluster>-manager-profile`. No IAM users or access keys. |
| `rds.tf` | Private DB subnet group, `aws_db_instance` PostgreSQL `db.t4g.micro`, 20 GB gp3, encrypted, no public access, Single-AZ, 1-day backups, `skip_final_snapshot = true`, `deletion_protection = false`, RDS-managed master password in Secrets Manager. Gated by `create_rds` (default `true`). |
| `manager.tf` | Ubuntu 24.04 LTS arm64 AMI from `aws_ami` (Canonical owner `099720109477`, hvm-ssd-gp3, most recent), key pair reuse (`create_key_pair = false` by default) or import, `t4g.medium` instance, 30 GB gp3 encrypted root, IMDSv2 with hop limit 2, instance profile, gzip+base64 cloud-init user data, EIP + association. |
| `cloudfront.tf` | Cache policy (TTL 0, no cache key), origin request policy (all viewer headers/cookies/query strings), CloudFront distribution with default certificate, HTTPS redirect, all 7 methods, no 5xx error caching, origin = EIP public DNS over HTTP :80. |
| `budget.tf` | Optional monthly COST budget (`enable_budget && budget_alert_email != ""`) with 80% actual and 100% forecasted email alerts. |
| `outputs.tf` | Contract outputs, extras, and `local_file` writing `infra/aws/generated/aws-outputs.env` (mode 0600). |
| `files/`, `templates/` | Manager bootstrap script, HAProxy config template, HAProxy sync script + systemd timer, EIP loopback unit, K3s config, manager env file, cloud-init user-data template. |
| `tests/contract.tftest.hcl` | Mocked-provider contract test (`terraform test`, no AWS calls). |

`infra/aws/generated/` is gitignored (root `.gitignore`), as are Terraform
state, plans, `.terraform/`, `*.tfvars` (except `terraform.tfvars.example`) and
`*.pem`. The module has its own `.gitignore` as a safety net.

---

## 3. Versions (current as of December 2026)

| Component | Version | Notes |
|-----------|---------|-------|
| Terraform | 1.17.3 | `required_version >= 1.9.0` for cross-variable validation; portable binary used for validation: `.tools/terraform/terraform.exe` |
| AWS provider | 6.75.0 | pinned in `versions.tf` + `.terraform.lock.hcl` |
| Local provider | 2.9.1 | writes `aws-outputs.env` |
| Manager K3s | `v1.36.8+k3s1` | K8s 1.36.8; CAPI v1.15.0 supports management clusters on 1.34.x-1.37.x. Deliberately not 1.37.x/1.38. |
| Helm | `v3.22.2` | latest Helm 3.x; capi-dev addons (NGF 2.9.2, metrics-server) are Helm 3 compatible |
| Ubuntu | 24.04 LTS arm64 | resolved at apply time via `aws_ami`: most recent Canonical `ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*` (owner `099720109477`); override with `manager_ami_id` (for example `ami-0bb2f9a96afb94d2d`, 24.04 LTS arm64 in ap-southeast-1 from Canonical's locator in Dec 2026) |
| RDS PostgreSQL | `17.12` | current PostgreSQL 17 minor on RDS (Dec 2026); override with `rds_engine_version` (for example `18.7`) |
| HAProxy | 2.8.x | Ubuntu 24.04 package; config validated with HAProxy 2.8.30 in a container |
| AWS CLI | v2 (latest arm64 installer) | installed by bootstrap to `/usr/local/bin/aws` |

---

## 4. Outputs and `aws-outputs.env`

`terraform apply` writes `infra/aws/generated/aws-outputs.env` (single-quoted,
shell-sourceable, mode 0600) and exposes the same names as `terraform output`:

| Env variable (env file) | Terraform output | Value |
|---|---|---|
| `AWS_REGION` | `aws_region` | `ap-southeast-1` |
| `CLUSTER_NAME` | `cluster_name` | `ecommerce-workload` |
| `VPC_ID` | `vpc_id` | custom VPC ID |
| `PUBLIC_SUBNET_IDS` | `public_subnet_ids` | **comma-separated**, 2 subnets across 2 AZs |
| `PRIVATE_SUBNET_IDS` | `private_subnet_ids` | comma-separated, 2 private DB subnets |
| `SSH_KEY_NAME` | `ssh_key_name` | `ec2-access-key-pair` (default) |
| `MANAGER_PUBLIC_IP` | `manager_public_ip` | EIP |
| `MANAGER_PUBLIC_DNS` | `manager_public_dns` | EIP public DNS, `ec2-x-x-x-x.<region>.compute.amazonaws.com` |
| `MANAGER_SSH_COMMAND` | `manager_ssh_command` | `ssh -i <ssh_private_key_path> ubuntu@<EIP>` (single-quoted; use `eval "$MANAGER_SSH_COMMAND"` in bash) |
| `WORKLOAD_SECURITY_GROUP_ID` | `workload_security_group_id` | SG for **all** CAPI workload nodes |
| `RDS_ENDPOINT` | `rds_endpoint` | RDS hostname |
| `RDS_PORT` | `rds_port` | `5432` |
| `RDS_MASTER_SECRET_ARN` | `rds_master_secret_arn` | Secrets Manager ARN (JSON `username`/`password`) |
| `CLOUDFRONT_API_URL` | `cloudfront_api_url` | `https://<dist>.cloudfront.net` |
| `GITHUB_PAGES_ORIGIN` | `github_pages_origin` | `https://davidk4leido5.github.io` |
| `ADMIN_CIDR` | `admin_cidr` | your admin CIDR |

Extra exports (not part of the original contract, safe to ignore):
`RDS_MASTER_USERNAME` (`dbadmin`), `RDS_DB_NAME` (`postgres`),
`MANAGER_PRIVATE_IP`, `MANAGER_SECURITY_GROUP_ID`, `RDS_SECURITY_GROUP_ID`,
`MANAGER_IAM_ROLE_ARN`, `MANAGER_INSTANCE_PROFILE_NAME`, `MANAGER_INSTANCE_ID`,
`CLOUDFRONT_DISTRIBUTION_ID`, `AVAILABILITY_ZONES`.

The file is written on every apply from the same locals as the outputs, so
`terraform output` and `aws-outputs.env` cannot drift. In bash:

```bash
set -a
. infra/aws/generated/aws-outputs.env
set +a
eval "$MANAGER_SSH_COMMAND"
```

PowerShell does not source `KEY='value'` files; copy the file to the manager
(for example with `scp`) or read individual values with
`terraform output -raw manager_public_ip`.

---

## 5. Security groups (exact rules)

All rules are managed as `aws_vpc_security_group_ingress_rule` /
`aws_vpc_security_group_egress_rule` resources; every SG allows all egress.

**`<cluster>-manager-sg`**
- ingress all protocols from `10.30.0.0/16` (workload nodes, CAPI bootstrap, internal clients)
- ingress all protocols from itself
- ingress tcp/22 from `admin_cidr`
- ingress tcp/80 from CloudFront origin-facing prefix list (`com.amazonaws.global.cloudfront.origin-facing`)
- ingress tcp/80 from `admin_cidr` (debugging)
- ingress tcp/6443 from `admin_cidr` (optional direct API checks; TLS passthrough)
- egress all

**`<cluster>-workload-sg`** (capi-dev maps all four CAPA roles:
`apiserver-lb`, `lb`, `controlplane`, `node` → this SG via
`AWSCluster.spec.network.securityGroupOverrides`, so CAPA creates zero SGs)
- ingress all protocols from `10.30.0.0/16` (manager HAProxy → 6443/30080/22, cluster traffic, RDS clients)
- ingress all protocols from itself (Calico IPIP/VXLAN, etcd 2379/2380, kubelet 10250, kube-proxy, NodePorts)
- ingress tcp/22 from `admin_cidr`
- egress all

**`<cluster>-rds-sg`**
- ingress tcp/5432 from `<cluster>-manager-sg` (init-rds.sh, ad-hoc psql)
- ingress tcp/5432 from `<cluster>-workload-sg` (migration Jobs + app pods)
- egress all

Notes:
- Nothing is open to `0.0.0.0/0` except egress. In particular :6443 is **not**
  world-open: nodes reach the endpoint over the VPC via the `/etc/hosts`
  mapping, and CAPI controller pods reach it locally through the EIP on loopback.
- If you change the architecture so nodes connect to the literal public EIP
  without the `/etc/hosts` mapping, add the nodes' public IPs (or a controlled
  CIDR) to manager :6443; do not expose it to the world unless you accept that
  tradeoff (the workload API server still requires TLS client certificates).
- Workload nodes get public IPv4 addresses only so they can pull images and
  reach AWS APIs without a NAT gateway; their SG only admits admin/VPC traffic.

---

## 6. Manager bootstrap (cloud-init)

User data is rendered from `templates/user-data.yaml.tftpl` + `files/` and
delivered **gzip+base64** (`user_data_base64 = base64gzip(...)`). The rendered
YAML is ~18.9 KB raw, ~7.8 KB gzip+base64, safely under the 16 KB EC2 user-data
limit. To change it, edit the files in this module and re-apply; cloud-init only
runs on first boot.

```text
#cloud-config
packages: ca-certificates curl gnupg jq git gettext-base unzip haproxy rsyslog
          postgresql-client iptables conntrack
write_files:
  /etc/ecommerce/manager.env                 0644  region, cluster, EIP, DNS, versions, ports
  /usr/local/sbin/ecommerce-manager-bootstrap.sh 0755
  /usr/local/sbin/haproxy-sync.sh            0755
  /etc/haproxy/haproxy.cfg.tmpl              0644
  /etc/systemd/system/eip-loopback.service   0644
  /etc/systemd/system/haproxy-sync.service   0644
  /etc/systemd/system/haproxy-sync.timer     0644
  /etc/rancher/k3s/config.yaml               0644  (https-listen-port 6444, disable traefik)
  /etc/profile.d/kubeconfig.sh               0644
runcmd:
  - systemctl daemon-reload
  - /usr/local/sbin/ecommerce-manager-bootstrap.sh
```

`bootstrap.sh` (idempotent, logs to `/var/log/ecommerce-bootstrap.log` and
`/var/log/cloud-init-output.log`):
1. Detects the primary private IP, appends `<private-ip> <MANAGER_PUBLIC_DNS>`
   to `/etc/hosts`, adds the EIP as `/32` on `lo` and enables `eip-loopback.service`
   (re-applies the EIP on every boot).
2. Installs K3s `v1.36.8+k3s1` via get.k3s.io (unless already installed), waits
   for `/readyz` on `127.0.0.1:6444`.
3. Copies the kubeconfig to `/home/ubuntu/.kube/config` (ubuntu:ubuntu 0600).
4. Installs Helm `v3.22.2` (`/usr/local/bin/helm`) and AWS CLI v2
   (`/usr/local/bin/aws`). kubectl/ctr/crictl come from K3s.
5. Enables the SSM agent if present (best effort; SSH is primary).
6. Adds `KUBECONFIG=/home/ubuntu/.kube/config` to `/etc/environment`,
   `/etc/profile.d/kubeconfig.sh` and `/home/ubuntu/.bashrc`.
7. Renders the initial HAProxy config (zero backends is fine), enables
   `haproxy`, enables and starts `haproxy-sync.timer`.

Installed tooling/paths: `/usr/local/bin/{k3s,kubectl,crictl,ctr,helm,aws}`,
`/usr/sbin/haproxy`, `/usr/bin/psql`, `/usr/bin/envsubst`, `/usr/bin/jq`,
`/usr/bin/git`, `/usr/bin/unzip`, `/usr/bin/curl`. clusterctl and
clusterawsadm are **not** installed here; capi-dev's scripts install them (both
have arm64 releases). Ubuntu 24.04 ships psql 16; it connects fine to RDS
PostgreSQL 17.

Storage layout: manager root 30 GB gp3 encrypted; K3s data under
`/var/lib/rancher/k3s`, kubeconfigs as above.

---

## 7. HAProxy sync contract (for capi-dev)

Files on the manager: `/etc/haproxy/haproxy.cfg.tmpl` (source),
`/etc/haproxy/haproxy.cfg` (rendered, managed header `# managed-by: haproxy-sync`),
`/usr/local/sbin/haproxy-sync.sh`, systemd `haproxy-sync.service` (oneshot) +
`haproxy-sync.timer` (`OnBootSec=30s`, `OnUnitActiveSec=10s`).
HAProxy master socket: `/run/haproxy-master.sock`; admin stats socket:
`/run/haproxy/admin.sock`.

Discovery (as root, `KUBECONFIG=/etc/rancher/k3s/k3s.yaml`):
```
kubectl get machines.cluster.x-k8s.io -n capi \
  -l cluster.x-k8s.io/cluster-name=ecommerce-workload -o json
```
- namespace `capi`, label `cluster.x-k8s.io/cluster-name=<CLUSTER_NAME>`;
- role: machines with label `cluster.x-k8s.io/control-plane` (KCP) are control
  planes; every other machine (MachineDeployments, label
  `cluster.x-k8s.io/deployment-name`) is a worker;
- IP: first `status.addresses[]` entry with `type: InternalIP`;
- ignored: machines with `metadata.deletionTimestamp`, phase `Failed`, no
  InternalIP, or an invalid IP (logged);
- no custom annotations or labels are required beyond standard CAPI ones.

Rendered backends:
- `:6443` (TCP passthrough) → every control-plane `InternalIP:6443`;
  health check = TLS handshake (`check check-ssl verify none`); no client cert
  is presented. This is why there is no HTTP `/readyz` check: TLS is not
  terminated by HAProxy.
- `:80` (HTTP mode) → **all** workload machines (control-plane + workers)
  `InternalIP:30080`; health check = TCP connect (NGF's NodePort refuses when
  no ready data-plane pod exists; no HTTP check path is assumed).

Behaviour:
- zero backends is valid: backend has no `server` lines, HAProxy returns 503 on
  :80 and closes :6443; this is the normal state during bootstrap until CAPI
  Machines have InternalIPs. As soon as a control-plane Machine gets an
  InternalIP and its kube-apiserver answers TLS, :6443 starts forwarding.
- new/removed machines are picked up within ~10 s; config is only reloaded when
  it actually changes; unchanged config is a no-op (starts HAProxy if it is down).
- rendered config is validated with `haproxy -c` before an atomic
  `mv` into place; an invalid render never replaces the live config.
- if `kubectl` fails (K3s restarting, API blip) the last good managed config is
  kept; on a brand-new host with no managed config a zero-backend config is
  written so HAProxy still starts.
- `flock` on `/run/haproxy-sync.lock` prevents overlapping runs.
- manual trigger: `sudo systemctl start haproxy-sync.service`; inspect:
  `systemctl status haproxy-sync.timer`, `journalctl -u haproxy-sync.service -n 50`,
  `sudo cat /etc/haproxy/haproxy.cfg`, `echo "show stat" | sudo socat stdio /run/haproxy/admin.sock`
  (socat optional) or `curl -s http://127.0.0.1:80/healthz` through HAProxy.
- K3s API is on `127.0.0.1:6444`, Traefik is disabled, so HAProxy can bind
  `*:80` and `*:6443` without colliding.

### capi-dev integration checklist

- `Cluster.spec.controlPlaneEndpoint` and `AWSCluster.spec.controlPlaneEndpoint`:
  `host = MANAGER_PUBLIC_DNS`, `port = 6443`.
- Workload API server cert SANs must include `MANAGER_PUBLIC_DNS` (and
  optionally `MANAGER_PUBLIC_IP`, useful for `curl --cacert ... https://<EIP>:6443/readyz`).
- KubeadmConfigTemplates (control plane and workers): ensure
  `<MANAGER_PRIVATE_IP> <MANAGER_PUBLIC_DNS>` is in `/etc/hosts` before
  kubeadm runs (idempotent append), so kubeadm/kubelet use the VPC private path.
- `AWSCluster.spec.network.securityGroupOverrides` for `apiserver-lb`, `lb`,
  `controlplane`, `node` → `WORKLOAD_SECURITY_GROUP_ID`.
- `AWSCluster.spec.network.vpc.id = VPC_ID`; subnets = `PUBLIC_SUBNET_IDS`
  (two public subnets, `map_public_ip_on_launch = true`); `sshKeyName = SSH_KEY_NAME`.
- RDS: `psql -h $RDS_ENDPOINT -p $RDS_PORT -U $RDS_MASTER_USERNAME -d $RDS_DB_NAME`
  (default DB `postgres`); fetch `username`/`password` from the JSON secret at
  `RDS_MASTER_SECRET_ARN` with `aws secretsmanager get-secret-value` (the
  manager role can read it); app connections `sslmode=require`.
- Do not create CAPI CRDs/namespace or install clusterctl/clusterawsadm in
  Terraform; capi-dev scripts do `clusterawsadm bootstrap iam` +
  `clusterctl init` on the manager.

---

## 8. Cost estimate (ap-southeast-1, on-demand, USD, approx.)

Based on AWS Price List data for ap-southeast-1 (December 2026) and capi-dev's
workload sizing (1x t4g.medium control plane + 3x t4g.small workers). Prices are
approximate and exclude taxes/free-tier/credits; verify in the AWS Pricing
Calculator before applying.

| Item | Basis | Monthly (approx.) |
|---|---|---|
| Manager EC2 t4g.medium | $0.0424/hr x 730 | $30.95 |
| Workload control plane t4g.medium | $0.0424/hr x 730 | $30.95 |
| Workload workers 3x t4g.small | $0.0212/hr x 730 x 3 | $46.44 |
| EBS gp3 (manager 30 GB + 4 nodes x 20 GB = 110 GB) | ~$0.096/GB-mo | $10.56 |
| RDS db.t4g.micro PostgreSQL Single-AZ | $0.025/hr x 730 | $18.25 |
| RDS gp3 storage 20 GB | ~$0.138/GB-mo | $2.76 |
| Public IPv4: manager EIP + 4 node public IPs | $0.005/hr x 730 x 5 | $18.25 |
| Secrets Manager (RDS-managed master secret) | 1 secret | $0.40 |
| CloudFront | demo traffic inside free tier (1 TB / 10M req) | ~$0.00 |
| CloudWatch/budget/data transfer | minimal for a demo | ~$0.00-2.00 |
| **Total full stack** | | **~USD 155-160 / month** |

Budget: default `budget_limit_usd = "100"` with alerts at 80% actual and 100%
forecasted; the full stack exceeds 100/month on-demand, so treat it as an early
warning and set a limit that matches your tolerance. Destroy the stack when idle
(`terraform destroy` + CAPI cluster deletion) or stop the manager to save its
compute; RDS and EIP/public IPv4 charges continue while the manager is stopped.
CAPI-created workload nodes and EBS volumes are outside this module's cost line
and are managed by capi-dev's manifests.

---

## 9. Usage

### Prerequisites

- Terraform >= 1.9 (portable binary used here: `.tools/terraform/terraform.exe`, gitignored; SHA256 verified against releases.hashicorp.com).
- AWS credentials for the target account configured outside the repo, e.g. `aws configure` / SSO / environment variables. Never put access keys in tfvars.
- An existing EC2 key pair named `ec2-access-key-pair` in `ap-southeast-1` (default), or set `create_key_pair = true` and `ssh_public_key_path`.
- Your public IP in CIDR form for `admin_cidr`.
- The portable AWS CLI is not required for Terraform itself; capi-dev's scripts run on the manager.

### Commands (run from `infra/aws/terraform` on Windows PowerShell)

```powershell
$tf = "..\..\..\.tools\terraform\terraform.exe"   # or terraform on PATH
Copy-Item terraform.tfvars.example terraform.tfvars    # then edit admin_cidr etc.
& $tf init -backend=false
& $tf fmt -check -recursive
& $tf validate
& $tf test                                             # mocked, no AWS calls; optional
& $tf plan -out tfplan
& $tf apply tfplan
```

Notes:
- `terraform init` downloads AWS provider 6.75.0 + local 2.9.1. The lock file
  `.terraform.lock.hcl` is committed for reproducibility.
- `terraform plan` reads AWS (`aws_ami` AMI lookup, managed prefix list, etc.) and
  does not create anything; `apply` creates everything. No AWS commands were run
  while building this module.
- On first boot the manager takes roughly 3-6 minutes (apt packages, K3s, Helm,
  AWS CLI). CloudFront deployment adds 3-10 minutes (`wait_for_deployment = true`).
- If apply fails midway, fix and re-run; resources are idempotent. If the EIP
  was created but the instance failed, re-apply associates it.

### Post-apply checks (user runs these)

```powershell
& $tf output
Get-Content ..\generated\aws-outputs.env
ssh -i .\ec2-access-key-pair.pem ubuntu@<MANAGER_PUBLIC_IP>
```

On the manager:
```bash
set -a; . ~/aws-outputs.env; set +a       # after copying aws-outputs.env to the manager
kubectl get nodes -o wide                 # manager K3s node Ready, kubectl works as ubuntu
kubectl get pods -A | head
systemctl status haproxy-sync.timer --no-pager
systemctl status k3s --no-pager
helm version --short; aws --version; psql --version; haproxy -v | head -1
aws sts get-caller-identity               # verifies the instance role via IMDS
aws secretsmanager get-secret-value --secret-id "$RDS_MASTER_SECRET_ARN" --query SecretString --output text | jq 'keys'
sudo cat /etc/haproxy/haproxy.cfg
```

CloudFront origin check from your laptop (before the workload cluster exists the
origin returns 503/502, which is expected; `error_caching_min_ttl = 0` means
nothing is cached):
```powershell
curl.exe -i "$env:CLOUDFRONT_API_URL/healthz"   # after capi-dev deploy: 200 {"status":"ok"}
```
Direct manager check: `curl.exe -i http://<MANAGER_PUBLIC_IP>/healthz` from
`admin_cidr` (HTTP :80 is allowed from `admin_cidr`).

After capi-dev creates the workload cluster:
```bash
kubectl --kubeconfig "$WORKLOAD_KUBECONFIG" get machines -n capi
sudo systemctl start haproxy-sync.service && sudo journalctl -u haproxy-sync.service -n 20 --no-pager
sudo cat /etc/haproxy/haproxy.cfg | grep -E 'server (cp|web)-'
```

### Teardown

1. Delete the CAPI workload cluster (capi-dev manifests) first so nodes and
   their EBS volumes/public IPs are removed; confirm no instances remain in the VPC.
2. `terraform destroy` in `infra/aws/terraform` (RDS has `skip_final_snapshot = true`
   and `deletion_protection = false`; CloudFront distribution deletion can take
   several minutes).
3. Check the AWS console for leftovers: EIP, the RDS-managed Secrets Manager
   secret (scheduled for deletion with a recovery window), CloudFront
   distribution, and any CAPI-created security groups/instances.

---

## 10. State, secrets and caveats

- **Local state**: `terraform.tfstate` lives in this directory (gitignored). It
  contains resource metadata: EIP, instance ID, private IP, RDS endpoint and
  master secret ARN, key pair name, `admin_cidr`, `ssh_private_key_path`, and the
  generated env content. The RDS master **password is not in state**:
  `manage_master_user_password = true` makes RDS generate and store it in
  Secrets Manager; state only holds the secret ARN. Treat state as sensitive and
  do not commit it. For team use, switch to an encrypted S3 backend with
  DynamoDB/S3 locking (not configured here).
- **Generated env file**: `infra/aws/generated/aws-outputs.env` (mode 0600,
  gitignored) contains endpoints, ARNs and your SSH command, not passwords.
  capi-dev's scripts write RDS application credentials under
  `infra/aws/generated/` too; keep that directory out of git.
- **Key pair**: by default the module reuses the existing console key pair
  `ec2-access-key-pair` and never reads the `.pem`. `ssh_private_key_path` is
  only used to format `MANAGER_SSH_COMMAND`. If the key pair does not exist,
  apply fails; create it in the console or set `create_key_pair = true` with
  `ssh_public_key_path`. The repo-root `ec2-access-key-pair.pem` is ignored by
  `.gitignore`; do not commit or paste it.
- **Manager IAM**: AdministratorAccess + AmazonSSMManagedInstanceCore is a
  deliberate demo choice so CAPA controllers (ambient IMDS credentials),
  `clusterawsadm bootstrap iam`, awscli and init-rds.sh work without custom
  policies. For anything real, replace it with a scoped policy
  (CAPA controllers policy, CloudFormation/IAM bootstrap permissions, Secrets
  Manager read on the RDS secret, EC2/SSM read). No IAM users or access keys are
  created.
- **IMDS**: IMDSv2 only (`http_tokens = required`), hop limit 2 so pods on the
  manager can reach the instance profile. Hop limit 2 also lets any host-network
  pod on the manager obtain the role credentials.
- **RDS**: private, no public access, encrypted with the AWS-managed key by
  default, 1-day backups, `skip_final_snapshot = true`, deletion protection off,
  `auto_minor_version_upgrade = false` (pinned `17.12`), `apply_immediately = true`.
  `sslmode=require` works out of the box; SSL is not forced server-side (no
  custom parameter group). The master username is `dbadmin`; the default
  database is `postgres`; `init-rds.sh` creates the application databases/users.
  The RDS-managed secret is scheduled for deletion with the instance, usually
  with a recovery window, so it may linger briefly after destroy.
- **Existing-RDS mode**: `create_rds = false` + `existing_rds_*` overrides keeps
  RDS creation separable. However, the console-created `database-1` lives in the
  default VPC (`172.31.x`), which is not reachable from this `10.30.0.0/16` VPC
  without VPC peering, and its security group would need to admit the manager
  and workload SGs. Reusing it therefore needs extra networking work; the
  Terraform-managed RDS is the clean path for this architecture.
- **CloudFront / EIP origin**:
  - Origin is `aws_eip.manager.public_dns` over HTTP :80, protected by the
    CloudFront origin-facing prefix list plus `admin_cidr`.
  - The EIP is added to `lo` on the manager so local clients (CAPI controller
    pods, host tools) can reach `https://<EIP>:6443` without an internet
    hairpin. CloudFront and external clients still go through the internet
    gateway to the EIP; the EIP mapping is unaffected by the loopback address.
  - Do not release or re-associate the EIP while the distribution exists;
    CloudFront caches the origin DNS name. If the EIP changes (destroy/recreate),
    re-apply so the distribution origin is updated. If you replace the manager
    instance, the EIP association is re-created by Terraform.
  - `viewer_certificate` uses the default CloudFront certificate, so
    `minimum_protocol_version` is intentionally omitted (the provider only
    allows it with a custom certificate). The URL is the CloudFront default
    domain; no ACM certificate or custom domain is created.
  - Origin request policy `allViewer` forwards all headers including `Host`
    (the CloudFront domain); NGF's HTTPRoute matches any hostname, and the
    gateway's CORS allowlist must contain `GITHUB_PAGES_ORIGIN`.
  - The distribution has no access logging (would require an S3 bucket) and no
    WAF. CloudFront's default error pages are used; 5xx error caching is disabled.
- **Manager instance lifecycle**: the AMI is resolved via `aws_ami` and
  `ignore_changes = [ami]` prevents silent replacement when Canonical publishes
  a new image. To pick up a new AMI: `terraform apply -replace=aws_instance.manager`
  (this wipes the manager's K3s/CAPI state on its root volume). User-data
  changes are applied in place (stop/start) because
  `user_data_replace_on_change = false`; cloud-init does not re-run on its own.
  To re-run bootstrap manually: `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh`
  (idempotent) after updating the files, or `sudo cloud-init clean --logs && sudo reboot`
  for a full cloud-init rerun.
- **SSM**: Ubuntu 24.04 AWS AMIs normally include the SSM agent snap; bootstrap
  enables it best-effort. SSH with the key pair is the primary access path. If
  SSM is needed and the agent is absent, install `amazon-ssm-agent` from snap and
  start it manually.
- **CloudFront + private GHCR images**: unrelated to Terraform, but note that
  the GitHub Container Registry packages must be public (or nodes configured
  with image pull secrets) for CAPI nodes to pull
  `ghcr.io/davidk4leido5/ecommerce-*` images.
- **HAProxy / NodePort**: NodePort 30080 is only reachable from the VPC (and
  through HAProxy on the manager). The workload SG does not open 30080 to the
  internet; CloudFront connects to the manager EIP, not to nodes directly.
- **Budget**: account-wide COST budget (no tag filter because cost allocation
  tags must be activated separately). Created only when `enable_budget = true`
  and `budget_alert_email` is non-empty.
- **No NAT**: manager and workload nodes sit in public subnets with public IPv4
  addresses and an IGW default route; RDS sits in private subnets with no route
  to the IGW. This keeps the demo simple and cheap (no NAT gateway) at the cost
  of public IPv4 charges on the nodes.

---

## 11. Validation performed (no AWS calls, no plan/apply)

Environment: Windows, portable Terraform 1.17.3 in `.tools/terraform`
(SHA256 verified against `releases.hashicorp.com`), AWS provider 6.75.0, local
provider 2.9.1, Docker 29.9.3 (Ubuntu 24.04 container, HAProxy 2.8.30).

| Check | Result |
|---|---|
| `terraform init -backend=false` | providers installed; `.terraform.lock.hcl` created |
| `terraform fmt -check -recursive` | exit 0 |
| `terraform validate` | `Success! The configuration is valid.` |
| `terraform test` (mocked AWS + local providers, no network/AWS) | 1 passed, 0 failed; asserts all 16 contract outputs + extras, env file content/quoting, RDS secret ARN, key reuse defaults, CloudFront URL, SSH command |
| Cloud-init render | raw 18,885 bytes, gzip+base64 7,768 bytes (under 16 KB EC2 limit); PyYAML parse OK; 9 `write_files`; embedded scripts pass `bash -n` |
| `bash -n` on `bootstrap.sh`, `haproxy-sync.sh` (host + extracted from user-data) | OK |
| HAProxy config syntax (`haproxy -c -f`) for zero-backend and populated configs | valid |
| Sync-script scenarios in Ubuntu 24.04 container with stub kubectl/systemctl (13 assertions) | 13 passed, 0 failed: zero-backend bootstrap; 1 CP + workers discovered (CP also gets :30080); duplicate IP deduped; deleting/Failed/no-IP/invalid-IP ignored; unchanged config no reload; kubectl failure keeps last good config; all machines removed -> zero backends; fresh host + kubectl failure -> zero-backend config; real HAProxy boots and listens on :80/:6443; :80 returns 503 with no backend |
| Provider schema checks | `aws_eip.public_dns`, `user_data_base64`/`user_data_replace_on_change`, `custom_error_response.error_caching_min_ttl`, `manage_master_user_password`, SG prefix-list/self-reference rules, custom CloudFront policies confirmed against provider 6.75.0 schema |
| External facts checked | Helm v3.22.2 linux-arm64 tarball and AWS CLI aarch64 zip URLs return HTTP 200; K3s `v1.36.8+k3s1` release asset exists; RDS PostgreSQL 17.12 is a current RDS minor (Dec 2026 release notes); Canonical locator lists Ubuntu 24.04 LTS arm64 hvm-ssd-gp3 AMI for ap-southeast-1 (serial 20261211) |

Not run (user performs): `terraform plan`/`apply` against AWS, SSH/bootstrap,
RDS connectivity, CloudFront deployment, CAPI cluster creation. Live behaviour
to watch on first apply: `aws_ami` lookup (confirm it resolves the expected 24.04 arm64 image in your region), K3s install on arm64, HAProxy
service start/reload with systemd, EIP loopback + split-horizon DNS from nodes,
CloudFront origin health, RDS secret retrieval.

---

## 12. Troubleshooting

- **Cloud-init / bootstrap**: `sudo cloud-init status --long`, `sudo tail -200 /var/log/cloud-init-output.log`,
  `sudo cat /var/log/ecommerce-bootstrap.log`.
- **K3s**: `sudo systemctl status k3s`, `sudo journalctl -u k3s -n 100`,
  `sudo k3s kubectl get nodes`. Confirm `/etc/rancher/k3s/config.yaml` has
  `https-listen-port: 6444` and `disable: [traefik]`; port 6443 must be held by
  HAProxy only (`sudo ss -ltnp | grep -E ':(80|6443|6444) '`).
- **HAProxy**: `sudo haproxy -c -f /etc/haproxy/haproxy.cfg`,
  `sudo journalctl -u haproxy -n 100`, `sudo journalctl -u haproxy-sync.service -n 100`,
  `sudo systemctl list-timers haproxy-sync.timer`. If :80 returns 503, check
  whether Machines have InternalIPs and whether NGF NodePort 30080 is listening
  on a node: `curl -i http://<node-private-ip>:30080/healthz` from the manager.
- **CloudFront 502/503/504**: expected while the manager bootstraps or before
  NGF is installed. Check `curl -i http://<EIP>/healthz` from `admin_cidr` and
  the manager SG allows :80 from the CloudFront prefix list. DNS changes for the
  origin can take a few minutes.
- **CAPI cluster cannot reach the API endpoint**: confirm
  `MANAGER_PUBLIC_DNS` resolves to `MANAGER_PRIVATE_IP` on the nodes
  (`getent hosts <MANAGER_PUBLIC_DNS>`), the manager has the EIP on loopback
  (`ip -4 addr show dev lo`), HAProxy :6443 has a control-plane backend
  (`grep 'server cp-' /etc/haproxy/haproxy.cfg`), and the control-plane machine
  has the endpoint DNS in its API server cert SANs.
- **CloudFront origin fails with 504**: origin read timeout is 30 s; the origin
  must answer on :80. Check that `map_public_ip_on_launch` is active and the EIP
  association exists (`terraform output manager_public_ip`).
- **RDS connection refused/timeout**: run init-rds.sh on the manager; check RDS
  SG allows 5432 from the manager/workload SGs, DB subnets are the private ones,
  and the secret username is `dbadmin` (or `RDS_MASTER_USERNAME`).

---

## 13. File map

```text
infra/aws/terraform/
  versions.tf variables.tf locals.tf vpc.tf security-groups.tf iam.tf
  rds.tf manager.tf cloudfront.tf budget.tf outputs.tf
  terraform.tfvars.example README.md .gitignore .terraform.lock.hcl
  files/
    bootstrap.sh haproxy-sync.sh haproxy.cfg.tmpl
    haproxy-sync.service haproxy-sync.timer eip-loopback.service
    k3s-config.yaml.tftpl kubeconfig.sh
  templates/
    user-data.yaml.tftpl manager.env.tftpl
  tests/
    contract.tftest.hcl
infra/aws/generated/            (gitignored; created by terraform apply)
  aws-outputs.env
```
