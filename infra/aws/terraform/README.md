# AWS Terraform baseline and manager bootstrap

Terraform for the ecommerce AWS phase: a custom VPC, RDS PostgreSQL, a self-hosted
manager EC2 instance running K3s, HAProxy and certbot (Let's Encrypt), a
self-hosted HTTPS API on the manager Elastic IP, an optional AWS Budget, and the
generated `aws-outputs.env` consumed by capi-dev's scripts. There is no CDN or
managed TLS front door: the manager terminates TLS on `:443` for the API
hostname, serves the ACME HTTP-01 challenge on `:80`, and passes the workload
Kubernetes API through on `:6443`, and protects `/ops*` and `/api/ops*` with HTTP Basic
Auth. The CAPI/CAPA workload cluster (one kubeadm control plane plus dedicated VPS pools:
`t3.micro` gateway/inventory/payments micro VPS with up to two app pods each (750m CPU
request per pod), and a `t3.small` platform node for NGF/CoreDNS/metrics-server/Prometheus) is created by the manifests in
`infra/aws/capi` using the outputs produced here.

**The user runs all AWS provisioning.** This module was written and validated
statically/locally only (no `terraform plan`/`apply` against AWS was run for
this revision).

---

## 1. Architecture

~~~text
                              Internet
                                 |
          +----------------------+---------------------------------------+
          |                      |                                       |
  https://<API_HOSTNAME>         |  HTTP :80 (ACME + 301 -> HTTPS)       ssh -i <key> ubuntu@<EIP>
  e.g. api.49-148-35-181.sslip.io|                                       | (admin_cidr only)
  (Let's Encrypt cert, HTTP/2)   |                                       |
          | TCP 443              |                            +----------v-----------+
          v                      v                            |  Manager EC2         |
  +------------------------------------------+                |  t4g.small  Ubuntu   |
  |  Manager EC2 - public edge               |                |  24.04 arm64         |
  |  HAProxy *:443  TLS termination          |                |  EIP + instance role |
  |    cert: /etc/haproxy/certs/api.pem      |                |  (Admin + SSM)       |
  |    -> all workload nodes :30080          |                |                      |
  |    basic auth on /ops*, /api/ops* only   |                |  ops creds generated |
  |    (user ops, random; other routes open) |                |  at first boot       |
  |  HAProxy *:80   ACME HTTP-01 webroot     |                |  K3s (CAPI mgmt)     |
  |    + 301 redirect to HTTPS               |                |    API 127.0.0.1:6444|
  |  HAProxy *:6443 -> control-plane :6443   |                |  certbot + LE cert   |
  |  certbot (webroot) + certbot.timer       |                |  acme-webroot helper |
  |  acme-webroot.service (127.0.0.1:8080)   |----------------|  awscli v2, helm 3   |
  +----------------+-------------------------+                |  psql 16, jq, git    |
                   |  VPC 10.30.0.0/16 (2 public subnets, 2 AZs, no NAT) +------+-------+
                   |                                                  |       |
          +--------v--------------------------------------------------v-------v-------+
          |  CAPI/CAPA workload cluster (created by capi-dev, infra/aws/capi)         |
          |  1x control plane t3.small x86_64 (kubeadm, :6443)                        |
          |  dedicated VPS pools, up to two app pods per micro VPS (750m CPU request): |
          |    service pools t3.micro x86_64: gateway-md 1-2 | inventory-md 1-2 |      |
          |                                  payments-md 1-2                           |
          |    platform pool t3.small 1-1: NGF controller/data plane, CoreDNS,        |
          |                                metrics-server, Prometheus, cert-generator   |
          |  app pods select their pool via nodeSelector; NGINX Gateway Fabric         |
          |  NodePort :30080 on every node                                            |
          |  All nodes use WORKLOAD_SECURITY_GROUP_ID                                 |
          +--------------------------------+------------------------------------------+
                                           | 5432 (private)
          +--------------------------------v------------------------------------------+
          |  RDS PostgreSQL (db.t4g.micro, 20 GB gp3, encrypted, private)             |
          |  Private DB subnets 10.30.10.0/24 + 10.30.11.0/24 (2 AZs)                 |
          |  Master password managed by RDS in Secrets Manager (never in state)       |
          +---------------------------------------------------------------------------+
~~~

The React storefront on GitHub Pages calls `https://<API_HOSTNAME>/api/...`
directly. Browsers verify the Let's Encrypt certificate for `API_HOSTNAME`;
CORS on the gateway allows `GITHUB_PAGES_ORIGIN`. The React ops dashboard at
`https://<API_HOSTNAME>/ops/` and its `/api/ops/*` endpoints share that origin and
sit behind HAProxy Basic Auth; GitHub Pages `/ops` redirects to the API origin because
Pages cannot enforce server-side auth. `/` storefront and other `/api/*` routes stay
public.

### Traffic flows

| Flow | Path | Notes |
|------|------|-------|
| Storefront -> API | Browser -> `https://<API_HOSTNAME>:443` -> HAProxy TLS termination -> all workload nodes `<InternalIP>:30080` (NGF NodePort) -> ecommerce-gateway -> gRPC services | TLS >= 1.2, HTTP/2 + HTTP/1.1 via ALPN. Manager SG allows 443 from `0.0.0.0/0`. |
| Ops dashboard -> API | Browser `https://<API_HOSTNAME>/ops/` (HTTP Basic Auth) -> HAProxy -> NGF -> gateway React SPA/assets + `/api/ops/{overview,metrics,logs}` | Only `/ops*` and `/api/ops*` require Basic Auth. Credentials: `/etc/haproxy/ops-basic-auth.env` on the manager (root 0600, generated once at bootstrap, user `ops` + 128-bit random password); `aws-up.sh` copies them to gitignored `infra/aws/generated/ops-basic-auth.txt`. Never in Terraform state/outputs. |
| ACME HTTP-01 | Let's Encrypt -> `http://<API_HOSTNAME>/.well-known/acme-challenge/<token>` -> HAProxy `:80` -> local `acme-webroot` helper (127.0.0.1:8080) -> `/var/www/certbot` | All other HTTP paths get a `301` to `https://<host><request-uri>` (same path and query). Manager SG allows 80 from `0.0.0.0/0`. |
| Workload control plane API | CAPI controllers / kubeadm / kubelet -> internal classic ELB `ecommerce-workload-apiserver` (CAPA-created, scheme internal, workload SG, DNS in `Cluster.spec.controlPlaneEndpoint`) -> control-plane machine `:6443` | TLS is terminated by the workload kube-apiserver. The ELB is required by CAPA's kubeadm control plane and resolves to private IPs inside the VPC; 6443 is not open to 0.0.0.0/0. |
| Manager local access to the EIP | CAPI controller pods -> `<MANAGER_PUBLIC_DNS>` -> EIP. The EIP is added to `lo` on the manager, so local connections stay local and hit HAProxy | Avoids relying on an internet hairpin; pods do not read the manager's `/etc/hosts`. Also lets the manager curl `https://<API_HOSTNAME>/` locally (sslip.io resolves to the EIP, which is local). |
| Workload node -> API endpoint | kubeadm/kubelet resolve the internal ELB DNS (private IPs inside the VPC); `<MANAGER_PUBLIC_DNS>` is still mapped to `<MANAGER_PRIVATE_IP>` in `/etc/hosts` for the admin HAProxy `:6443` path | Traffic stays in the VPC (source = private IP, allowed by "all from VPC CIDR"). No 0.0.0.0/0 rule on 6443. |
| Admin -> workload API via manager | `https://<MANAGER_PUBLIC_DNS>:6443` -> manager EIP -> HAProxy `:6443` -> control-plane machine `:6443` | Admin/fallback path; kubeadm uses the internal ELB endpoint. `MANAGER_PUBLIC_DNS` and `MANAGER_PUBLIC_IP` are extra API server certSANs. |
| Manager / pods -> RDS | Manager SG / workload SG -> RDS SG :5432 -> RDS private endpoint | App pods connect with `sslmode=no-verify` (TLS encrypted, RDS CA not verified by Node `pg` v9; `require` is treated as `verify-full`). |
| SSH | Admin -> manager EIP:22 and workload node public IPs:22 | Only `admin_cidr`. SSM Session Manager is an optional fallback on the manager. |
| Certbot -> Let's Encrypt | Manager outbound HTTPS -> ACME API; Let's Encrypt inbound HTTP :80 for validation | Manager egress is open; no inbound SSH/key required for certbot. |

### Ports on the manager

| Port | Process | Purpose |
|---|---|---|
| 443 | HAProxy (TLS) | Public HTTPS API (Let's Encrypt cert for `API_HOSTNAME`), proxies to workload nodes :30080 |
| 80 | HAProxy (HTTP) | ACME HTTP-01 challenge (webroot) + 301 redirect to HTTPS |
| 6443 | HAProxy (TCP) | Workload Kubernetes API passthrough to control-plane machines :6443 |
| 6444 | K3s apiserver/supervisor, `127.0.0.1` only | Manager (CAPI management) Kubernetes API; HAProxy owns 6443 so K3s moves to 6444 |
| 22 | sshd | Admin SSH (admin_cidr) |
| 8080 | acme-webroot helper, `127.0.0.1` only | Serves `/var/www/certbot` to HAProxy `:80` for ACME tokens |

The manager's own kubectl works as before: kubeconfigs already point at
`https://127.0.0.1:6444`, namely `/etc/rancher/k3s/k3s.yaml` (mode 0644, used by
root and `sudo kubectl`) and `/home/ubuntu/.kube/config` (ubuntu:ubuntu 0600),
with `KUBECONFIG=/home/ubuntu/.kube/config` in `/etc/profile.d/kubeconfig.sh`,
`/etc/environment` and `/home/ubuntu/.bashrc`. Plain `kubectl` works over
non-interactive SSH as `ubuntu` and as root. K3s disables Traefik so nothing
else binds :80.

### API hostname: sslip.io by default, custom domain optional

- `api_hostname` empty (default): `api.<EIP-with-dashes>.sslip.io`, for example
  `49.148.35.181` -> `api.49-148-35-181.sslip.io`. sslip.io is a public wildcard
  DNS service: any `*.49-148-35-181.sslip.io` record resolves to `49.148.35.181`,
  so no DNS setup, no domain purchase and no certificate purchase are needed.
  sslip.io is a third-party service; for a durable setup use your own domain.
- Custom domain: set `api_hostname = "api.example.com"` in `terraform.tfvars`,
  create an **A record** `api.example.com -> MANAGER_PUBLIC_IP` before apply (or
  before re-running bootstrap), and set `acme_email` (or rely on
  `budget_alert_email`). Let's Encrypt HTTP-01 needs the name to resolve publicly
  to the EIP and port 80 to reach the manager; DNS-only (no CDN proxy in front)
  is required.
- `API_BASE_URL` is `https://<API_HOSTNAME>` (no trailing slash) and
  `API_HOSTNAME` is the bare hostname. Both are Terraform outputs and exported
  in `aws-outputs.env`; the GitHub Pages `API_BASE_URL` repository variable
  should be set to `API_BASE_URL`.

---

## 2. What Terraform creates

| File | Resources |
|------|-----------|
| `vpc.tf` | VPC `10.30.0.0/16` (DNS hostnames/support), IGW, 2 public subnets `10.30.0.0/24` + `10.30.1.0/24` in 2 regional AZs (`map_public_ip_on_launch = true`, ELB/cluster tags, Local Zones excluded), 2 private DB subnets `10.30.10.0/24` + `10.30.11.0/24` in the same 2 AZs, public route table default route to IGW, private route table with no routes (no NAT) |
| `security-groups.tf` | `<cluster>-manager-sg`, `<cluster>-workload-sg`, `<cluster>-rds-sg` plus explicit ingress/egress rule resources (see section 5) |
| `iam.tf` | `<cluster>-manager-role` (AdministratorAccess + AmazonSSMManagedInstanceCore), `<cluster>-manager-profile`. No IAM users or access keys. |
| `rds.tf` | Private DB subnet group, `aws_db_instance` PostgreSQL `db.t4g.micro`, 20 GB gp3, encrypted, no public access, Single-AZ, 1-day backups, `skip_final_snapshot = true`, `deletion_protection = false`, RDS-managed master password in Secrets Manager. Gated by `create_rds` (default `true`). |
| `manager.tf` | Canonical Ubuntu 24.04 LTS arm64 AMI via `aws_ami` (owner `099720109477`, hvm-ssd-gp3, most recent; override `manager_ami_id`), key pair reuse (`create_key_pair = false` by default) or import, Elastic IP allocated **before** the instance (so its IP/DNS and the default sslip.io API hostname can be embedded in user_data; associated right after the instance), `t4g.medium` instance, 30 GB gp3 encrypted root, IMDSv2 with hop limit 2, instance profile, gzip+base64 cloud-init user data. A `precondition` fails the plan when both `acme_email` and `budget_alert_email` are empty. |
| `budget.tf` | Optional monthly COST budget, created only when `enable_budget` is true, `budget_alert_email` is non-empty and `budget_limit_usd` > 0; 80% actual and 100% forecasted email alerts. A limit of `0` skips budget creation. |
| `outputs.tf` | Contract outputs, extras, and `local_file` writing `infra/aws/generated/aws-outputs.env` (mode 0600). |
| `files/` | `bootstrap.sh` (first-boot setup incl. certbot), `haproxy.cfg.tmpl`, `haproxy-sync.sh`, `haproxy-sync.service/.timer`, `haproxy-cert-deploy.sh` (certbot deploy hook), `acme-webroot.service`, `eip-loopback.service`, `k3s-config.yaml.tftpl`, `kubeconfig.sh`. |
| `templates/` | `user-data.yaml.tftpl` (cloud-init), `manager.env.tftpl` (`/etc/ecommerce/manager.env`). |
| `tests/contract.tftest.hcl` | Mocked-provider contract test (`terraform test`, no AWS calls): default sslip.io hostname, custom domain, user-tfvars-like budget 0, missing ACME email rejection, invalid hostname rejection. |

There is no CDN distribution, no managed prefix list, no certificate resource in
AWS, and no ACME/Route53 resources: certificates live on the manager and are
issued/renewed by certbot against Let's Encrypt.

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
| Ubuntu | 24.04 LTS arm64 | resolved at apply time via `aws_ami` (Canonical `ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*`); override with `manager_ami_id` (for example `ami-0bb2f9a96afb94d2d`, 24.04 LTS arm64 in ap-southeast-1 from Canonical's locator in Dec 2026) |
| certbot | 2.9.0 | Ubuntu 24.04 `certbot` package (with `certbot.timer`); webroot plugin, deploy hook under `/etc/letsencrypt/renewal-hooks/deploy/` |
| Let's Encrypt | ACME v2 (HTTP-01) | certificate for `API_HOSTNAME`; renewed by `certbot.timer` |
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
| `SSH_KEY_NAME` | `ssh_key_name` | `ec2-access-key-pair` (default) or your tfvars value |
| `MANAGER_PUBLIC_IP` | `manager_public_ip` | EIP |
| `MANAGER_PUBLIC_DNS` | `manager_public_dns` | EIP public DNS, `ec2-x-x-x-x.<region>.compute.amazonaws.com` (still used for the workload control-plane endpoint split horizon) |
| `MANAGER_SSH_COMMAND` | `manager_ssh_command` | `ssh -i <ssh_private_key_path> ubuntu@<EIP>` (single-quoted; use `eval "$MANAGER_SSH_COMMAND"` in bash) |
| `WORKLOAD_SECURITY_GROUP_ID` | `workload_security_group_id` | SG for **all** CAPI workload nodes |
| `RDS_ENDPOINT` | `rds_endpoint` | RDS hostname |
| `RDS_PORT` | `rds_port` | `5432` |
| `RDS_MASTER_SECRET_ARN` | `rds_master_secret_arn` | Secrets Manager ARN (JSON `username`/`password`) |
| `API_BASE_URL` | `api_base_url` | `https://<API_HOSTNAME>` (no trailing slash; e.g. `https://api.49-148-35-181.sslip.io`) |
| `API_HOSTNAME` | `api_hostname` | `api.<EIP-with-dashes>.sslip.io` by default, or your custom `api_hostname` |
| `GITHUB_PAGES_ORIGIN` | `github_pages_origin` | `https://davidk4leido5.github.io` |
| `ADMIN_CIDR` | `admin_cidr` | your admin CIDR |

Extra exports (not part of the original contract, safe to ignore):
`RDS_MASTER_USERNAME` (`dbadmin`), `RDS_DB_NAME` (`postgres`),
`MANAGER_PRIVATE_IP`, `MANAGER_SECURITY_GROUP_ID`, `RDS_SECURITY_GROUP_ID`,
`MANAGER_IAM_ROLE_ARN`, `MANAGER_INSTANCE_PROFILE_NAME`, `MANAGER_INSTANCE_ID`,
`AVAILABILITY_ZONES`.

The old CDN URL/distribution outputs have been removed; the API outputs are `API_BASE_URL` and `API_HOSTNAME`.
The file is written on every apply from the same locals as the outputs, so
`terraform output` and `aws-outputs.env` cannot drift. In bash:

~~~bash
set -a
. infra/aws/generated/aws-outputs.env
set +a
eval "$MANAGER_SSH_COMMAND"
~~~

PowerShell does not source `KEY='value'` files; copy the file to the manager
(for example with `scp`) or read individual values with
`terraform output -raw api_base_url`.

---

## 5. Security groups (exact rules)

All rules are managed as `aws_vpc_security_group_ingress_rule` /
`aws_vpc_security_group_egress_rule` resources; every SG allows all egress.

**`<cluster>-manager-sg`**
- ingress all protocols from `10.30.0.0/16` (workload nodes, CAPI bootstrap, internal clients)
- ingress all protocols from itself
- ingress tcp/22 from `admin_cidr`
- ingress tcp/80 from `0.0.0.0/0` (Let's Encrypt HTTP-01 challenge + 301 redirect to HTTPS)
- ingress tcp/443 from `0.0.0.0/0` (public HTTPS API, TLS terminated by HAProxy)
- ingress tcp/6443 from `admin_cidr` (optional direct workload API checks; TLS passthrough)
- egress all

**`<cluster>-workload-sg`** (capi-dev maps all four CAPA roles:
`apiserver-lb`, `lb`, `controlplane`, `node` -> this SG via
`AWSCluster.spec.network.securityGroupOverrides`, so CAPA creates zero SGs)
- ingress all protocols from `10.30.0.0/16` (manager HAProxy -> 6443/30080/22, cluster traffic, RDS clients)
- ingress all protocols from itself (Calico IPIP/VXLAN, etcd 2379/2380, kubelet 10250, kube-proxy, NodePorts)
- ingress tcp/22 from `admin_cidr`
- egress all

**`<cluster>-rds-sg`**
- ingress tcp/5432 from `<cluster>-manager-sg` (init-rds.sh, ad-hoc psql)
- ingress tcp/5432 from `<cluster>-workload-sg` (migration Jobs + app pods)
- egress all

Notes:
- :80 and :443 are intentionally public because the React storefront is a static
  site on GitHub Pages (no same-origin proxy), the ops dashboard at `/ops/` needs
  the same origin as `/api/ops/*` behind basic auth, and Let's Encrypt must reach
  port 80.
  :22 and :6443 remain restricted to `admin_cidr`; nothing else is open.
- If you want a narrower :80/:443 exposure, restrict those two rules to the
  storefront's egress range and Let's Encrypt validation ranges (not done here;
  maintaining those lists is fragile). The workload SG does not open :30080 to
  the internet; the manager proxies to nodes over private IPs.
- If you change the architecture so nodes connect to the literal public EIP
  without the `/etc/hosts` mapping, add the nodes' public IPs (or a controlled
  CIDR) to manager :6443; do not expose it to the world unless you accept that
  tradeoff (the workload API server still requires TLS client certificates).
- Workload nodes get public IPv4 addresses only so they can pull images and
  reach AWS APIs without a NAT gateway; their SG only admits admin/VPC traffic.

---

## 6. Manager bootstrap and self-hosted TLS (cloud-init)

User data is rendered from `templates/user-data.yaml.tftpl` + `files/` and
delivered **gzip+base64** (`user_data_base64 = base64gzip(...)`). The rendered
YAML is ~33.7 KB raw, ~12.7 KB gzip+base64, safely under the 16 KB EC2
user-data limit. To change it, edit the files in this module and re-apply;
cloud-init only runs on first boot (see re-run instructions below).

~~~text
#cloud-config
packages: ca-certificates curl gnupg jq git gettext-base unzip haproxy rsyslog
          postgresql-client iptables conntrack certbot openssl python3
write_files:
  /etc/ecommerce/manager.env                              0644  cluster, EIP, DNS, API hostname,
                                                                 API_BASE_URL, ACME email, versions
  /usr/local/sbin/ecommerce-manager-bootstrap.sh          0755
  /usr/local/sbin/haproxy-sync.sh                         0755
  /etc/haproxy/haproxy.cfg.tmpl                           0644
  /etc/letsencrypt/renewal-hooks/deploy/haproxy-api-cert.sh 0755  certbot deploy hook
  /etc/systemd/system/acme-webroot.service                0644  local ACME webroot helper
  /etc/systemd/system/eip-loopback.service                0644
  /etc/systemd/system/haproxy-sync.service                0644
  /etc/systemd/system/haproxy-sync.timer                  0644
  /etc/rancher/k3s/config.yaml                            0644  (https-listen-port 6444, disable traefik)
  /etc/profile.d/kubeconfig.sh                            0644
runcmd:
  - systemctl daemon-reload
  - /usr/local/sbin/ecommerce-manager-bootstrap.sh
~~~

`bootstrap.sh` (idempotent, logs to `/var/log/ecommerce-bootstrap.log` and
`/var/log/cloud-init-output.log`):
1. Determines the private IP, maps `<MANAGER_PUBLIC_DNS>` to it in `/etc/hosts`,
   adds the EIP as `/32` on `lo`, enables `eip-loopback.service`, and waits up to
   ~60 s for IMDS `public-ipv4` to equal `MANAGER_PUBLIC_IP` (EIP association).
2. Creates `/etc/haproxy/certs` (0700) and the ACME webroot
   `/var/www/certbot/.well-known/acme-challenge`, then enables and starts
   `acme-webroot.service` (python3 `http.server` on 127.0.0.1:8080 serving
   `/var/www/certbot`).
3. Installs a **boot-time TLS bundle** at `/etc/haproxy/certs/api.pem` (0600):
   if a Let's Encrypt certificate already exists under
   `/etc/letsencrypt/live/<API_HOSTNAME>/`, the deploy hook installs it;
   otherwise bootstrap generates a temporary **self-signed** certificate for
   `API_HOSTNAME` (30 days, SAN = API_HOSTNAME) so HAProxy can start and serve
   HTTPS (with a browser warning) before issuance completes.
4. Installs K3s `v1.36.8+k3s1` via get.k3s.io (unless already installed), waits
   for `/readyz` on `127.0.0.1:6444`, and copies the kubeconfig to
   `/home/ubuntu/.kube/config` (ubuntu:ubuntu 0600).
5. Installs Helm `v3.22.2` and AWS CLI v2; enables the SSM agent if present;
   adds `KUBECONFIG` to `/etc/environment`, `/etc/profile.d` and ubuntu's `.bashrc`.
6. Enables HAProxy, renders the initial HAProxy config (zero backends is fine),
   and enables `haproxy-sync.timer`.
7. Requests the Let's Encrypt certificate (see below) and enables
   `certbot.timer` for automatic renewals.
8. Logs a summary: API base URL, API hostname, ACME email, installed bundle
   issuer/subject/expiry, certbot timer state, tool versions.

### Let's Encrypt issuance (certbot webroot)

- Command (bootstrap): `certbot certonly --webroot --webroot-path /var/www/certbot --domain "$API_HOSTNAME" --email "$ACME_EMAIL" --agree-tos --non-interactive --no-eff-email --keep-until-expiring`.
- Prerequisite checks before spending attempts: `API_HOSTNAME` must resolve to
  `MANAGER_PUBLIC_IP` (up to ~30 s wait; `getent ahostsv4`), and a local probe
  through HAProxy `:80` must return `404` for a missing
  `/.well-known/acme-challenge/` token (proving HAProxy and the ACME helper are
  serving). If either fails, bootstrap logs a clear WARN and keeps the
  self-signed bundle instead of burning Let's Encrypt validation attempts.
- Retries: up to 3 certbot attempts, 20 s apart. Usually issuance takes 10-60 s
  once port 80 is reachable.
- On success, bootstrap runs the deploy hook explicitly
  (`RENEWED_LINEAGE=... /etc/letsencrypt/renewal-hooks/deploy/haproxy-api-cert.sh`),
  because `certbot certonly` does not execute global `renewal-hooks` directories;
  those directory hooks are what `certbot renew` runs. The hook:
  concatenates `/etc/letsencrypt/live/<API_HOSTNAME>/{fullchain,privkey}.pem` into
  `/etc/haproxy/certs/api.pem` (0600, atomic rename), runs
  `haproxy -c -f /etc/haproxy/haproxy.cfg`, rolls back to the previous bundle if
  validation fails, and reloads HAProxy (`systemctl reload haproxy` via USR2;
  falls back to restart/start).
- Renewal: Ubuntu's `certbot` package ships `certbot.timer` (runs twice daily
  with a random delay and a persistent schedule); bootstrap runs
  `systemctl enable --now certbot.timer` (detected with `systemctl cat`, not
  `list-unit-files | grep -q`, which falsely fails under `pipefail`). The deploy
  hook in the global `renewal-hooks/deploy` directory runs after every renewal,
  so HAProxy picks up the new certificate and reloads automatically.
- If the deploy hook fails after issuance (or the log's `TLS bundle:` line still
  shows `issuer=CN = <API_HOSTNAME>`), HAProxy keeps serving the temporary
  self-signed certificate. Run the hook manually and reload:
  `sudo RENEWED_LINEAGE=/etc/letsencrypt/live/$API_HOSTNAME /etc/letsencrypt/renewal-hooks/deploy/haproxy-api-cert.sh`.
- If issuance fails (custom DNS not pointing at the EIP, port 80 blocked from
  the internet, sslip.io outage, Let's Encrypt rate limit, no outbound access),
  bootstrap does **not** fail cloud-init: HAProxy keeps serving the temporary
  self-signed certificate, and the log explains what to check. Fix DNS/port 80
  and re-run `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh`, or run
  certbot manually:
  ~~~bash
  set -a; . /etc/ecommerce/manager.env; set +a
  sudo certbot certonly --webroot --webroot-path "$ACME_WEBROOT" --domain "$API_HOSTNAME" --email "$ACME_EMAIL" --agree-tos --non-interactive --no-eff-email
  sudo /etc/letsencrypt/renewal-hooks/deploy/haproxy-api-cert.sh
  ~~~
- Logs: `/var/log/ecommerce-bootstrap.log` (bootstrap summary, retries, WARNs),
  `/var/log/letsencrypt/letsencrypt.log` (certbot), `journalctl -u certbot.timer`,
  `journalctl -u acme-webroot.service`, `journalctl -u haproxy`.
- Idempotent re-run: `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh` skips
  already-installed K3s/Helm/AWS CLI; if a Let's Encrypt certificate exists it
  reinstalls the bundle through the deploy hook and does not re-issue; if only
  the self-signed bundle exists it retries DNS/ACME/issuance. Safe to run after
  fixing DNS, port 80 or changing `api_hostname`.
- Rate limits: Let's Encrypt allows 5 failed validations per account/hostname per
  hour and 50 certificates per registered domain per week; avoid repeatedly
  re-running with broken DNS/port 80 (the pre-checks and 3-attempt cap limit
  wasted attempts).

### Installed tooling and paths

`/usr/local/bin/{k3s,kubectl,crictl,ctr,helm,aws}`, `/usr/sbin/haproxy`,
`/usr/bin/certbot`, `/usr/bin/psql`, `/usr/bin/envsubst`, `/usr/bin/jq`,
`/usr/bin/git`, `/usr/bin/unzip`, `/usr/bin/curl`, `/usr/bin/python3`
(ACME helper), `/usr/bin/openssl`. clusterctl and clusterawsadm are **not**
installed here; capi-dev's scripts install them (both have arm64 releases).
Ubuntu 24.04 ships psql 16; it connects fine to RDS PostgreSQL 17.

Key files: `/etc/haproxy/haproxy.cfg` (rendered by haproxy-sync),
`/etc/haproxy/haproxy.cfg.tmpl` (source), `/etc/haproxy/certs/api.pem`
(TLS bundle), `/etc/letsencrypt/live/<API_HOSTNAME>/` (certbot lineage),
`/etc/ecommerce/manager.env` (bootstrap/sync/hook configuration).

---

## 7. HAProxy behaviour and sync contract (for capi-dev)

Files: `/etc/haproxy/haproxy.cfg.tmpl`, `/etc/haproxy/haproxy.cfg` (managed
header `# managed-by: haproxy-sync`), `/usr/local/sbin/haproxy-sync.sh`,
systemd `haproxy-sync.service` (oneshot) + `haproxy-sync.timer`
(`OnBootSec=30s`, `OnUnitActiveSec=10s`). HAProxy master socket:
`/run/haproxy-master.sock`; admin stats socket: `/run/haproxy/admin.sock`.

Discovery (as root, `KUBECONFIG=/etc/rancher/k3s/k3s.yaml`):
~~~text
kubectl get machines.cluster.x-k8s.io -n capi -l cluster.x-k8s.io/cluster-name=ecommerce-workload -o json
~~~
- namespace `capi`, label `cluster.x-k8s.io/cluster-name=<CLUSTER_NAME>`;
- role: machines with label `cluster.x-k8s.io/control-plane` (KCP) are control
  planes; every other machine (MachineDeployments, label
  `cluster.x-k8s.io/deployment-name`) is a worker;
- IP: first `status.addresses[]` entry with `type: InternalIP`;
- ignored: machines with `metadata.deletionTimestamp`, phase `Failed`, no
  InternalIP, or an invalid IP (logged);
- no custom annotations or labels are required beyond standard CAPI ones.

Rendered backends:
- `:6443` (TCP passthrough) -> every control-plane `InternalIP:6443`; health
  check = TLS handshake (`check check-ssl verify none`); no client cert is
  presented. There is no HTTP `/readyz` check because TLS is not terminated by
  HAProxy.
- `:443` (HTTPS, TLS terminated with `/etc/haproxy/certs/api.pem`, TLS >= 1.2,
  HTTP/2 + HTTP/1.1 ALPN) -> HTTP backend = **all** workload machines
  (control-plane + workers) `InternalIP:30080`; health check = TCP connect
  (NGF's NodePort refuses when no ready data-plane pod exists; no HTTP check
  path is assumed). `X-Forwarded-Proto: https` and `X-Forwarded-For` are set.
- `:80` (HTTP) -> `/.well-known/acme-challenge/*` goes to the local
  `acme-webroot` helper (127.0.0.1:8080, webroot `/var/www/certbot`);
  **everything else** gets a `301` to `https://<host><request-uri>`. `:80`
  does not proxy to NGF.

Behaviour:
- zero backends is valid: backend has no `server` lines, HAProxy returns 503 on
  `:443` (over valid TLS: self-signed until Let's Encrypt issues, then the
  Let's Encrypt certificate) and closes `:6443`; this is the normal state during
  bootstrap. As soon as a control-plane Machine gets an InternalIP and its
  kube-apiserver answers TLS, `:6443` starts forwarding; `:443` returns 503
  until NGF's NodePort is ready on at least one node.
- new/removed machines are picked up within ~10 s; config is only reloaded when
  it actually changes; unchanged config is a no-op (starts HAProxy if it is down).
- rendered config is validated with `haproxy -c` before an atomic `mv` into
  place; an invalid render never replaces the live config.
  `/etc/haproxy/certs/api.pem` must exist (bootstrap installs the self-signed
  bundle before the first sync).
- if `kubectl` fails (K3s restarting, API blip) the last good managed config is
  kept; on a brand-new host with no managed config a zero-backend config is
  written so HAProxy still starts.
- `flock` on `/run/haproxy-sync.lock` prevents overlapping runs.
- manual trigger: `sudo systemctl start haproxy-sync.service`; inspect:
  `systemctl status haproxy-sync.timer`, `journalctl -u haproxy-sync.service -n 50`,
  `sudo cat /etc/haproxy/haproxy.cfg`, `curl -sk https://127.0.0.1/healthz` or
  `curl -s https://$API_HOSTNAME/healthz` (EIP on loopback makes this local).

### capi-dev integration checklist

- Leave `Cluster.spec.controlPlaneEndpoint` and `AWSCluster.spec.controlPlaneEndpoint`
  unset: CAPA creates the internal classic ELB (`loadBalancerType: classic`,
  `scheme: internal`) and writes the ELB DNS to `AWSCluster.spec.controlPlaneEndpoint`;
  the CAPI Cluster controller copies it to `Cluster.spec.controlPlaneEndpoint`.
  `loadBalancerType: disabled` is NOT viable for a kubeadm control plane in CAPA
  v2.13.1 (machines fail with `APIServer ELB not available`, and LB attachment
  rejects the disabled type).
- Workload API server cert SANs must include `MANAGER_PUBLIC_DNS` and
  `MANAGER_PUBLIC_IP` (kubeadm adds the ELB DNS automatically); these keep the
  admin HAProxy `:6443` path usable.
- KubeadmConfigTemplates (control plane and workers): ensure
  `<MANAGER_PRIVATE_IP> <MANAGER_PUBLIC_DNS>` is in `/etc/hosts` before kubeadm
  runs (idempotent append), so kubeadm/kubelet use the VPC private path.
- `AWSCluster.spec.network.securityGroupOverrides` for `apiserver-lb`, `lb`,
  `controlplane`, `node` -> `WORKLOAD_SECURITY_GROUP_ID`.
- `AWSCluster.spec.network.vpc.id = VPC_ID`; subnets = `PUBLIC_SUBNET_IDS`
  (two public subnets, `map_public_ip_on_launch = true`); `sshKeyName = SSH_KEY_NAME`.
- API/Pages: `API_BASE_URL = https://<API_HOSTNAME>` (no trailing slash) for the
  GitHub Pages `API_BASE_URL` repository variable and the gateway CORS allowlist
  `GITHUB_PAGES_ORIGIN`.
- RDS: `psql -h $RDS_ENDPOINT -p $RDS_PORT -U $RDS_MASTER_USERNAME -d $RDS_DB_NAME`
  (default DB `postgres`); fetch `username`/`password` from the JSON secret at
  `RDS_MASTER_SECRET_ARN` with `aws secretsmanager get-secret-value` (the
  manager role can read it); app connections use `sslmode=no-verify` (TLS without CA verification).
- Preflight/TLS checks from the manager: expect `API_HOSTNAME` to resolve to
  `MANAGER_PUBLIC_IP`, ports 80/443/6443 listening, and
  `curl --resolve "$API_HOSTNAME:443:127.0.0.1" "https://$API_HOSTNAME/"` (no
  `-k`) to verify a trusted Let's Encrypt certificate. A 502/503 over a valid
  certificate is expected before NGF/cluster; a TLS verification error (exit 60)
  means the self-signed fallback is still active (wait / re-run bootstrap).
  `http://.../healthz` now returns a 301 to HTTPS, not 200.
- Do not create CAPI CRDs/namespace or install clusterctl/clusterawsadm in
  Terraform; capi-dev scripts do `clusterawsadm bootstrap iam` +
  `clusterctl init` on the manager.

---

## 8. Cost estimate (ap-southeast-1, on-demand, USD, approx.)

Based on AWS Price List data for ap-southeast-1 (December 2026) and the default
sizing (1x t4g.small arm64 manager + 1x t3.small x86_64 control plane + 3x t3.micro
x86_64 service micro VPS + 1x t3.small x86_64 platform node). All three EC2 instance
types are Free Tier eligible; t4g.medium is optional on a Paid plan for the manager. The
workload nodes use x86_64 t3.micro/t3.small because CAPA's Ubuntu 24.04 AMIs (owner
819546954734) are published for x86_64 only; the manager uses a Canonical arm64 AMI. Prices are approximate and exclude taxes/credits;
verify in the AWS Pricing Calculator before applying.

| Item | Basis | Monthly (approx.) |
|---|---|---|
| Manager EC2 t4g.small (arm64) | $0.0212/hr x 730 | $15.48 |
| Workload control plane t3.small (x86_64) | $0.0228/hr x 730 | $16.64 |
| Workload service micro VPS 3x t3.micro (x86_64) | $0.0114/hr x 730 x 3 | $24.97 |
| Workload platform node 1x t3.small (x86_64) | $0.0228/hr x 730 | $16.64 |
| EBS gp3 (manager 30 GB + 5 nodes x 20 GB = 130 GB) | ~$0.096/GB-mo | $12.48 |
| RDS db.t4g.micro PostgreSQL Single-AZ | $0.025/hr x 730 | $18.25 |
| RDS gp3 storage 20 GB | ~$0.138/GB-mo | $2.76 |
| Internal classic ELB for the workload API server (CAPA-managed) | ~$0.025-0.027/hr x 730 | ~$18-20 |
| Public IPv4: manager EIP + 5 node public IPs | $0.005/hr x 730 x 6 | $21.90 |
| Secrets Manager (RDS-managed master secret) | 1 secret | $0.40 |
| Let's Encrypt certificate, certbot, sslip.io DNS | free | $0.00 |
| CloudWatch/budget/data transfer | minimal for a demo | ~$0.00-2.00 |
| **Total full stack** | | **~USD 150-155 / month** |

That total assumes the baseline 4 workers: 3 service micro VPS (`t3.micro`) + 1 platform node (`t3.small`). Up to two app pods run per service micro VPS (2 x 750m CPU requests = 1500m of the 1750m usable after Calico's 250m request), so HPA 1->2 packs both pods on the first VPS with no new node; HPA max is 4 for each service. Cluster Autoscaler (installed by default on the manager; see `infra/aws/addons/README.md`) grows a service pool from 1 to 2 nodes only when a 3rd replica stays Pending on CPU requests: `gateway-md`, `inventory-md`, `payments-md` 1-2; `platform-md` 1-1. Each extra micro VPS adds roughly USD 14/month on demand while it exists (EC2 ~$8.32, 20 GB gp3 EBS ~$1.92, public IPv4 ~$3.65). At full scale-out (3 -> 6 service micro VPS + platform = 7 workers, +3 micro VPS) the cluster costs roughly USD 190-195/month. Scale-in returns to the baseline after load stops.

Budget: default `budget_limit_usd = "100"` with alerts at 80% actual and 100%
forecasted. The full stack is roughly 150-155/month on-demand (about 190-195 fully
scaled out), so treat the alert as an early warning and set a limit that matches your
tolerance. On a new AWS account using the Free plan, only Free Tier eligible instance
types can launch; t4g.small, t3.small and t3.micro are eligible while t4g.medium and
t3.medium are not, which is why the defaults use t4g.small for the manager, t3.small
for the control plane and platform node, and t3.micro (x86_64, matching CAPA's AMIs)
for the service micro VPS pools. Workload nodes run without swap because kubelet
defaults to `failSwapOn=true` (a swapfile stops kubelet from starting). CAPA also creates
one internal classic ELB for the workload API server (outside Terraform state; included
in the cost table above). A limit of `0` skips
budget creation (useful while keeping `budget_alert_email` as the ACME email
fallback). Destroy the stack when idle (`terraform destroy` + CAPI cluster
deletion) or stop the manager to save its compute; RDS and EIP/public IPv4
charges continue while the manager is stopped. CAPI-created workload nodes and
EBS volumes are outside this module's cost line and are managed by capi-dev's
manifests.

---

## 9. Usage

### Prerequisites

- Terraform >= 1.9 (portable binary used here: `.tools/terraform/terraform.exe`, gitignored; SHA256 verified against releases.hashicorp.com).
- AWS credentials for the target account configured outside the repo, e.g. `aws configure` / SSO / environment variables. Never put access keys in tfvars.
- An existing EC2 key pair (default `ec2-access-key-pair`; the user's local tfvars uses `ecommerce-aws` with `create_key_pair = true` and `ssh_public_key_path`), or set `create_key_pair = true` and `ssh_public_key_path`.
- Your public IP in CIDR form for `admin_cidr`.
- A Let's Encrypt contact email: set `acme_email` or `budget_alert_email` (acme_email falls back to budget_alert_email). Both empty fails the plan.
- Optional custom domain: set `api_hostname` and create an A record to the manager EIP. The record must exist before bootstrap's certbot step for issuance on first boot; if you create it later, re-run bootstrap. The default sslip.io hostname needs no DNS setup.
- Outbound internet from the manager (Let's Encrypt, K3s, Helm, AWS CLI, GHCR) and inbound tcp/80 + tcp/443 from the internet (SG allows both).

### Commands (run from `infra/aws/terraform` on Windows PowerShell)

~~~powershell
$tf = "../../../.tools/terraform/terraform.exe"   # or terraform on PATH
Copy-Item terraform.tfvars.example terraform.tfvars    # then edit admin_cidr etc.
& $tf init -backend=false
& $tf fmt -check -recursive
& $tf validate
& $tf test                                             # mocked, no AWS calls; optional
& $tf plan -out tfplan
& $tf apply tfplan
~~~

Notes:
- `terraform init` downloads AWS provider 6.75.0 + local 2.9.1. The lock file
  `.terraform.lock.hcl` is committed for reproducibility.
- `terraform plan` reads AWS (`aws_ami` AMI lookup, etc.) and does not create
  anything; `apply` creates everything. No AWS commands were run while building
  this module.
- The plan fails early with a clear message if both `acme_email` and
  `budget_alert_email` are empty, or if `api_hostname` is malformed.
- The user's current `terraform.tfvars` shape (`budget_alert_email` set,
  `budget_limit_usd = "0"`, no `api_hostname`, no `acme_email`) works: the API
  hostname defaults to `api.<EIP-with-dashes>.sslip.io`, ACME email falls back to
  `budget_alert_email`, and no AWS Budget is created because the limit is 0.
- First boot on the manager takes roughly 4-8 minutes (apt, K3s, Helm, AWS CLI,
  certbot issuance). There is no CDN deployment wait. Cloud-init finishes only
  after the certbot step, so a trusted certificate is normally in place by the
  time you can SSH in; if ACME failed, bootstrap exits 0 with a WARN and a
  self-signed bundle.
- If apply fails midway, fix and re-run; resources are idempotent. If a custom
  `api_hostname` DNS record did not exist yet, create it and re-run
  `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh` on the manager.

### Post-apply checks (user runs these)

~~~powershell
& $tf output
Get-Content ../generated/aws-outputs.env
$api = & $tf output -raw api_base_url
curl.exe -sS -o NUL -w "%{http_code}" "$api/healthz"   # 503 until NGF/gateway deployed; TLS must verify
~~~

On the manager:
~~~bash
set -a; . ~/aws-outputs.env; set +a       # after copying aws-outputs.env to the manager
kubectl get nodes -o wide                 # manager K3s node Ready, kubectl works as ubuntu
kubectl get pods -A | head
systemctl status haproxy-sync.timer certbot.timer acme-webroot.service --no-pager
systemctl status k3s haproxy --no-pager
helm version --short; aws --version; psql --version; haproxy -v | head -1; certbot --version
aws sts get-caller-identity               # verifies the instance role via IMDS
aws secretsmanager get-secret-value --secret-id "$RDS_MASTER_SECRET_ARN" --query SecretString --output text | jq 'keys'
sudo cat /etc/haproxy/haproxy.cfg
openssl x509 -in /etc/haproxy/certs/api.pem -noout -issuer -subject -enddate
curl -sS -o /dev/null -w '%{http_code}' "https://$API_HOSTNAME/healthz"       # from the manager (EIP on loopback)
curl -sI "http://$API_HOSTNAME/healthz" | head -3                             # 301 -> https://...
~~~

Expected certificate state: after successful issuance `issuer` is a Let's
Encrypt authority (for example `R10`, `R11`, `E5` or `E6`) and
`curl https://$API_HOSTNAME/...` verifies without `-k`. If `issuer` and
`subject` are both `CN=api...` it is still the temporary self-signed
certificate: see Troubleshooting.

After capi-dev creates the workload cluster:
~~~bash
kubectl --kubeconfig "$WORKLOAD_KUBECONFIG" get machines -n capi
sudo systemctl start haproxy-sync.service && sudo journalctl -u haproxy-sync.service -n 20 --no-pager
sudo cat /etc/haproxy/haproxy.cfg | grep -E 'server (cp|web)-'
curl -sS -o /dev/null -w '%{http_code}' "https://$API_HOSTNAME/healthz"   # 200 once NGF + gateway are up
~~~

### Teardown

1. Delete the CAPI workload cluster (capi-dev manifests) first so nodes and
   their EBS volumes/public IPs are removed; confirm no instances remain in the VPC.
2. `terraform destroy` in `infra/aws/terraform` (RDS has `skip_final_snapshot = true`
   and `deletion_protection = false`; the RDS-managed Secrets Manager secret is
   scheduled for deletion with a recovery window).
3. Check the AWS console for leftovers: EIP, any CAPI-created security
   groups/instances, and the RDS-managed secret. The Let's Encrypt lineage,
   certbot state and HAProxy certs live on the manager root volume and disappear
   with the instance; no AWS-side ACME or certificate resources exist. If the
   default sslip.io hostname was used, its DNS mapping disappears with the EIP.

---

## 10. State, secrets and caveats

- **Local state**: `terraform.tfstate` lives in this directory (gitignored). It
  contains resource metadata: EIP, instance ID, private IP, RDS endpoint and
  master secret ARN, key pair name, `admin_cidr`, `ssh_private_key_path`, API
  hostname/URL, ACME email, and the generated env content. The RDS master
  **password is not in state**: `manage_master_user_password = true` makes RDS
  generate and store it in Secrets Manager; state only holds the secret ARN.
  Treat state as sensitive and do not commit it. For team use, switch to an
  encrypted S3 backend with locking (not configured here).
- **Generated env file**: `infra/aws/generated/aws-outputs.env` (mode 0600,
  gitignored) contains endpoints, ARNs and your SSH command, not passwords.
  capi-dev's scripts write RDS application credentials under
  `infra/aws/generated/` too; keep that directory out of git.
- **Key pair**: by default the module reuses an existing console key pair
  (`ssh_key_name`, default `ec2-access-key-pair`) and never reads a `.pem`.
  `ssh_private_key_path` is only used to format `MANAGER_SSH_COMMAND`. With
  `create_key_pair = true` the public key at `ssh_public_key_path` is imported;
  the private key stays on your machine. The repo-root `ec2-access-key-pair.pem`
  is ignored by `.gitignore`; do not commit or paste it. The user's local tfvars
  uses key pair `ecommerce-aws` with `create_key_pair = true`.
- **Manager IAM**: AdministratorAccess + AmazonSSMManagedInstanceCore is a
  deliberate demo choice so CAPA controllers (ambient IMDS credentials),
  `clusterawsadm bootstrap iam`, awscli and init-rds.sh work without custom
  policies. For anything real, replace it with a scoped policy (CAPA controllers
  policy, CloudFormation/IAM bootstrap permissions, Secrets Manager read on the
  RDS secret, EC2/SSM read). No IAM users or access keys are created.
- **IMDS**: IMDSv2 only (`http_tokens = required`), hop limit 2 so pods on the
  manager can reach the instance profile. Hop limit 2 also lets any host-network
  pod on the manager obtain the role credentials.
- **RDS**: private, no public access, encrypted with the AWS-managed key by
  default, 1-day backups, `skip_final_snapshot = true`, deletion protection off,
  `auto_minor_version_upgrade = false` (pinned `17.12`), `apply_immediately = true`.
  `sslmode=no-verify` works out of the box; SSL is not forced server-side (no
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
- **Self-hosted TLS / Let's Encrypt**:
  - Default hostname `api.<EIP-with-dashes>.sslip.io` depends on sslip.io
    wildcard DNS and on the EIP not changing. **If the EIP changes** (destroy and
    recreate the manager), the default hostname changes too: re-apply (outputs
    `API_BASE_URL`/`API_HOSTNAME` update), update the GitHub Pages
    `API_BASE_URL` variable and redeploy Pages, then re-run bootstrap on the new
    manager (its user_data already carries the new hostname). A custom
    `api_hostname` with a stable A record avoids this; just update the A record
    to the new EIP and re-run bootstrap.
  - Custom domain: A record -> `MANAGER_PUBLIC_IP`, no proxying/CDN in front
    (HTTP-01 must reach the manager directly on port 80). A CNAME to the EIP
    public DNS also works. DNS propagation must complete before certbot can
    validate.
  - The temporary self-signed bundle exists only so HAProxy can boot before
    issuance. It is replaced by the deploy hook on successful issuance/renewal.
    A failed issuance leaves the self-signed bundle in place; browsers will show
    a certificate warning and Pages API calls will fail until fixed.
  - Changing `api_hostname` or `acme_email` in tfvars updates
    `/etc/ecommerce/manager.env` via user_data, but cloud-init does not re-run
    on an existing instance: after `terraform apply`, run
    `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh` (idempotent) to request
    the certificate for the new hostname. Old lineages under
    `/etc/letsencrypt/live/` can be removed with
    `sudo certbot delete --cert-name <old-hostname>` if desired.
  - Renewals are handled by `certbot.timer` (twice daily) and the deploy hook.
    There is no monitoring/alerting on certificate expiry; check
    `openssl x509 -in /etc/haproxy/certs/api.pem -noout -enddate` or
    `sudo certbot certificates` if the manager was stopped for a long time.
  - HAProxy enforces TLS >= 1.2 and HTTP/2 via ALPN. No HSTS header is added at
    HAProxy; the gateway/NGF can add security headers if needed. No CDN, WAF or
    caching in front of the API: every request reaches the manager and NGF.
  - Let's Encrypt rate limits (5 failed validations per hostname per hour, 50
    certs per registered domain per week) apply; the bootstrap pre-checks DNS
    and the local ACME path before attempting issuance and caps attempts at 3.
- **Manager instance lifecycle**: the AMI is resolved via `aws_ami` and
  `ignore_changes = [ami]` prevents silent replacement when Canonical publishes
  a new image. To pick up a new AMI: `terraform apply -replace=aws_instance.manager`
  (this wipes the manager's K3s/CAPI state, certbot lineage and certificates on
  its root volume; a fresh boot re-issues the certificate). User-data changes are
  applied in place (stop/start) because `user_data_replace_on_change = false`;
  cloud-init does not re-run on its own. Re-run
  `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh` (idempotent) after
  updating files/variables, or `sudo cloud-init clean --logs && sudo reboot` for a
  full cloud-init rerun.
- **SSM**: Ubuntu 24.04 AWS AMIs normally include the SSM agent snap; bootstrap
  enables it best-effort. SSH with the key pair is the primary access path. If
  SSM is needed and the agent is absent, install `amazon-ssm-agent` from snap and
  start it manually.
- **GHCR images**: unrelated to Terraform, but note that the GitHub Container
  Registry packages must be public (or nodes configured with image pull secrets)
  for CAPI nodes to pull `ghcr.io/davidk4leido5/ecommerce-*` images.
- **HAProxy / NodePort**: NodePort 30080 is only reachable from the VPC and
  through HAProxy on the manager. The workload SG does not open 30080 to the
  internet; public traffic terminates TLS on the manager and is proxied to
  nodes over private IPs.
- **Budget**: account-wide COST budget (no tag filter because cost allocation
  tags must be activated separately). Created only when `enable_budget = true`,
  `budget_alert_email` is non-empty and `budget_limit_usd` > 0. A `0` limit
  skips creation; the email can still serve as the ACME fallback.
- **No NAT**: manager and workload nodes sit in public subnets with public IPv4
  addresses and an IGW default route; RDS sits in private subnets with no route
  to the IGW. This keeps the demo simple and cheap (no NAT gateway) at the cost
  of public IPv4 charges on the nodes.

---

## 11. Validation performed (no AWS calls, no plan/apply)

Environment: Windows, portable Terraform 1.17.3 in `.tools/terraform`
(SHA256 verified against releases.hashicorp.com), AWS provider 6.75.0, local
provider 2.9.1, Docker 29.9.3 (Ubuntu 24.04 container, HAProxy 2.8.30, certbot
2.9.0). The user's local `terraform.tfvars` was present during validation.

| Check | Result |
|---|---|
| `terraform init -backend=false` | providers installed; `.terraform.lock.hcl` unchanged (aws 6.75.0, local 2.9.1) |
| `terraform fmt -check -recursive` | exit 0 |
| `terraform validate` | `Success! The configuration is valid.` |
| `terraform test` (mocked AWS + local providers, no network/AWS; loaded with the user's tfvars present) | 5 passed, 0 failed: (1) defaults contract, sslip.io API hostname/base URL, env exports, no old CDN variable names, ACME email fallback to budget email; (2) custom `api_hostname` + explicit `acme_email`, budget email empty; (3) user-tfvars-like (`budget_alert_email` set, `budget_limit_usd = "0"`, no `api_hostname`/`acme_email`) plans/applies cleanly, budget skipped; (4) both emails empty rejected by plan precondition; (5) malformed `api_hostname` rejected by variable validation |
| Cloud-init render | raw 33,717 bytes, gzip+base64 12,716 bytes (under the 16 KB EC2 limit); PyYAML parse OK; 11 `write_files`; gzip+base64 round-trips to the YAML; embedded scripts pass `bash -n` |
| `bash -n` | `bootstrap.sh`, `haproxy-sync.sh`, `haproxy-cert-deploy.sh`, extracted copies from user-data all OK |
| Container suite (Ubuntu 24.04, HAProxy 2.8.30, certbot 2.9.0; 31 assertions, all passed) | certbot 2.9.0 accepts our `certonly` flags (parser test against a bogus ACME server) and ships `certbot.timer`; HAProxy boots on :80/:443/:6443 with zero backends; :80 serves an ACME token from the webroot helper (200), returns 404 for missing tokens and path-traversal attempts, and 301-redirects all other requests to `https://<host><path>?query`; :443 serves valid TLS (self-signed fails system trust, as expected before issuance; a CA/leaf "Let's Encrypt-like" bundle verifies via system trust after the deploy hook, with HTTP/2 ALPN, TLS 1.1 rejected, TLS 1.2 accepted, leaf CN = API_HOSTNAME); zero backends over :443 return 503; a live backend on :30080 is proxied (200) and the redirect still works; sync discovery (1 CP + 4 web servers from 9 machines incl. dedupe, deleting, Failed, no-IP, invalid-IP, Provisioned) and :6443 passthrough config; unchanged config is a no-op; kubectl failure keeps the last good config; zero machines -> zero-backend config + reload; fresh package config + kubectl failure -> managed zero-backend config; deploy hook replaces the bundle + triggers haproxy reload (USR2); invalid bundle is rejected and the previous bundle restored with no reload; deploy hook falls back to `API_HOSTNAME` lineage when `RENEWED_LINEAGE` is unset |
| Provider schema checks | `aws_eip.public_dns`, `user_data_base64`/`user_data_replace_on_change`, `manage_master_user_password`, SG prefix/self-reference rules confirmed against provider 6.75.0 schema |
| External facts checked | Helm v3.22.2 linux-arm64 tarball and AWS CLI aarch64 zip URLs return HTTP 200; K3s `v1.36.8+k3s1` release asset exists; RDS PostgreSQL 17.12 is a current RDS minor (Dec 2026 release notes); Canonical locator lists Ubuntu 24.04 LTS arm64 hvm-ssd-gp3 AMI for ap-southeast-1 (serial 20261211); certbot 2.9.0 / HAProxy 2.8.30 are the Ubuntu 24.04 package versions |

Not run (user performs): `terraform plan`/`apply` against AWS, live SSH/bootstrap,
real Let's Encrypt issuance and renewal against the public ACME service, RDS
connectivity, CAPI cluster creation. Live behaviour to watch on first apply:
`aws_ami` lookup (confirm it resolves the expected 24.04 arm64 image in your
region), EIP association timing before certbot, sslip.io/custom-host DNS
resolution, port 80 reachability from Let's Encrypt, K3s install on arm64, and
HAProxy reload with systemd on real Ubuntu.

---

## 12. Troubleshooting

- **Cloud-init / bootstrap**: `sudo cloud-init status --long`,
  `sudo tail -200 /var/log/cloud-init-output.log`, `sudo cat /var/log/ecommerce-bootstrap.log`.
  A WARN about certbot or self-signed cert there means TLS is not yet trusted.
- **TLS / Let's Encrypt**:
  - Check what HAProxy is serving: `openssl x509 -in /etc/haproxy/certs/api.pem -noout -issuer -subject -enddate`
    (Let's Encrypt issuer + CN/SAN = API_HOSTNAME is good; self-signed CN=API_HOSTNAME means issuance has not succeeded).
  - Check certbot: `sudo certbot certificates`, `sudo tail -100 /var/log/letsencrypt/letsencrypt.log`,
    `systemctl status certbot.timer --no-pager`, `systemctl status acme-webroot.service --no-pager`.
  - DNS: `getent ahostsv4 "$API_HOSTNAME"` (and from your laptop) must return
    `MANAGER_PUBLIC_IP`. For custom domains, fix the A record (DNS-only, no
    proxy) and wait for propagation.
  - Port 80: `curl -sI http://$API_HOSTNAME/.well-known/acme-challenge/x`
    from your laptop should reach the manager (404 or 200, not timeout/refused);
    check the manager SG allows 80 from `0.0.0.0/0`, and HAProxy is listening
    (`sudo ss -ltnp | grep -E ':(80|443|6443|8080) '`).
  - Local ACME path on the manager:
    `curl -s -o /dev/null -w '%{http_code}' -H "Host: $API_HOSTNAME" http://127.0.0.1/.well-known/acme-challenge/__probe__`
    should return 404 (HAProxy + acme-webroot healthy). 503 means the helper is
    down (`sudo systemctl restart acme-webroot.service`).
  - After fixing, re-run `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh`
    (it retries issuance and reloads HAProxy through the deploy hook), or use the
    manual certbot command in section 6. Remember Let's Encrypt failed-validation
    rate limits: do not hammer it before DNS/port 80 are correct.
  - Direct check with SNI/host: `curl -sS -o /dev/null -w '%{http_code}' --resolve "$API_HOSTNAME:443:127.0.0.1" "https://$API_HOSTNAME/healthz"`
    (from the manager; omit `--resolve` from a laptop). The curl exit code is 60
    for an untrusted certificate (self-signed still active); exit 0 with 503 means
    TLS is valid and NGF is not ready yet.
  - A custom domain fronted by a proxy/CDN will break HTTP-01 unless the proxy
    passes `/.well-known/acme-challenge/` through to the manager over HTTP/80.
- **HAProxy**: `sudo haproxy -c -f /etc/haproxy/haproxy.cfg`,
  `sudo journalctl -u haproxy -n 100`, `sudo journalctl -u haproxy-sync.service -n 100`,
  `sudo systemctl list-timers haproxy-sync.timer`. If :443 returns 503, check
  whether Machines have InternalIPs and whether NGF NodePort 30080 is listening
  on a node: `curl -i http://<node-private-ip>:30080/healthz` from the manager.
  If HAProxy will not start after a manual edit, `sudo /usr/local/sbin/haproxy-sync.sh`
  re-renders the managed config; a missing/corrupt `/etc/haproxy/certs/api.pem`
  makes `haproxy -c` fail (re-run bootstrap or the deploy hook).
- **K3s**: `sudo systemctl status k3s`, `sudo journalctl -u k3s -n 100`,
  `sudo k3s kubectl get nodes`. Confirm `/etc/rancher/k3s/config.yaml` has
  `https-listen-port: 6444` and `disable: [traefik]`; port 6443 must be held by
  HAProxy only (`sudo ss -ltnp | grep -E ':(80|443|6443|6444) '`).
- **CAPI cluster cannot reach the API endpoint**: confirm
  `MANAGER_PUBLIC_DNS` resolves to `MANAGER_PRIVATE_IP` on the nodes
  (`getent hosts <MANAGER_PUBLIC_DNS>`), the manager has the EIP on loopback
  (`ip -4 addr show dev lo`), HAProxy :6443 has a control-plane backend
  (`grep 'server cp-' /etc/haproxy/haproxy.cfg`), and the control-plane machine
  has the endpoint DNS in its API server cert SANs.
- **RDS connection refused/timeout**: run init-rds.sh on the manager; check RDS
  SG allows 5432 from the manager/workload SGs, DB subnets are the private ones,
  and the secret username is `dbadmin` (or `RDS_MASTER_USERNAME`).
- **Storefront CORS/API errors**: confirm the GitHub Pages `API_BASE_URL`
  variable equals `terraform output -raw api_base_url` (`https://<API_HOSTNAME>`,
  no trailing slash), the gateway's `CORS_ORIGINS` contains
  `GITHUB_PAGES_ORIGIN`, and Pages was redeployed after setting the variable.

---

## 13. File map

~~~text
infra/aws/terraform/
  versions.tf variables.tf locals.tf vpc.tf security-groups.tf iam.tf
  rds.tf manager.tf budget.tf outputs.tf
  terraform.tfvars.example README.md .gitignore .terraform.lock.hcl
  files/
    bootstrap.sh haproxy-sync.sh haproxy.cfg.tmpl
    haproxy-cert-deploy.sh acme-webroot.service
    haproxy-sync.service haproxy-sync.timer eip-loopback.service
    k3s-config.yaml.tftpl kubeconfig.sh
  templates/
    user-data.yaml.tftpl manager.env.tftpl
  tests/
    contract.tftest.hcl
infra/aws/generated/            (gitignored; created by terraform apply)
  aws-outputs.env
~~~
