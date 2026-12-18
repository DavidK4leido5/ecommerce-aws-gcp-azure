# AWS Deployment Guide

This guide takes the ecommerce showcase from the local Docker Desktop stack to a self-hosted AWS deployment. It was exercised in a live AWS account on 2026-12-17 and 2026-12-18 (see the root README validation note for verified paths and remaining gaps).

- **Storefront (frontend):** React 19 + Vite SPA (`apps/ecommerce-web`) built and deployed to GitHub Pages by GitHub Actions.
- **Ops dashboard and observability (AWS):** the same React SPA serves a live `/ops` operations console from the gateway, behind HAProxy basic auth. A lightweight Prometheus on the platform node scrapes app `/metrics`; the gateway's read-only `/api/ops/*` endpoints combine the Kubernetes API, metrics-server, Prometheus and live pod logs. No Loki or Grafana runs on AWS.
- **API:** self-hosted HTTPS directly on the manager EC2 (HAProxy + Let's Encrypt), forwarded to NGINX Gateway Fabric on a CAPI/CAPA workload cluster. No CloudFront or CDN. CAPA creates one internal classic ELB for the workload cluster's kubeadm API server (required by CAPA's kubeadm control plane); it is not the public entry point.
- **Microservices:** `gateway`, `inventory`, and `payments` on a self-hosted kubeadm cluster created with Cluster API (CAPI) and Cluster API Provider AWS (CAPA).
- **Database:** Amazon RDS for PostgreSQL in private subnets, with the master password managed in Secrets Manager.
- **Images:** built and published to GHCR by GitHub Actions (`ghcr.io/davidk4leido5/ecommerce-*:latest`).

You run every AWS step yourself from the CLI. The repository provides Terraform, CAPI/CAPA manifests, bootstrap scripts, one-command lifecycle scripts, and GitHub Actions workflows. Only two things happen outside the CLI/Terraform workflow: creating the IAM access key (bootstrap credential) and toggling GHCR package visibility in GitHub (or supplying a pull token).

**Architecture map:** [docs/aws-infrastructure-map.png](aws-infrastructure-map.png) (visual map of every component and connection; editable source in [docs/aws-infrastructure-map.html](aws-infrastructure-map.html)). It shows the AWS layout (`t3.micro` service pools sized for up to two 750m-request app pods each, a `t3.small` platform node, HPA min 2 / max 4 with two pods on the first VPS at baseline), the Cluster Autoscaler EC2 node-scaling chain, and the React/GitHub Pages ops UI with Prometheus on the platform node. The editable HTML source also carries the worker bootstrap image pre-pull and the latest status text.

![AWS infrastructure map](aws-infrastructure-map.png)

Deep-dive references:

- [infra/aws/terraform/README.md](../infra/aws/terraform/README.md): resources, security groups, TLS/certbot, cost, state, troubleshooting.
- [infra/aws/capi/README.md](../infra/aws/capi/README.md): CAPI/CAPA versions, add-ons, run order, risks.
- [infra/aws/addons/README.md](../infra/aws/addons/README.md): NGF, metrics-server, Prometheus and Cluster Autoscaler add-on details.
- [docs/ops-api-contract.md](ops-api-contract.md): read-only `/api/ops/*` contract used by the React dashboard.
- [README.md](../README.md): local stack, tests, architecture overview.

## 1. Architecture

```text
GitHub Actions: images.yml ---> GHCR ecommerce-{gateway,inventory,payments}:latest (gateway image also serves the React SPA + /api/ops)
GitHub Actions: frontend-pages.yml ---> GitHub Pages React SPA (https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/)

Browser (GitHub Pages React storefront, HTTPS)
   |  fetch API_BASE_URL + /api/...  (CORS_ORIGINS = GitHub Pages origin)
   |  Ops link / Pages /ops ---> API origin /ops/ (React ops dashboard)
   v
https://api.<manager-eip-with-dashes>.sslip.io   (or custom api_hostname, Let's Encrypt cert)
   |  TCP 443 -> manager Elastic IP
   v
Manager EC2 (t4g.small, Ubuntu 24.04 arm64, Elastic IP, K3s v1.36.8+k3s1)
   - HAProxy :443  TLS termination (certbot/Let's Encrypt cert) -> all workload nodes :30080
   - HAProxy :443  HTTP Basic Auth on /ops* and /api/ops* only (user 'ops', password generated at bootstrap; /ops/* assets included)
   - HAProxy :80   ACME HTTP-01 webroot (/.well-known/acme-challenge/) + 301 redirect to HTTPS
   - HAProxy :6443 -> workload control plane :6443 (admin path; TLS passthrough)
   - K3s API on 127.0.0.1:6444, CAPI v1.15.0 + CAPA v2.13.1 controllers, Cluster Autoscaler v1.35.3
   - clusterctl / clusterawsadm / helm / aws CLI / psql client / certbot installed on first boot
   - CAPI objects live in namespace 'capi'
   |  CAPI/CAPA creates the workload EC2 instances + one internal classic ELB for the API server
   v
Workload cluster ecommerce-workload (Kubernetes v1.35.7, CAPA Ubuntu 24.04 x86_64 AMIs)
   - 1 control plane  t3.small   (kubeadm; 2 GB RAM, no swap)
   - Dedicated VPS pools, UP TO TWO APP PODS PER VPS (750m CPU request, 1500m limit, no anti-affinity):
       gateway-md    1-2 nodes   t3.micro (2 vCPU, 1 GiB)  gateway pods + migrate-gateway only
       inventory-md  1-2 nodes   t3.micro                  inventory pods + migrate-inventory only
       payments-md   1-2 nodes   t3.micro                  payments pods + migrate-payments only
       platform-md   1-1 nodes   t3.small (2 vCPU, 2 GiB)  NGF controller/data plane, cert-generator, CoreDNS, metrics-server
     node label ecommerce.microservice=<gateway|inventory|payments|platform> set at kubeadm join;
     app Deployments/Jobs select their pool with nodeSelector; HPA baseline is 2 pods packed on 1 VPS,
     a 3rd replica Pending triggers a 2nd VPS; new workers pre-pull their service image at bootstrap
   - internal classic ELB 'ecommerce-workload-apiserver' (:6443, internal scheme, workload SG)
   (CAPA publishes Ubuntu 24.04 AMIs for x86_64 only, so workload nodes use x86_64 t3.small/t3.micro.)
   - Calico CNI, AWS CCM (ClusterResourceSet), Gateway API v1.7.0,
     NGINX Gateway Fabric 2.9.2, metrics-server, Cluster Autoscaler v1.35.3 (open-source, on the manager)
   - namespace ecommerce: Deployments, HPAs, migration Jobs, Gateway + HTTPRoute
   - gateway /api/ops/{overview,metrics,logs}: read-only cluster snapshot + metrics + logs for the React dashboard
   - platform node also runs: metrics-server, CoreDNS, Prometheus v3.17.0 (namespace observability; scrapes app /metrics; 6 h / 350 MB)
   |  TLS (sslmode=no-verify), TCP 5432 from the workload security group
   v
Amazon RDS PostgreSQL 17.12 (db.t4g.micro, 20 GB gp3, private DB subnets, Secrets Manager password)
```

Network layout: VPC `10.30.0.0/16`; public subnets `10.30.0.0/24` and `10.30.1.0/24` (manager + workload nodes, public IPs, no NAT); private DB subnets `10.30.10.0/24` and `10.30.11.0/24`. Security groups allow only the traffic described in the Terraform README; no ingress rule uses `0.0.0.0/0` except HAProxy `:80` (ACME + redirect) and `:443` (public API), which must be reachable from the internet.

### How traffic reaches the workload cluster and the API

- **Workload Kubernetes API (kubeadm/control plane):** CAPA creates one internal classic ELB named `ecommerce-workload-apiserver` in the two public subnets and writes its DNS name to `AWSCluster.spec.controlPlaneEndpoint`; the CAPI Cluster controller copies it to `Cluster.spec.controlPlaneEndpoint`. The ELB uses the workload security group (`securityGroupOverrides` for `apiserver-lb`/`lb`), so `:6443` stays private to the VPC and `admin_cidr`; there is no `0.0.0.0/0` rule for 6443. The manager and workload nodes resolve the internal ELB DNS name to private IPs inside the VPC. CAPA cannot run a kubeadm control plane with `loadBalancerType: disabled` (it fails with `APIServer ELB not available` and then rejects the disabled LB type during attachment), so this ELB is required. It costs roughly `$18-20/month` and is deleted when the CAPI cluster is deleted.
- **Manager HAProxy `:6443`** still forwards to the control-plane Machine's private IP on `:6443` as an admin/fallback path through the manager EIP. The manager and nodes map `MANAGER_PUBLIC_DNS` to the manager private IP via `/etc/hosts`, and the manager EIP is added to loopback; kubeadm uses the ELB endpoint, while the manager DNS/EIP remain additional API server certificate SANs for admin access.
- **Public HTTPS API:** HAProxy owns `:443`, terminates TLS with the Let's Encrypt certificate for `API_HOSTNAME` (`/etc/haproxy/certs/api.pem`), and forwards HTTP to every CAPI Machine's private IP on `:30080`, the NGF NodePort. CloudFront is not used.
- **HTTP `:80`:** HAProxy serves `/.well-known/acme-challenge/*` from `/var/www/certbot` (via the `acme-webroot.service` helper on `127.0.0.1:8080`) for Let's Encrypt HTTP-01, and 301-redirects every other request to `https://<host><path>`.
- **Public API hostname:** derived from the manager Elastic IP by default (`api.<eip-with-dashes>.sslip.io`, for example `api.49-148-35-181.sslip.io`) using free wildcard DNS from `sslip.io`; no domain or DNS record is required. You can instead set `api_hostname` and point an A record at the manager EIP.
- AWS Cloud Controller Manager is required because kubelets run with `cloud-provider: external`; the CCM sets each Node's `providerID` so CAPI can match Nodes to Machines and untaints them.
- `psql` exists on the manager only as the PostgreSQL **client** used by `init-rds.sh` to connect to RDS. No PostgreSQL server runs on the manager or any workload node; all databases live in RDS.

### TLS and certificate renewal

- The manager bootstrap installs a temporary 30-day self-signed certificate so HAProxy can start, then asks certbot for a Let's Encrypt certificate using the HTTP-01 webroot flow. On success it runs the deploy hook (`/etc/letsencrypt/renewal-hooks/deploy/haproxy-api-cert.sh`) explicitly, which concatenates `fullchain.pem` + `privkey.pem` into `/etc/haproxy/certs/api.pem`, validates HAProxy, and reloads it.
- `certbot.timer` renews twice daily; the same directory hook runs after each renewal, so HAProxy picks up the new certificate and reloads.
- The first Let's Encrypt issuance needs `API_HOSTNAME` resolving to the manager EIP and TCP 80 reachable from the internet. For the default `sslip.io` hostname both are automatic once the EIP is associated. If issuance fails, bootstrap logs a WARN and keeps the self-signed certificate; fix DNS/port 80 and re-run `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh`.
- Verify the served chain with `openssl s_client ... | openssl x509 -noout -issuer -subject -enddate`; an issuer starting with `C = US, O = Let's Encrypt` means the real certificate is installed. `issuer=CN = api...` means the temporary self-signed fallback is still being served.

## 2. Cost and time

Estimated on-demand cost in `ap-southeast-1` as of December 2026: **about USD 150-155 per month** for the baseline stack. Main items: manager t4g.small arm64 (~$15.48), control-plane t3.small x86_64 (~$16.64), three t3.micro service micro VPS (~$24.96), one t3.small platform node (~$16.64), internal classic ELB for the workload API server (~$18-20), 130 GB gp3 EBS (~$12.48), RDS db.t4g.micro + 20 GB (~$21), six public IPv4 addresses (~$21.90), Secrets Manager (~$0.40), Let's Encrypt/certbot/sslip.io ($0), CloudWatch/data transfer (~$0-2). Prices exclude tax and credits; check the AWS Pricing Calculator. Each service is capped at 4 replicas (2 pods per VPS), so Cluster Autoscaler can add up to three more t3.micro workers (one each for gateway, inventory and payments; 3 -> 6 service micro VPS, 4 -> 7 workers total), and only when a 3rd replica stays Pending. The HPA baseline is 2 replicas per service packed on its first VPS, so it adds no EC2 cost. Each extra micro VPS is about USD 14/month on demand (EC2 + 20 GB EBS + public IPv4), so a sustained full scale-out peaks around USD 190-195/month.

**Free plan / `$200` credit:** all three EC2 instance types default to Free Tier eligible options: the manager is `t4g.small` (arm64, Canonical Ubuntu AMI), the control plane is `t3.small`, the three baseline service VPS are `t3.micro` and the platform node is `t3.small` (x86_64, CAPA Ubuntu AMIs). A new AWS Free plan account rejects non-Free-Tier instance types, so `t4g.medium` and `t3.medium` fail with `The specified instance type is not eligible for Free Tier`. CAPA's Ubuntu 24.04 AMIs are x86_64 only, which is why the workload nodes use `t3.small`/`t3.micro` instead of `t4g.*`; `t4g.medium` remains an optional manager override for a Paid plan. The workload control plane is a 2 GB `t3.small` with no swap (kubelet defaults to `failSwapOn=true`, so a swapfile stops kubelet from starting); that is workable for this demo but tight, so expect slower control-plane operations than a 4 GB instance. A `t3.micro` service VPS has 1 GiB RAM and runs up to two app pods (2 x 128Mi request, 512Mi limit each) plus Calico/kube-proxy and the OS, so request headroom is better than packing three pods per node; still watch for memory-pressure evictions during the first live load test. The platform node is `t3.small` (2 GiB) deliberately: it carries NGF data plane traffic, CoreDNS and metrics-server. The RDS `db.t4g.micro` instance was created successfully on this plan. If your account is on the Free plan, check the AWS Billing console to see how the `$200` credit is being applied; RDS, EBS and public IPv4 charges may not be covered by Free Tier allowances, so do not leave the stack running.

For a learning session, apply the stack, run the checks and demo, then run `bash infra/aws/scripts/aws-down.sh` (or manual teardown) the same day. The `$100` AWS Budget (`budget_limit_usd = "100"`) is an **email alert only** at 80% actual and 100% forecasted; it does not cap spending or charge your card. Treat it as an early warning and rely on teardown to stop the meter.

Expected timings: Terraform apply 10-20 minutes (RDS 8-15, manager 3-6); manager first boot 4-8 minutes (apt, K3s, Helm, AWS CLI, certbot); CAPI cluster 10-15 minutes; add-ons, Prometheus and RDS init 5-10 minutes; app deploy 3-5 minutes; Pages workflow (pnpm install, React build, deploy) 2-4 minutes. Total around 45-65 minutes.

## 3. Before you start

### 3.1 Local tools

```bash
# In Git Bash on Windows (or bash on Linux/macOS). AWS CLI v2 and Terraform >= 1.9:
aws --version
terraform version      # validated with 1.17.3; if not on PATH use .tools/terraform/terraform.exe
git --version
ssh -V
gh --version           # optional, for Pages variable/workflow commands
```

Windows installs if needed: `winget install --id Amazon.AWSCLI -e` and `winget install --id Hashicorp.Terraform -e`, then reopen the terminal. The repo also has a portable Terraform binary at `.tools/terraform/terraform.exe` (gitignored); the scripts auto-detect it.

### 3.2 IAM access key (console bootstrap)

Terraform needs credentials before it can create anything. Sign in to the AWS console for account `300053505080`. If you are root, create an IAM admin user (for example `ecommerce-terraform`) with `AdministratorAccess` and MFA; otherwise use your IAM admin user. Create an access key under **Security credentials -> Create access key -> Command Line Interface (CLI)**, then:

```bash
aws configure --profile ecommerce
# access key, secret key, region ap-southeast-1, output json
export AWS_PROFILE=ecommerce
export AWS_REGION=ap-southeast-1
aws sts get-caller-identity
```

Never put access keys in `terraform.tfvars`, `.env`, or the repository. Keep the same `AWS_PROFILE` and `AWS_REGION` in every shell you use for Terraform and the scripts. `AdministratorAccess` covers the demo; for production, scope the IAM policy down.

### 3.3 EC2 key pair and local SSH key

The manager is created with an EC2 key pair that matches your local private key so you can SSH in. Two supported setups:

**A. Import a local key (recommended, CLI-only, used in this deployment).** Generate a key pair if you do not have one (`ssh-keygen -t ed25519 -f ~/.ssh/ecommerce-aws -N ""`), then set in `terraform.tfvars`:

```hcl
ssh_key_name         = "ecommerce-aws"
create_key_pair      = true
ssh_public_key_path  = "~/.ssh/ecommerce-aws.pub"
ssh_private_key_path = "~/.ssh/ecommerce-aws"
```

Terraform creates the AWS key pair from the public key; the private key stays in `~/.ssh` and is never uploaded or committed. On Windows, restrict the private key ACL from PowerShell: `icacls "$env:USERPROFILE\.ssh\ecommerce-aws" /inheritance:r /grant:r "$env:USERNAME:F"`.

**B. Reuse an existing key pair** (default `ec2-access-key-pair`): set `create_key_pair = false`, `ssh_key_name = "<existing name>"`, `ssh_private_key_path = "~/.ssh/<private key>"` and confirm with `aws ec2 describe-key-pairs --query 'KeyPairs[].KeyName' --output table`.

**Passphrase note for the lifecycle scripts:** `aws-up.sh` and `aws-down.sh` run `ssh`/`scp` non-interactively using `MANAGER_SSH_COMMAND`. Either use an unencrypted key (`ssh-keygen -p -f ~/.ssh/ecommerce-aws -N ""` removes the passphrase from an existing key; same key pair, ACL restricted), or load the key into `ssh-agent` in the same shell (`eval "$(ssh-agent -s)"; ssh-add ~/.ssh/ecommerce-aws`). A manually prompted SSH login works with a passphrase, but the scripts need non-interactive access.

### 3.4 Clean up manual resources first

If you created resources by hand while learning (an RDS instance named `database-1`, EC2 instances, security groups), remove them so Terraform owns everything and you do not pay twice. A console-created `database-1` in the default VPC (for example `172.31.19.109`) is not reachable from the new `10.30.0.0/16` VPC without VPC peering, so this runbook uses the Terraform-managed RDS instance instead. Delete the manual instance:

```bash
aws rds describe-db-instances \
  --query 'DBInstances[].{Id:DBInstanceIdentifier,Status:DBInstanceStatus,Engine:Engine,Class:DBInstanceClass,Public:PubliclyAccessible,Endpoint:Endpoint.Address}' \
  --output table

aws rds delete-db-instance \
  --db-instance-identifier database-1 \
  --skip-final-snapshot \
  --delete-automated-backups
aws rds wait db-instance-deleted --db-instance-identifier database-1
```

If deletion protection blocks it, run `aws rds modify-db-instance --db-instance-identifier database-1 --no-deletion-protection --apply-immediately` first, then delete. Also check for manual EC2 instances:

```bash
aws ec2 describe-instances --filters Name=instance-state-name,Values=pending,running,stopping,stopped \
  --query 'Reservations[].Instances[].{Id:InstanceId,Type:InstanceType,State:State.Name,Name:Tags[?Key==`Name`]|[0].Value}' \
  --output table
```

The optional `create_rds = false` + `existing_rds_*` variables exist for advanced users who already have an RDS instance reachable from this VPC with a Secrets Manager master secret. Do not use them for a default-VPC instance without VPC peering and security groups first.

### 3.5 Inputs for `terraform.tfvars`

Collect these before the apply:

- Your current public IP in CIDR form (`admin_cidr`). Find it with `curl -s https://checkip.amazonaws.com`; append `/32`.
- The EC2 key pair settings from 3.3 (`ssh_key_name`, `create_key_pair`, `ssh_public_key_path`, `ssh_private_key_path`).
- A contact email (`budget_alert_email`). It is used for AWS Budget alerts and also as the Let's Encrypt contact email (`acme_email`) when `acme_email` is empty. At least one of the two must be set.
- Optional `budget_limit_usd` (default `100`; `"0"` skips budget creation while keeping `budget_alert_email` for Let's Encrypt).
- Optional `api_hostname` (default empty -> `api.<EIP-with-dashes>.sslip.io`). Set a lowercase FQDN only if you create an A record pointing it at the manager EIP before bootstrap.
- Optional instance sizing overrides (`manager_instance_type`, `rds_instance_class`); `t4g.small` is the Free-Tier-eligible manager default. The CAPI control-plane type defaults to `t3.small`, service worker types to `t3.micro` and the platform worker to `t3.small` (x86_64, matching CAPA's Ubuntu 24.04 AMIs) in `infra/aws/capi/render-cluster.sh` (`CONTROL_PLANE_MACHINE_TYPE`/`WORKER_MACHINE_TYPE`/`PLATFORM_MACHINE_TYPE`). Do not set those to `t4g.*` without also providing an arm64 AMI and a kubeadm install step.
- Optional `availability_zones` override. By default Terraform selects the region's standard AZs (opt-in-not-required), which excludes Local Zones such as `ap-southeast-1-mnl-1a` because RDS and CAPA AMIs are not guaranteed there. Set `availability_zones = ["ap-southeast-1a", "ap-southeast-1b"]` if you want explicit AZs.
## 4. Phase 1: Terraform baseline (run on your laptop)

Run from the repository root. If you cloned fresh, `git pull` first. Check that `terraform.tfvars` gives a real `admin_cidr` (your current public IP) and a reachable email.

```bash
cd ~/Desktop/Dev/ecommerce-aws-gcp-azure/infra/aws/terraform
export AWS_PROFILE=ecommerce
export AWS_REGION=ap-southeast-1

Copy-Item terraform.tfvars.example terraform.tfvars   # or create it; see below
```

On Windows Git Bash use `cp terraform.tfvars.example terraform.tfvars` and edit with `notepad terraform.tfvars` or `nano terraform.tfvars`. Example for this deployment (replace the IP and email):

```hcl
aws_region           = "ap-southeast-1"
admin_cidr           = "203.0.113.10/32"
manager_instance_type = "t4g.small"
ssh_key_name         = "ecommerce-aws"
create_key_pair      = true
ssh_public_key_path  = "~/.ssh/ecommerce-aws.pub"
ssh_private_key_path = "~/.ssh/ecommerce-aws"
enable_budget        = true
budget_alert_email   = "you@example.com"
budget_limit_usd     = "100"
```

Notes:

- `manager_instance_type = "t4g.small"` is already the default; the line documents the Free plan choice. On a Paid plan you can set `t4g.medium` for 4 GB RAM (the bootstrap still creates the swapfile).
- To skip the AWS Budget, set `budget_limit_usd = "0"` or `enable_budget = false`; `budget_alert_email` or `acme_email` must still be set for Let's Encrypt.
- To use a custom domain, add `api_hostname = "api.yourdomain.com"` and create the A record pointing it at the manager EIP (you can create the record right after the EIP exists, or before if you already know the IP).

Then initialize, validate, review the plan, and apply:

```bash
terraform init
terraform fmt -check -recursive
terraform validate
terraform test                 # optional mocked contract tests, no AWS calls
terraform plan -out=tfplan
terraform apply tfplan
```

What Terraform creates (42 resources with the budget):

- VPC, internet gateway, two public subnets, two private DB subnets, route tables.
- Three security groups: manager, workload nodes, RDS. The manager SG allows public TCP 80 (ACME + redirect) and 443 (HTTPS API), SSH 22 and 6443 from `admin_cidr`, and all traffic from the VPC.
- Elastic IP, then manager EC2 (`t4g.small`, Ubuntu 24.04 arm64), IAM role/instance profile with `AdministratorAccess` + SSM (demo-only), and cloud-init that installs K3s, HAProxy, certbot, the ACME webroot helper, Helm, AWS CLI, the psql client, and the HAProxy sync timer; it requests the Let's Encrypt certificate for `API_HOSTNAME`.
- RDS PostgreSQL 17.12 (`ecommerce-workload-pg`, `db.t4g.micro`) in private subnets, with the master password managed by RDS in Secrets Manager.
- Optional AWS Budget (default `$100`, alerts at 80% actual and 100% forecasted).

No CloudFront distribution, cache policy, origin request policy, or ACM certificate is created. Terraform creates no load balancer; CAPA creates one internal classic ELB for the workload API server outside Terraform state (deleted with the CAPI cluster).

The apply takes 10-20 minutes. If it fails midway, fix the cause and re-run `terraform plan`/`terraform apply`; resources are idempotent. Two failures seen on AWS Free plan accounts and already handled in the current code: `t4g.medium` rejected as not Free Tier eligible (defaults are now `t4g.small`), and EC2 rejecting security group rule descriptions containing apostrophes or angle brackets (sanitized).

When it finishes, inspect the outputs:

```bash
terraform output
Get-Content ../generated/aws-outputs.env
$managerIp = terraform output -raw manager_public_ip
$apiUrl    = terraform output -raw api_base_url
$apiHost   = terraform output -raw api_hostname
$managerIp; $apiUrl; $apiHost
```

`aws-outputs.env` is gitignored and contains no passwords, only the RDS secret ARN and endpoints.

### Verify the manager and self-hosted TLS

Wait 4-8 minutes after apply for cloud-init to finish (RDS/manager creation returns before bootstrap ends), then SSH in:

```bash
ssh -i ~/.ssh/ecommerce-aws ubuntu@$managerIp
```

On the manager:

```bash
cloud-init status --wait
sudo tail -30 /var/log/ecommerce-bootstrap.log
kubectl get nodes -o wide
systemctl is-active k3s haproxy haproxy-sync.timer certbot.timer acme-webroot.service
sudo openssl x509 -in /etc/haproxy/certs/api.pem -noout -issuer -subject -enddate
curl -sS -o /dev/null -w 'https=%{http_code} verify=%{ssl_verify_result}\n' https://$apiHost/healthz
curl -sSI http://$apiHost/healthz | head -3
```

Expected before the workload cluster exists: K3s node `Ready`; HAProxy, timers and ACME helper `active`; the certificate issuer is `Let's Encrypt` (not `CN = api...`); `https://$apiHost/healthz` returns 503/502 with `verify=0`; HTTP returns 301 to HTTPS. The bootstrap log should end with `bootstrap complete`; it runs certbot synchronously and explicitly runs the deploy hook after issuance.

If the log shows `TLS bundle : issuer=CN = api...` or the public check fails TLS verification, the self-signed fallback is still installed. Run the deploy hook and verify:

```bash
sudo RENEWED_LINEAGE=/etc/letsencrypt/live/$apiHost /etc/letsencrypt/renewal-hooks/deploy/haproxy-api-cert.sh
sudo systemctl reload haproxy
sudo openssl x509 -in /etc/haproxy/certs/api.pem -noout -issuer -enddate
```

Then re-run `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh` (idempotent) or check `/var/log/letsencrypt/letsencrypt.log` for DNS/ACME errors. The current bootstrap code invokes the deploy hook automatically after initial issuance; the manual command is the recovery path.

## 5. Phase 2: CAPI/CAPA workload cluster (run on the manager)

Clone the repository on the manager and copy the Terraform outputs file there. From your laptop:

```bash
$managerIp = terraform output -raw manager_public_ip
ssh -i ~/.ssh/ecommerce-aws ubuntu@$managerIp 'git clone https://github.com/DavidK4leido5/ecommerce-aws-gcp-azure.git ~/ecommerce-aws-gcp-azure || (cd ~/ecommerce-aws-gcp-azure && git pull --ff-only)'
ssh -i ~/.ssh/ecommerce-aws ubuntu@$managerIp 'mkdir -p ~/ecommerce-aws-gcp-azure/infra/aws/generated'
scp -i ~/.ssh/ecommerce-aws ./generated/aws-outputs.env ubuntu@$managerIp:~/ecommerce-aws-gcp-azure/infra/aws/generated/aws-outputs.env
ssh -i ~/.ssh/ecommerce-aws ubuntu@$managerIp 'chmod 600 ~/ecommerce-aws-gcp-azure/infra/aws/generated/aws-outputs.env'
ssh -i ~/.ssh/ecommerce-aws ubuntu@$managerIp
```

On the manager, run the steps in order. Checkpoints follow; full details are in [infra/aws/capi/README.md](../infra/aws/capi/README.md).

```bash
cd ~/ecommerce-aws-gcp-azure

# Step 0: read-only preflight (outputs, tools, K3s version, DNS/TLS/ACME, VPC/SG, AMI, RDS TCP)
bash infra/aws/capi/preflight.sh

# Step 1: install pinned clusterctl v1.15.0 + clusterawsadm v2.13.1, bootstrap IAM roles via
#         CloudFormation, initialize CAPI/CAPA on manager K3s, create namespace capi
bash infra/aws/scripts/install-capi-tools.sh

# Step 2: render + apply the CAPI/CAPA cluster, wait for the control plane, get kubeconfig
bash infra/aws/capi/render-cluster.sh
bash infra/aws/scripts/apply-cluster.sh

# Step 3: install Calico, wait for AWS CCM and Ready nodes, Gateway API, NGF, metrics-server
bash infra/aws/scripts/install-addons.sh

# Step 4: create RDS databases/users + Kubernetes DB secrets
bash infra/aws/scripts/init-rds.sh

# Step 5: deploy the ecommerce workloads (after GHCR packages are public or GHCR_TOKEN is set, see section 6)
bash infra/aws/scripts/deploy-app.sh
```

### Checkpoints

- **preflight:** tools present; K3s `v1.34-v1.37`; `API_BASE_URL`/`API_HOSTNAME` consistent; DNS resolves to the manager EIP; HAProxy `:443` serves a trusted Let's Encrypt certificate (any HTTP code, 502/503 expected before the workload cluster); `:80` redirects to HTTPS; ACME probe returns 404; RDS TCP reachable; a CAPA Ubuntu 24.04 AMI exists for Kubernetes `v1.35.7` (currently `capa-ami-ubuntu-24.04-v1.35.7-...`).
- **Step 1:** `clusterctl` and `clusterawsadm` install (version comparison strips a leading `v` because clusterawsadm prints `2.13.1` while clusterctl prints `v1.15.0`); `clusterawsadm` creates CloudFormation stack `cluster-api-provider-aws-sigs-k8s-io` (a few minutes); `clusterctl init` installs cert-manager, CAPI, kubeadm providers, and CAPA; four controller Deployments become Ready. If GitHub rate-limits downloads, set `GITHUB_TOKEN` and re-run.
- **Step 2:** CAPA creates an internal classic ELB `ecommerce-workload-apiserver` plus 1 control-plane (`t3.small`) and 4 worker EC2 instances: `gateway-md`, `inventory-md`, `payments-md` each 1 x `t3.micro`, plus `platform-md` 1 x `t3.small`, all x86_64 with public IPs, workload security group, 20 GB gp3 root volumes and no swap. `apply-cluster.sh` waits for the kubeconfig secret and writes `infra/aws/generated/ecommerce-workload.kubeconfig`. Expect Nodes `NotReady` until Calico in step 3. Worker nodes register with `ecommerce.microservice=<pool>` labels from their KubeadmConfigTemplate; check with `kubectl --kubeconfig "$KUBECONFIG" get nodes -L ecommerce.microservice`.
- **Step 3:** Calico becomes Ready; AWS CCM (applied by ClusterResourceSet) sets providerIDs and removes the uninitialized taint; all Nodes become `Ready`; `install-addons.sh` pins CoreDNS to `platform-md` (nodeSelector `ecommerce.microservice=platform`), installs NGF, metrics-server and lightweight Prometheus (`observability/prometheus`, also pinned to the platform node), and installs Cluster Autoscaler on the manager cluster (`KUBECONFIG="$HOME/.kube/config" kubectl -n cluster-autoscaler get pods`). `kubectl top nodes` works; `kubectl --kubeconfig "$WORKLOAD_KUBECONFIG" -n observability get pods` shows Prometheus Ready. The gateway RBAC (`ops-rbac.yaml`) is applied with the overlay in step 5.
- **Step 4:** `init-rds.sh` connects to RDS with the `psql` client and the Secrets Manager master credentials, creates `gateway_db`, `inventory_db`, `payments_db`, users `gateway_app`, `inventory_app`, `payments_app`, stores generated app passwords in `infra/aws/generated/rds-app-credentials.env` (chmod 600), and creates Secrets in namespace `ecommerce`. Never commit that file.
- **Step 5:** migration Jobs complete, Deployments roll out, HPAs and Gateway/NGF data plane appear, and the direct API answers on `https://$apiHost/healthz` (200).

### Node autoscaling: Cluster Autoscaler (installed by default)

HPA scales pods; Cluster Autoscaler scales CAPI MachineDeployments (adds/removes EC2 workers). It is the open-source Kubernetes Cluster Autoscaler (`kubernetes/autoscaler`, Apache-2.0, image `registry.k8s.io/autoscaling/cluster-autoscaler:v1.35.3`), self-hosted on the manager K3s cluster in namespace `cluster-autoscaler`; it is not an AWS-managed autoscaling service. `install-addons.sh` and `aws-up.sh` install it by default. Opt out with `--without-cluster-autoscaler` for HPA-only pod scaling.

How the AWS stack is wired for EC2 scale-out:

- **Dedicated VPS pools, up to two app pods per VPS:** the three microservices run on `t3.micro` nodes (2 vCPU, 1 GiB); `gateway-md`, `inventory-md` and `payments-md` each hold 1-2 nodes and are pinned with `nodeSelector: {ecommerce.microservice: <pool>}`. `platform-md` is 1 x `t3.small` (2 vCPU, 2 GiB) for shared add-ons: NGF controller/data plane, cert-generator, metrics-server (pinned via `ngf-values.yaml` and `metrics-server-values.yaml`) and CoreDNS (pinned by `install-addons.sh`).
- **Two app pods per VPS is enforced by CPU requests, not anti-affinity:** the AWS overlay removes the base affinity and requests `750m` CPU per gateway, inventory and payments pod. A `t3.micro` has 2000m allocatable; Calico's DaemonSet requests 250m, leaving 1750m for app pods. Two pods fit (2 x 750m = 1500m <= 1750m), while a third does not (3 x 750m = 2250m > 1750m), so the scheduler itself caps each VPS at two app pods of its pool. There is no required `podAntiAffinity` and no other hard placement constraint. Rolling updates keep `maxSurge: 0, maxUnavailable: 1` in the AWS overlay: with two pods on a single-node pool, `maxSurge: 1` would create a 3rd Pending pod and trigger Cluster Autoscaler during a normal rollout.
- **HPAs for all three services:** `infra/k8s/overlays/aws` raises gateway/inventory/payments CPU requests to `750m` and limits to `1500m`. All three HPAs run at the 60% CPU utilization target (450m per pod) with `minReplicas: 2` and `maxReplicas: 4` (`payments-hpa.yaml` is AWS-only). Baseline is two pods per service packed onto the first VPS (2 x 750m = 1500m of 1750m usable), so there is no new VPS cost. Locally base requests stay `100m`, gateway min 1 / max 2, inventory min 1 / max 3, payments fixed at 1, and there are no nodeSelectors/anti-affinity.
- MachineDeployment autoscaler bounds: `gateway-md` 1-2, `inventory-md` 1-2, `payments-md` 1-2, `platform-md` 1-1. Baseline: 3 service micro VPS + 1 platform `t3.small`. Maximum: 6 service micro VPS + 1 platform `t3.small` (4 -> 7 workers total; plus manager and control plane). The max 2 VPS per service (4 replicas, 2 per VPS) is a cost ceiling: raise both the HPA `maxReplicas` and the matching MachineDeployment `max-size` annotation together to allow more replicas/VPS.
- **Example (payments at high CPU):** payments starts at 2 replicas on its first `t3.micro` VPS (2 x 750m = 1500m of 1750m usable). When average pod CPU exceeds the 60% target of its 750m request (450m), `payments-hpa` asks for a 3rd replica (it may jump from 2 to 4 under high load); the 3rd pod stays Pending (3 x 750m = 2250m > 1750m) → Cluster Autoscaler matches the pod's nodeSelector to the payments pool and raises `payments-md` 1 -> 2 → CAPA launches another `t3.micro`; kubeadm joins it with label `ecommerce.microservice=payments`; the scheduler places the pending pod(s) on the new VPS, at most 2 per VPS, while the first VPS keeps 2. The same applies to gateway and inventory. New workers also pre-pull their service image in the background during kubeadm join (see below).
- **How Cluster Autoscaler knows which pool to grow:** each MachineDeployment carries `capacity.cluster-autoscaler.kubernetes.io/cpu=1750m`, `memory=768Mi` for service pools (1600Mi for platform `t3.small`) and `labels=ecommerce.microservice=<pool>`. The 1750m CPU capacity fits two 750m app pods (1500m) but not a third (2250m), which is why the 3rd Pending replica triggers scale-out. The CAPI provider builds its scale-up template node from those annotations (and existing node labels); the labels annotation is what matches a Pending pod's `nodeSelector` to the correct pool. Without it the template node only carries standard arch/os/zone labels and would not match `ecommerce.microservice=...`. `platform-md` has max 1 and its `platform` label never matches app pods, so it is never scaled.
- **CPU limits and tail latency:** each `t3.micro` VPS (2 vCPU) hosts up to two app pods at `750m` request and `1500m` limit each, so the AWS overlay allows a pod to burst to `1500m` while keeping the `750m` request as the HPA basis (60% = 450m). The original `1000m` limit throttled the hot gateway/inventory pod at half the node even though node CPU peaked near 52% during the 2026-12-17 load run. `t3.micro` runs T3 Unlimited; sustained CPU above baseline may add a small surplus-credit charge, so watch Cost Explorer after load tests.
- **gRPC replica balancing:** the gateway talks to the headless `inventory-headless` and `payments-headless` Services using gRPC `round_robin` with DNS re-resolution every 2s (overlay env `INVENTORY_GRPC_URL` / `PAYMENTS_GRPC_URL`). Plain ClusterIP targets use gRPC's default `pick_first`, which pinned every GetStock call from every gateway pod to one inventory pod; the second scaled-out inventory VPS received zero calls in the live run. `@grpc/grpc-js` does not periodically re-resolve an active channel, so the inventory and payments gRPC servers also recycle long-lived HTTP/2 connections (`grpc.max_connection_age_ms=10000`, `grpc.max_connection_age_grace_ms=5000`). When an existing connection goes away, the gateway's `round_robin` policy asks the DNS resolver to refresh, so the old gateway pod picks up newly scaled inventory/payments pods within roughly 16 seconds; the 5s grace lets in-flight RPCs finish within the gateway's 5s deadline. This is server-side config in the inventory and payments images, so rebuild/redeploy those images and reapply the overlay for it to take effect.
- **Scale-in:** when load stops, the HPAs return to 2 replicas and the remaining pods pack onto the first VPS; Cluster Autoscaler removes the now-empty extra node after about 2 minutes (`--scale-down-delay-after-add=2m`, `--scale-down-unneeded-time=2m`, `--scale-down-unready-time=2m`, `--skip-nodes-with-local-storage=false` in `infra/aws/addons/cluster-autoscaler.yaml`; upstream defaults are 10-20 minutes, so these are demo-tuned). CAPA terminates that EC2; the pool returns to 1 node, two pods on the first VPS per service, and baseline returns to 3 service micro VPS + 1 platform node.
- **Cost note:** up to 3 extra `t3.micro` workers exist only while scaled out (one each for gateway, inventory, payments; about USD 14/month each on demand, EC2 plus EBS and public IPv4, if left running).
- **Live tuning status:** the 19:05 run on 2026-12-17 exercised two-pods-per-VPS and 3rd-replica scale-out, but hit 1,719 `/api/products` HTTP 502s from RDS connection exhaustion at the old pool default 10 (see the RDS connection budget below). The 20:23 run (160 VUs, `DB_POOL_MAX=5`) verified the cap: 368,279 requests, 836.4 req/s average, 1,188 req/s peak, 5 failed requests (0.0014%), CloudWatch `DatabaseConnections` max 40, RDS CPU 37.6%, gateway 5xx 0 and inventory gRPC errors 0. The 22:07 run (240 VUs, cached catalog) sent 548,777 requests at 1,246.2 req/s average with 1 failed request; Prometheus 1m max was 1,811.9 req/s (30s max 1,848). The 08:43 run on 2026-12-18 (160 VUs, cached catalog, HPA min 1) sent 442,898 requests at 1,005.8 req/s average (about 1.3k peak), 6 failed requests (12 failed checks), aggregate median 70.21 ms / p95 182.14 ms and steady plateau p95 below 50 ms after scale-out. Cold start in that run: gateway HPA 1->2 at 08:44:44 (Ready 08:44:55), 2->3 at 08:44:58, `TriggeredScaleUp` 08:45:22, `NODE +` 08:45:50, pods scheduled 08:46:17, image pull 08:46:28 to 08:48:08 (1m40s including waiting; actual pull 810ms), 4/4 Ready at 08:48:16/18; inventory 3rd Ready 08:47:03 but the 4th was requested only at 08:48:44 (Ready 08:48:56); k6 ended about 08:50:54. Node launch/join was quick (about 28s from `TriggeredScaleUp` to `NODE +`); image pull and HPA sequencing were the delays. **Not yet live-tested:** the HPA `minReplicas: 2` baseline and the worker image pre-pull described below; the payments HPA (products-only load); 320 VUs. If a 3rd pod stays Pending without a new node, inspect Cluster Autoscaler logs for label/capacity mismatch; if memory evictions appear, tune requests/limits before changing pool bounds.
Watch (on the manager). The Deployments/HPAs live on the **workload** cluster; CAPI MachineDeployments and Cluster Autoscaler itself live on the **manager** cluster:

```bash
# Workload cluster:
kubectl --kubeconfig ~/ecommerce-aws-gcp-azure/infra/aws/generated/ecommerce-workload.kubeconfig -n ecommerce get hpa,pods

# Manager cluster (default K3s kubeconfig):
KUBECONFIG="$HOME/.kube/config" kubectl -n capi get machinedeployments,machines
KUBECONFIG="$HOME/.kube/config" kubectl -n cluster-autoscaler logs deploy/cluster-autoscaler --tail=50
```

#### Applying the HPA min 2 baseline and worker pre-pull to an existing cluster

No cluster teardown is assumed. Run from the repo root on the manager after `git pull --ff-only`:

```bash
# 1) HPA minReplicas 2 for gateway, inventory and payments (AWS overlay)
kubectl --kubeconfig ~/ecommerce-aws-gcp-azure/infra/aws/generated/ecommerce-workload.kubeconfig apply -k infra/k8s/overlays/aws
# Equivalent full redeploy, which also reruns the migration Jobs:
# bash infra/aws/scripts/deploy-app.sh

# 2) Worker image pre-pull: re-render the CAPI template and apply it on the manager
bash infra/aws/capi/render-cluster.sh
KUBECONFIG="$HOME/.kube/config" kubectl apply -f infra/aws/generated/capi-rendered/cluster.yaml

# Check the HPAs and the rendered bootstrap template
kubectl --kubeconfig ~/ecommerce-aws-gcp-azure/infra/aws/generated/ecommerce-workload.kubeconfig -n ecommerce get hpa
KUBECONFIG="$HOME/.kube/config" kubectl -n capi get kubeadmconfigtemplate gateway-md inventory-md payments-md -o yaml | grep -n 'prepull-'
```

- Applying the overlay updates the HPAs in place. The Deployments scale to 2 replicas per service and both pods pack onto the service's first VPS. `kubectl apply -k` does not delete the migration Jobs; use `deploy-app.sh` if you also want them rerun.
- Run `render-cluster.sh` before `kubectl apply -f`: `apply-cluster.sh` only renders when the rendered file is missing. Re-run both if the template changes again.
- The worker pre-pull only reaches workers created after the updated `KubeadmConfigTemplate` is applied. Existing workers are not restarted and do not run `preKubeadmCommands` again. Trigger a scale-out (for example the 160 VU run) to create a new worker and inspect its `prepull-<service>-image` unit; a failed pull is harmless and the kubelet falls back to its normal pull. No cluster destroy, warm spare or prewarm node is used.

Both node-scale paths have been exercised live: the earlier one-pod-per-VPS path, and the two-pods-per-VPS path on 2026-12-17 (gateway and inventory pools; see the live tuning status above). The `DB_POOL_MAX` pool cap was verified live in the 20:23 run. To reinstall or refresh the autoscaler Secret after rotating the workload kubeconfig:

```bash
bash infra/aws/scripts/install-cluster-autoscaler.sh
```

### RDS connection budget and `DB_POOL_MAX`

The RDS `db.t4g.micro` instance allows `max_connections=79`, with `superuser_reserved_connections=3`, leaving about 76 connections for application pools. Each runtime service process opens one `pg` Pool capped by `DB_POOL_MAX`: default `5`, positive integer only. Unset or blank uses 5; an invalid value (zero, negative, non-numeric, decimal) fails startup with a `DB_POOL_MAX must be a positive integer` error. The AWS overlay does not set the variable, so every gateway, inventory and payments pod uses the default.

Budget at default 5: the 8 loaded gateway and inventory pods at a 160 VU run use at most 40 connections; the HPA maximum of 12 app pods (3 services x 4) uses at most 60, below the ~76 usable. Migration and seed Jobs are transient and do not count toward steady-state load. The 19:05 run on 2026-12-17 used the old default of 10: 8 loaded pods x 10 = 80, CloudWatch `DatabaseConnections` peaked at 80, and 1,719 `/api/products` requests (0.43%) returned HTTP 502 from connection exhaustion; RDS CPU peaked at 68.5%. The earlier 4-pod layout used 40 connections and had 0 errors.

Keep `active app pods x DB_POOL_MAX <= 60` and verify CloudWatch `DatabaseConnections` after any HPA max or pool change. No PgBouncer is installed; add one only if you need to scale beyond this connection budget. **Status:** verified live in the 20:23 run on 2026-12-17: `DatabaseConnections` max 40, RDS CPU 37.6%, 5 failed requests (0.0014%), gateway 5xx 0 and inventory gRPC errors 0. The 19:05 run before the cap had 80 connections, RDS CPU 68.5% and 1,719 HTTP 502s. Keep recording the same figures after any HPA or pool change.

## 6. Phase 3: make GHCR images pullable

The `images.yml` workflow already builds and pushes `ghcr.io/davidk4leido5/ecommerce-{gateway,inventory,payments}:latest`. GHCR packages default to private, so choose one:

**Option A (recommended): make the three packages public.** In GitHub, open your profile -> Packages -> each package -> Package settings -> Danger Zone -> Change visibility -> Public:

- `https://github.com/users/DavidK4leido5/packages/container/ecommerce-gateway/settings`
- `https://github.com/users/DavidK4leido5/packages/container/ecommerce-inventory/settings`
- `https://github.com/users/DavidK4leido5/packages/container/ecommerce-payments/settings`

Confirm anonymous pulls are allowed (expect 200 after making them public):

```bash
for pkg in gateway inventory payments; do curl -s -o /dev/null -w "ecommerce-$pkg %{http_code}\n" https://ghcr.io/v2/davidk4leido5/ecommerce-$pkg/tags/list; done
```

**Option B: use a pull token.** Create a classic or fine-grained PAT with `read:packages` (and repository access to this repo), then on the manager before step 5:

```bash
export GHCR_TOKEN='<pat>'
export GHCR_USERNAME='DavidK4leido5'
bash infra/aws/scripts/deploy-app.sh
```

`deploy-app.sh` creates `ecommerce/ghcr-pull` and attaches it to the `default` ServiceAccount, so migration Jobs and Deployments can pull. Do not put the token in `aws-outputs.env` or the repository.

## 7. Phase 4: wire GitHub Pages to the self-hosted API

GitHub Pages is already deployed and enabled. Set the repository variable `API_BASE_URL` to the Terraform `api_base_url` output (`https://api.<eip>.sslip.io` or your custom hostname), then run the workflow. From your laptop, in the repository root:

```bash
cd infra/aws/terraform
$apiUrl = terraform output -raw api_base_url
cd ../../..
gh variable set API_BASE_URL --repo DavidK4leido5/ecommerce-aws-gcp-azure --body $apiUrl
gh workflow run frontend-pages.yml --repo DavidK4leido5/ecommerce-aws-gcp-azure
gh run watch --repo DavidK4leido5/ecommerce-aws-gcp-azure
```

On Windows Git Bash omit the PowerShell `$apiUrl` line and use `API_BASE_URL=$(cd infra/aws/terraform && terraform output -raw api_base_url)` instead. You can also set the variable in GitHub UI: Settings -> Secrets and variables -> Actions -> Variables -> `API_BASE_URL`. Then open `https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/`. The workflow writes `config.js` with `apiBaseUrl = API_BASE_URL`; the gateway allows `https://davidk4leido5.github.io` via `CORS_ORIGINS`.

If the Elastic IP changes (for example after a full teardown/recreate), the default `api.<eip>.sslip.io` hostname changes too: update `API_BASE_URL` and re-run `frontend-pages.yml`. With a custom `api_hostname`, update the A record instead and re-run bootstrap if the certificate must be reissued.
## 7.1 Ops dashboard and observability (AWS)

The AWS stack uses the lightweight Option B observability design: no extra EC2 instance, no Loki and no Grafana on AWS.

**What runs where**

- **Prometheus v3.17.0** (one pod, namespace `observability`): deployed by `infra/aws/addons/prometheus.yaml` as step 6 of `install-addons.sh`, pinned to `platform-md` (`ecommerce.microservice=platform`). It discovers pods in namespace `ecommerce` with label `metrics=enabled` and container port name `http`, scrapes `/metrics` every 15s, and keeps 6 h / 350 MB in an `emptyDir` (512 MiB size limit). Resources: requests 50m CPU / 128Mi, limits 300m CPU / 384Mi. Service: `prometheus.observability.svc.cluster.local:9090`.
- **Gateway ops API** (`apps/ecommerce-gateway/src/ops`, read-only): `GET /api/ops/overview` (nodes/pools, pods, HPAs, deployments, recent events from the Kubernetes API plus metrics-server CPU/memory), `GET /api/ops/metrics?window=15` (fixed PromQL series for gateway RPS/5xx/p95 and inventory/payments gRPC RPS/error rates) and `GET /api/ops/logs?service=gateway&lines=120` (current pod logs streamed from the Kubernetes API; no historical log store). Full shapes are in [docs/ops-api-contract.md](ops-api-contract.md).
- **RBAC**: `infra/k8s/overlays/aws/ops-rbac.yaml` binds a read-only ClusterRole to the `ecommerce/default` ServiceAccount: nodes/pods/pods-log/services/endpoints/events, metrics-server, HPAs and deployments/replicasets. No write verbs, no secrets/configmaps. Gateway env `PROMETHEUS_URL` points at the Prometheus Service.
- **Gateway access log**: sampled `[access] METHOD route status durationMs` stdout lines (about max 5/second plus every 5xx; no bodies, query strings or tokens; `/metrics`, static assets and `/api/ops*` skipped) so the live logs panel shows request activity under k6 without flooding.
- **React UI**: the React SPA (`apps/ecommerce-web`) contains the storefront and the `/ops` dashboard. The public storefront is deployed to GitHub Pages; the ops dashboard is served by the gateway at `https://$API_HOSTNAME/ops/` (same origin as `/api/ops/`, so HAProxy basic auth works cleanly). The storefront's Ops link points to that URL; visiting `/ops` on GitHub Pages redirects to the API origin. `/ops` polls the three ops endpoints and renders live topology (nodes/VPS pools, pods, HPAs), metrics charts, autoscaling events and logs.

**HAProxy basic auth and credentials**

- `/ops*` and `/api/ops*` require HTTP Basic Auth on the HTTPS frontend; `/`, `/api/products`, `/api/checkout`, `/api/orders`, `/healthz` and `/metrics` stay public.
- On first boot the manager bootstrap generates username `ops` and a 128-bit random password exactly once into `/etc/haproxy/ops-basic-auth.env` (root-only 0600); reruns preserve it. `haproxy-sync.sh` renders the HAProxy userlist from that file into the root-only `/etc/haproxy/haproxy.cfg`. Credentials are never stored in Terraform state or outputs.
- `aws-up.sh` copies the credentials over SSH after bootstrap to gitignored `infra/aws/generated/ops-basic-auth.txt` (chmod 600) and logs how to retrieve them. To fetch manually from the manager:

```bash
ssh -i ~/.ssh/ecommerce-aws ubuntu@$API_HOSTNAME 'sudo cat /etc/haproxy/ops-basic-auth.env'
```

- The existing manager caveat: `user_data_replace_on_change = false`, so this user-data change applies to the next fresh manager. Because the stack is torn down, the next `aws-up.sh` gets it automatically. If an older manager is still running, update `bootstrap.sh`, `haproxy-sync.sh` and `haproxy.cfg.tmpl` on it and rerun bootstrap (or recreate the manager); `aws-up.sh` warns when credentials are missing.

![Northstar Ops dashboard preview, rendered from mocked API responses](ops-dashboard-preview.png)

*Preview of the React `/ops` dashboard (scaled-out payments state) rendered from mocked API responses; live values and node names will differ.*

**Open and verify after deployment**

```bash
# 1. Prometheus is scraping (after some traffic)
kubectl --kubeconfig ~/ecommerce-aws-gcp-azure/infra/aws/generated/ecommerce-workload.kubeconfig -n observability get pods
curl -sS https://$API_HOSTNAME/healthz
curl -sS -o /dev/null -w '%{http_code}\n' https://$API_HOSTNAME/ops/                     # 401 without credentials
curl -sS -u "ops:$OPS_PASSWORD" -o /dev/null -w '%{http_code}\n' https://$API_HOSTNAME/ops/ # 200 with credentials
curl -sS -u "ops:$OPS_PASSWORD" https://$API_HOSTNAME/api/ops/overview | jq '{nodes: (.nodes|length), pods: (.pods|length), hpas: (.hpas|length), prometheus}'
curl -sS -u "ops:$OPS_PASSWORD" 'https://$API_HOSTNAME/api/ops/logs?service=gateway&lines=20' | jq '.lines | length'
```

Open `https://$API_HOSTNAME/ops/` in the browser (sign in with the generated credentials) and run the node-scale load test in section 8. Under load the dashboard should show HPA changes and a new VPS node card for the service that went Pending, plus autoscaling events; the logs panel shows sampled gateway access lines and any app stdout.

**Limits**

- Prometheus scrapes only the app pods' `/metrics` (no kubelet/cAdvisor, node-exporter, kube-state-metrics or alerting rules). Live CPU/memory come from metrics-server snapshots; historical charts cover app request/error/latency series only.
- Logs are read live from current pods via the Kubernetes API; once a pod is removed on scale-in its logs are gone. There is no Loki, no log archive and no Grafana UI on AWS; the local kube-prometheus-stack remains for the Docker Desktop stack.
- The platform node is a single `t3.small` (2 GiB) now hosting NGF data plane, NGF controller, CoreDNS, metrics-server and Prometheus. Watch its memory under load; trim Prometheus retention/limits if it gets tight.
- The ops API uses the default `ecommerce` ServiceAccount with a read-only ClusterRole; all pods in that namespace technically share the token. Logs can contain customer emails/order details, so `/ops*` and `/api/ops*` must stay behind basic auth. For production, use a dedicated ServiceAccount and stronger auth.
- This dashboard/Prometheus/auth path was exercised live on 2026-12-17. The React Pages workflow, CI and GHCR image build ran green, the live GitHub Pages site serves the React bundle and the gateway image contains the built SPA. A separate read-only live Playwright run (`aws-browser-check.mjs --skip-checkout`, after a label-regex fix) passed 21/21 checks in 5.3s against the live Pages storefront and `/ops/` dashboard behind HAProxy basic auth: Live status, node cards/topology, HPAs, charts with Prometheus live and pod logs all passed, with no order placed and no page errors. `/api/ops/*` against the real cluster (in-cluster ServiceAccount HTTPS, metrics-server payloads, Prometheus responses, pod-log streams) and the 401/200 auth boundary were verified live. Platform node memory under higher offered load is still worth watching; the 20:23 run verified the `DB_POOL_MAX` cap and the 08:43 run on 2026-12-18 verified the cached catalog, while the HPA min 2 baseline and worker pre-pull await a live retest.

## 8. End-to-end verification checklist

Run these from your laptop after step 5 and the Pages workflow. In Git Bash:

```bash
cd infra/aws/terraform
API=$(terraform output -raw api_base_url)
HOST=$(terraform output -raw api_hostname)
cd ../../..

# 1. API health over trusted HTTPS (must verify without -k)
curl -sS -i "$API/healthz"
# expect 200 {"status":"ok","service":"gateway"}

# 2. Product catalog
curl -sS "$API/api/products"
# expect 10 products with available/reserved stock

# 3. CORS preflight from the GitHub Pages origin
curl -sS -i -X OPTIONS "$API/api/checkout" \
  -H 'Origin: https://davidk4leido5.github.io' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type'
# expect 204 with access-control-allow-origin: https://davidk4leido5.github.io

# 4. Plain HTTP redirects to HTTPS
curl -sS -o /dev/null -w 'http_status=%{http_code} redirect=%{redirect_url}\n' "http://$HOST/healthz"
# expect 301 -> https://$HOST/healthz

# 5. Served certificate (issuer must be Let's Encrypt, not CN=api...)
echo | openssl s_client -connect "$HOST:443" -servername "$HOST" 2>/dev/null | openssl x509 -noout -issuer -subject -enddate
```

On the manager, verify the cluster and app:

```bash
export KUBECONFIG=~/ecommerce-aws-gcp-azure/infra/aws/generated/ecommerce-workload.kubeconfig
kubectl get nodes -o wide
kubectl get nodes -o custom-columns='NAME:.metadata.name,PROVIDER_ID:.spec.providerId'
kubectl -n kube-system get pods -l k8s-app=aws-cloud-controller-manager
kubectl -n kube-system get pods -l k8s-app=calico-node
kubectl -n nginx-gateway get pods
kubectl -n ecommerce get pods,hpa,gateway,svc
kubectl -n ecommerce get svc ecommerce-gateway-nginx -o jsonpath='{.spec.ports[?(@.port==80)].nodePort}{"\n"}'
kubectl top nodes
sudo systemctl start haproxy-sync.service && sudo cat /etc/haproxy/haproxy.cfg | grep -E 'server (cp|web)-'
```

Browser verification on `https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/`:

1. Ten products load from the self-hosted API (no product-load error).
2. Add two items to the cart, enter an email, and check out; the receipt shows a paid order and a `mock_<order-id>` payment reference.
3. Stock badges update and the cart clears.
4. Optional: open DevTools -> Network and confirm API requests go to `https://api.<eip>.sslip.io`, not the Pages host, with a valid certificate and no CORS errors.

Before any load, run the prepared readiness gate and browser acceptance from your laptop. The full sequence, timings, pass criteria and open decisions are in [docs/aws-test-plan.md](aws-test-plan.md); the scripts read the generated outputs/credentials automatically. The fastest path is the one-command orchestrator, which runs the smoke gate, browser acceptance, watcher, node-scale k6 and scale-in wait in order and writes logs and JSON evidence under `infra/aws/generated/live-test-<timestamp>/`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File infra/qa/aws-live-run.ps1
```

The individual stages can also be run manually:

```powershell
node infra/qa/aws-smoke.mjs --wait 480        # read-only gate; waits for backend, Prometheus and Pages config
node infra/qa/aws-browser-check.mjs           # live Pages storefront checkout + /ops/ dashboard with Basic Auth
```

`aws-smoke.mjs` fails unless the public routes stay public, `/ops/` and `/api/ops/*` return 401 without credentials and 200 with them, the React SPA bundles are served, the overview reports the expected pools/types/placement/HPAs, Prometheus returns app samples, pod logs stream for all three services, CORS allows the Pages origin, and the Pages artifact uses the new API base with `/ops/` redirecting to the API origin. Run `node infra/qa/aws-smoke.mjs --skip-pages --wait 0` after traffic for a fast telemetry-only recheck.

Node (EC2) scale-out load test from your laptop (AWS only; no checkout traffic, so stock is untouched). Start the watcher in one terminal first; it records the autoscaling timeline and writes JSON evidence under `infra/aws/generated/`:

```powershell
node infra/qa/aws-watch.mjs --duration 900
```

```powershell
$API = ((Get-Content .\infra\aws\generated\aws-outputs.env | Select-String '^\s*(?:export\s+)?API_BASE_URL=').Line -split '=', 2)[1].Trim().Trim([char]34).Trim([char]39).TrimEnd('/')
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -BaseUrl $API -Mode products -PeakVus 160 -ThinkTimeMs 50 -HoldSeconds 360 -CheckoutRate 0
```

`-HoldSeconds 360` holds peak load for 6 minutes instead of the 75-second default. That matters on AWS: with `minReplicas: 2` both baseline pods already sit on the first VPS, so the next HPA step is 2 -> 3 (or 2 -> 4), and the extra pod stays Pending until Cluster Autoscaler adds a VPS, which still has to launch, boot, join and become Ready. A 75-second hold could end before that node and the pending pod are Running. `-Mode products` hits `GET /api/products`, so it exercises gateway and inventory, not payments. **160 VUs is the regression profile**, not a capacity test: the 20:23 run on 2026-12-17 produced 836.4 req/s average (1,188 req/s peak) with 5 failed requests after the `DB_POOL_MAX` cap; the 08:43 cached run on 2026-12-18 produced 1,005.8 req/s average (about 1.3k peak) and steady p95 below 50 ms. A cached 240 VU run at 22:07 reached 1,246.2 req/s average and 1,811.9 req/s 1m Prometheus max. Use `-PeakVus 240 -ThinkTimeMs 50 -HoldSeconds 360` (already measured) or `-PeakVus 320` for the remaining capacity point, one run at a time, and record throughput, RDS connections/CPU and per-VPS CPU/requests. To exercise the payments HPA/pool you would need real checkout traffic; that is optional and consumes stock, so it is deferred by default (see the test plan; `-Mode checkout -CheckoutRate 0.5 -CheckoutDuration 60s` is the cautious attempt).

While it runs, watch on the manager (workload commands use the workload kubeconfig; CAPI/autoscaler commands use the manager's default kubeconfig, as shown in section 5). **Expected with HPA `minReplicas: 2`:** the watcher starts at `HPA gateway/inventory/payments replicas 2/2`, with two pods on each service's first VPS. When average CPU stays above the 60% target, HPA asks for a 3rd replica (possibly 4 directly): `HPA <service> replicas 2/2 -> 2/3`; the extra pod stays Pending (`FailedScheduling ... Insufficient cpu`), the watcher records `EVENT [TriggeredScaleUp]` on it, then `NODE + <pool> ...` when the new `t3.micro` joins, and the pod becomes Ready. The 08:43 run on 2026-12-18 (before min 2 and pre-pull) is the latest cold-start reference: gateway HPA 1->2 at 08:44:44 (Ready 08:44:55), 2->3 at 08:44:58, `TriggeredScaleUp` 08:45:22, `NODE +` 08:45:50, pods scheduled 08:46:17, image pull 08:46:28 to 08:48:08 (1m40s including waiting; actual pull 810ms), 4/4 Ready at 08:48:16/18; inventory 3rd Ready 08:47:03 but HPA requested the 4th only at 08:48:44 (Ready 08:48:56); k6 ended about 08:50:54. Node launch/join was fast (about 28s from `TriggeredScaleUp` to `NODE +`); image pull and HPA sequencing were the delays. After the CAPI template update, new workers start their service image pull while kubeadm joins, so expect a shorter wait; if the pre-pull unit fails, the kubelet pulls normally. The earlier 19:05 run on 2026-12-17 (HPA baseline 1, no pre-pull) followed the same CA flow: gateway 2->4 at 19:06:43 and inventory 2->3 at 19:06:58 went Pending; `TriggeredScaleUp` at 19:07:06 and 19:07:24; `NODE +` for `.65` at 19:07:36 and `.47` at 19:07:55; all 4 gateway pods Ready at 19:08:35 and inventory at 19:09:24 (see [aws-test-plan.md](aws-test-plan.md) for that timeline). After the run, HPAs return to 2/2 and Cluster Autoscaler drains the extra node(s); the 19:05 watcher window ended while the last gateway node was draining, and a post-watcher kubectl check at 19:27 confirmed the 5-node baseline with CAPI MachineDeployments at 1/1/1. The watcher prints `HPA`, `EVENT [TriggeredScaleUp]`, `NODE +`, `PODS`, `POD +`, `NODE -` and Kubernetes event lines as they happen; the JSON file is the evidence. A run that only reaches HPA 2/2 stays on 1 VPS per service by design and does not exercise Cluster Autoscaler; raise `-PeakVus` (for example 240 or higher) or lower `-ThinkTimeMs` and rerun. If no HPA change appears after about 2 minutes at peak, raise `-PeakVus` or lower `-ThinkTimeMs` and repeat one run at a time. If a 3rd pod is Pending but no `NODE +` appears after about 2 to 3 minutes, inspect `TriggeredScaleUp` and Cluster Autoscaler logs (section 5); if a pod stays Pending after a node joins, check the node's `ecommerce.microservice` label and capacity annotations. `kubectl get pods -o wide` should show each service's pods spread over at most 2 nodes labelled for that pool, never more than 2 app pods per node. Workers go 4 -> 5, 6 or 7 depending on how many pools were pushed; only pools whose pods went Pending grow.

**Pool-cap and cached-catalog checks (verified in the 20:23 and 08:43 runs; record again after the min 2/pre-pull deploy):**

- k6 summary: record failed requests/checks and HTTP 502s. `http_req_failed < 10%` is a loose threshold, so exit 0 alone is not a pass. The 20:23 run after the cap had 5 failed requests (0.0014%) with gateway 5xx 0 and inventory gRPC errors 0; the 08:43 cached run had 6 failed requests (12 failed checks) out of 442,898.
- CloudWatch RDS: `DatabaseConnections` maximum <= 60 (about 40 with 8 loaded pods at `DB_POOL_MAX=5`), below `max_connections=79` and the ~76 usable; record RDS CPU too. Verified in the 20:23 run: max 40 connections, RDS CPU 37.6% (pre-fix 19:05: 80 and 68.5%).
- Per-VPS throughput and CPU: combine k6 overall/peak RPS with CloudWatch EC2 CPU or `kubectl top nodes`, and join pod placement from `watch.json` snapshots with Prometheus per-pod request/gRPC rates. References: 19:05 pre-fix gateway pods about 300-342 req/s each and inventory gRPC about 313 calls/s per pod; 20:23 post-cap 836.4 req/s average, 1,188 peak; 22:07 240 VU cached 1,246.2 req/s average, Prometheus 1m max 1,811.9; 08:43 160 VU cached 1,005.8 req/s average, about 1.3k peak, steady p95 below 50 ms after scale-out.
- Scale-out evidence: with baseline 2/2, look for HPA 2->3 or 2->4, `FailedScheduling ... Insufficient cpu`, `EVENT [TriggeredScaleUp]` in `watch.log` on the Pending pod, `NODE +` for the new VPS (the definitive proof), and 4/4 Ready pods per service (2 per VPS). For the cold-start retest run the 160 VU profile (expect a shorter Pending -> Ready wait with pre-pull), then optionally `-PeakVus 240` (already measured at 22:07) and `-PeakVus 320` (not yet run).

## 9. One-command lifecycle: `aws-down.sh` and `aws-up.sh`

Two scripts wrap the full lifecycle so you can stop all AWS charges with one command and recreate the stack later. Run them from the repo root in Git Bash (or bash on Linux/macOS) with `AWS_PROFILE` and `AWS_REGION` set. Both read only `infra/aws/terraform/terraform.tfvars` and `infra/aws/generated/aws-outputs.env`; they never read `.env` or `*.pem` files.

```bash
cd ~/Desktop/Dev/ecommerce-aws-gcp-azure
export AWS_PROFILE=ecommerce
export AWS_REGION=ap-southeast-1

# Turn everything OFF: deletes the CAPI workload cluster and its 4 EC2 nodes, the CAPA
# CloudFormation stack, then terraform destroy (manager, RDS, EIP, VPC, SGs, IAM, budget).
bash infra/aws/scripts/aws-down.sh          # prompts: type yes
bash infra/aws/scripts/aws-down.sh --yes    # non-interactive

# Bring everything back UP and redeploy (~45-60 minutes):
bash infra/aws/scripts/aws-up.sh            # prompts: type yes
bash infra/aws/scripts/aws-up.sh --yes      # non-interactive
```

What `aws-down.sh` does, in order:

1. Checks `aws`, `ssh`, Terraform state and outputs; prints the AWS identity. Prompts unless `--yes`.
2. SSHes to the manager and deletes the CAPI `Cluster ecommerce-workload` in namespace `capi`, waiting until CAPI Machines/AWSMachines and the four workload EC2 instances are gone. If the manager is unreachable or CAPI deletion stalls, it falls back to terminating only EC2 instances tagged `sigs.k8s.io/cluster-api-provider-aws/cluster/ecommerce-workload=owned`; the manager is never touched.
3. Deletes the CAPA bootstrap CloudFormation stack `cluster-api-provider-aws-sigs-k8s-io` (skip with `--keep-capa-iam`).
4. Runs `terraform destroy -auto-approve`: manager EC2, EIP, RDS (skip final snapshot, deletion protection off), security groups, IAM role/profile, VPC, key pair import, and the Budget. CloudFront is not part of the stack.
5. Verifies no EC2 instances, EBS volumes, EIPs, RDS instance, VPC, or CAPA CloudFormation stack remain.
6. Cleans stale local files under `infra/aws/generated/` (outputs env, kubeconfig, RDS app credentials, rendered manifests, caches, `aws-up.state`) and `tfplan`; keeps Terraform state, `.terraform/`, and logs.

`aws-down.sh` is idempotent: re-run it if a step failed or timed out. RDS data is **not** preserved across teardown (fresh seeded catalog on the next up). Your GitHub Pages site and GHCR images remain; `API_BASE_URL` is left pointing at the old hostname until the next `aws-up.sh`.

What `aws-up.sh` does, in order (each step is recorded in `infra/aws/generated/aws-up.state`, with logs under `infra/aws/generated/logs/`):

1. `terraform`: `terraform init` + `terraform apply -auto-approve` (refuses to start if `budget_alert_email` is missing or `enable_budget = false` unless `--allow-no-budget`; warns if the budget limit is below the ~$150-155/month baseline estimate (about $190-195 fully scaled out)).
2. `wait-manager`: waits for SSH, cloud-init, bootstrap completion, K3s Ready, HAProxy + trusted Let's Encrypt TLS on `127.0.0.1:443`, and `API_HOSTNAME` DNS resolving to the manager EIP.
3. `sync-repo`: clones or fast-forwards the repo on the manager at `~/ecommerce-aws-gcp-azure`, copies `aws-outputs.env`, and stages `GHCR_TOKEN` over SSH stdin only if you exported it (removed after deploy, never logged).
4. `preflight`, `install-capi-tools`, `render-cluster`, `apply-cluster`, `install-addons`, `init-rds`, `deploy-app`: the same steps as sections 5-6.
5. `pages`: sets the GitHub repository variable `API_BASE_URL` to the new `terraform output -raw api_base_url` and triggers `frontend-pages.yml` on `main` (skip with `--skip-pages`).

Useful options:

- `bash infra/aws/scripts/aws-up.sh --resume --yes`: continue after a failure from the step after the last completed one. The script prints this exact command with the failed step and log path.
- `bash infra/aws/scripts/aws-up.sh --from deploy-app --yes`: re-run one step (for example `pages` after changing only the API URL, or `deploy-app` after rebuilding images).
- `--skip-pages`: skip the GitHub variable/workflow step (for example if `gh` is not logged in). Set `API_BASE_URL` manually later.
- `--without-cluster-autoscaler`: skip the default Cluster Autoscaler install (HPA-only pod scaling, no EC2 worker scale-out). `--with-cluster-autoscaler` is still accepted for compatibility.
- `--allow-no-budget`: allow starting without an email/budget guard (not recommended; Let's Encrypt still needs a contact email).
- Private GHCR packages: `export GHCR_TOKEN='<PAT with read:packages>'` (and optionally `GHCR_USERNAME`) before `aws-up.sh`.

Caveats:

- Because the default API hostname derives from the Elastic IP, a full teardown/recreate can assign a different EIP and therefore a different `api.<eip>.sslip.io` hostname. `aws-up.sh` updates `API_BASE_URL` and reruns Pages automatically. Use a custom `api_hostname` if you need a stable URL.
- `aws-down.sh` destroys RDS without a final snapshot, so application data resets on each up/down cycle.
- `aws-down.sh` was run successfully against the live account on 2026-12-17: it deleted the CAPI cluster, CAPA CloudFormation stack, and Terraform baseline, verified no EC2/EBS/EIP/RDS/ELB/VPC/CloudFront/budget leftovers, and cleaned local generated files. `aws-up.sh` has not been exercised live end to end yet; if a real-world AWS detail differs (timing, tag filters, SSH path handling), the scripts stop with a diagnostic and the exact resume command.
- A GitHub repository that is private needs the manager to have access to clone; either make the repository public, clone it once on the manager manually, or set `REPO_URL` to a clone URL the manager can read.

## 10. Teardown and cost control

The recommended way to stop all AWS charges is `bash infra/aws/scripts/aws-down.sh` (section 9). It handles the order that matters: the CAPI-created EC2 instances are outside Terraform state, so delete the workload cluster first, then the CAPA CloudFormation stack, then `terraform destroy`.

If you prefer to tear down by hand:

1. **Delete the workload cluster from the manager:**

```bash
kubectl delete cluster ecommerce-workload -n capi
kubectl -n capi get cluster,machines,awsmachines
```

Wait until all Machines, AWSMachines and workload instances are gone. CAPI/CAPA terminates the EC2 instances and their EBS volumes.

2. **Delete the CAPA bootstrap CloudFormation stack** (from the manager or laptop):

```bash
# on the manager, before destroying Terraform:
clusterawsadm bootstrap iam delete-cloudformation-stack --region ap-southeast-1
# or from the laptop:
aws cloudformation delete-stack --region ap-southeast-1 --stack-name cluster-api-provider-aws-sigs-k8s-io
aws cloudformation wait stack-delete-complete --region ap-southeast-1 --stack-name cluster-api-provider-aws-sigs-k8s-io
```

3. **Destroy the Terraform baseline from your laptop:**

```bash
cd ~/Desktop/Dev/ecommerce-aws-gcp-azure/infra/aws/terraform
terraform destroy
```

This deletes manager EC2, EIP, RDS (skip final snapshot, deletion protection off), security groups, IAM role/profile, VPC, and the Budget. RDS and VPC deletion can take several minutes.

4. **Verify there are no leftovers:**

```bash
aws ec2 describe-instances --filters Name=instance-state-name,Values=pending,running,stopping,stopped --query 'Reservations[].Instances[].InstanceId' --output table
aws ec2 describe-addresses --query 'Addresses[].{IP:PublicIp,AllocationId:AllocationId}' --output table
aws rds describe-db-instances --query 'DBInstances[].DBInstanceIdentifier' --output table
aws cloudformation describe-stacks --query 'Stacks[].StackName' --output table
aws budgets describe-budgets --account-id 300053505080 --query 'Budgets[].BudgetName' --output table
```

5. Remove local artifacts you no longer need: `infra/aws/generated/` (kubeconfigs, app passwords, logs, caches), `terraform.tfstate*`, `tfplan`, and `.terraform/`. They are gitignored. Keep `terraform.tfvars` out of Git too. The EC2 key pair is free to keep. GHCR packages, GitHub Pages, and the GitHub repository are free; delete the packages in GitHub if you want them removed.

Stopping EC2 instances is **not** a full pause: stopped instances still bill EBS, RDS still bills storage, and Elastic IPs/public IPv4 addresses keep billing while allocated; RDS restarts automatically after 7 days stopped. Full teardown is the only reliable way to stop the meter. The `$100` Budget is an alert, not a hard spending cap.

## 11. Troubleshooting

| Symptom | What to check |
| --- | --- |
| `terraform apply` says `The specified instance type is not eligible for Free Tier` | AWS Free plan only allows Free Tier eligible types. Keep `manager_instance_type = "t4g.small"` (default) and CAPI `t3.small`/`t3.micro`; `t4g.medium` and `t3.medium` require a Paid plan. |
| CAPI Machines stay `Provisioning`/`Pending`; CAPA logs `failed to find ami ... ownerID 819546954734` | CAPA's Ubuntu 24.04 AMIs are x86_64 only. Use x86_64 `t3.micro` workers / `t3.small` control plane (current defaults) and `preflight.sh` will confirm an x86_64 AMI; `t4g` nodes need a custom/Canonical arm64 AMI plus a kubeadm install step. |
| CAPA logs `failed to run controlplane, APIServer ELB not available` or `unknown load balancer type "disabled"` | CAPA's kubeadm control plane needs an API-server ELB; `loadBalancerType: disabled` only works with externally managed control planes. Keep the template's `loadBalancerType: classic` + `scheme: internal` and do not hardcode `controlPlaneEndpoint`; CAPA writes the ELB DNS and CAPI syncs it. |
| kubeadm init fails on the control plane with `running with swap on is not supported` | Kubelet defaults to `failSwapOn=true`. Do not add a swapfile to the CAPA Ubuntu nodes (the template has none); if you need swap on 2 GB nodes, patch kubelet configuration to set `failSwapOn: false` and use cgroup v2. |
| EC2 rejects a security group rule description (`Invalid rule description`) | Descriptions may only use `a-zA-Z0-9. _-:/()#,@[]+=&;{}!$*` (no apostrophes or angle brackets). Current code sanitizes them; if you edited descriptions, remove those characters. |
| `terraform plan` cannot find the key pair | Run `aws ec2 describe-key-pairs --region ap-southeast-1`. Either set `ssh_key_name`/`create_key_pair = true` with `ssh_public_key_path`, or reuse the existing name with `create_key_pair = false`. |
| SSH to the manager times out or is refused | `admin_cidr` must be your current public IP `/32` (`curl -s https://checkip.amazonaws.com`). Update `terraform.tfvars` and run `terraform apply`; the manager SG allows 22 and 6443 only from it. |
| SSH says `Permission denied (publickey)` for the scripts | The key has a passphrase only the terminal agent knows. Remove it (`ssh-keygen -p -f ~/.ssh/ecommerce-aws -N ""`) or run in a shell with `ssh-agent` loaded, with the matching AWS key pair. |
| `ssh-keygen -p` says `Saving key failed: Permission denied` | The key file ACL is read-only. From PowerShell: `icacls "$env:USERPROFILE\.ssh\ecommerce-aws" /grant:r "$env:USERNAME:F"`, then retry. |
| Manager bootstrap failed or cloud-init took long | Read `/var/log/ecommerce-bootstrap.log` and `/var/log/cloud-init-output.log`; rerun `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh` (idempotent). K3s uses port 6444 for its own API so HAProxy can own 6443 and 80. |
| HTTPS serves the self-signed certificate (`issuer=CN = api...`) after certbot said success | `certbot certonly` does not run global renewal hooks on initial issuance; the current bootstrap calls the deploy hook explicitly. Recovery: `sudo RENEWED_LINEAGE=/etc/letsencrypt/live/$HOST /etc/letsencrypt/renewal-hooks/deploy/haproxy-api-cert.sh && sudo systemctl reload haproxy`. Check `sudo tail -40 /var/log/letsencrypt/letsencrypt.log`. |
| certbot provisioning failed (DNS, port 80, rate limit) | Confirm `API_HOSTNAME` resolves to `MANAGER_PUBLIC_IP` (`getent ahostsv4 $API_HOSTNAME`), port 80 is open to the internet from the manager SG, and `curl -sI http://$API_HOSTNAME/` hits the manager. Check `/var/log/letsencrypt/letsencrypt.log`; fix and rerun bootstrap (`certbot.timer` retries renewals twice daily). |
| `preflight.sh` says no CAPA AMI for `v1.35.7` | Re-render with a supported patch: `KUBERNETES_VERSION=v1.35.x bash infra/aws/capi/render-cluster.sh`, then apply again. |
| `install-capi-tools.sh` fails version check | clusterctl prints `v1.15.0` and clusterawsadm prints `2.13.1`; the script compares both without the `v`. Pull the latest `main`. |
| CloudFormation bootstrap stack fails | Check Events in the AWS console for `cluster-api-provider-aws-sigs-k8s-io`; the manager instance role has AdministratorAccess. Re-run `bash infra/aws/scripts/install-capi-tools.sh`. |
| `https://<api>/healthz` returns 502/503 | Expected before the workload cluster and gateway exist. After `deploy-app.sh`, verify HAProxy `:443`, backend servers in `/etc/haproxy/haproxy.cfg`, NGF and gateway pods, migration Jobs, and run `sudo systemctl start haproxy-sync.service`. |
| Workload nodes stay NotReady or Machines not Running | Check Calico and AWS CCM: `kubectl -n kube-system get pods -l k8s-app=calico-node` and `-l k8s-app=aws-cloud-controller-manager`; check providerIDs on Nodes; inspect `kubectl -n capa-system logs deploy/capa-controller-manager --tail=80`. |
| CAPA controllers cannot call AWS | Manager instance profile must exist and IMDS hop limit must be 2. Check `aws sts get-caller-identity` on the manager and `kubectl -n capa-system logs`. |
| `init-rds.sh` cannot connect to RDS | Run `preflight.sh`; the RDS SG must allow 5432 from manager and workload SGs; RDS must be in the same VPC. Check `aws secretsmanager get-secret-value --secret-id $RDS_MASTER_SECRET_ARN --query SecretString --output text | jq 'keys'`. |
| Pods fail with `401 Unauthorized` pulling GHCR | Make the three packages public, or export `GHCR_TOKEN` / `GHCR_USERNAME` and rerun `deploy-app.sh`. Check with `docker manifest inspect ghcr.io/davidk4leido5/ecommerce-gateway:latest` after `docker logout ghcr.io`. |
| Pages loads but product list errors | Set the `API_BASE_URL` repository variable to `terraform output -raw api_base_url` (no trailing slash) and rerun `frontend-pages.yml`. Confirm gateway `CORS_ORIGINS` is `https://davidk4leido5.github.io`; check browser DevTools Network/Console for TLS or CORS errors. |
| `/ops` or `/api/ops/*` returns 401 / browser keeps prompting | HAProxy basic auth is working: use the generated credentials. On the manager they are in `/etc/haproxy/ops-basic-auth.env` (sudo cat); after `aws-up.sh` they are in `infra/aws/generated/ops-basic-auth.txt`. If the local file is missing on a resumed run, run `aws-up.sh --from wait-manager --yes` or copy manually. The realm is `Northstar Ops`; storefront routes should not prompt. |
| `/ops` loads but shows `Kubernetes API unavailable` (503) | Check `ops-rbac.yaml` was applied with the overlay, the gateway pod is Running, and RBAC: `kubectl --kubeconfig ... auth can-i list pods --as=system:serviceaccount:ecommerce:default -n ecommerce` and `... auth can-i get pods/log ...`. Check gateway logs. |
| `/ops` metrics charts show `Prometheus data unavailable` | Check `kubectl --kubeconfig ... -n observability get pods,svc` and `kubectl --kubeconfig ... -n observability logs deployment/prometheus --tail=80`. Confirm gateway env `PROMETHEUS_URL=http://prometheus.observability.svc.cluster.local:9090`. If you changed the Prometheus ConfigMap, restart Prometheus or POST `/-/reload`. Until the first samples arrive, charts are empty; generate a little traffic. |
| Ops logs are empty or sparse | Only current Running/Ready pods are read via the Kubernetes API; logs disappear when pods terminate on scale-in. Gateway access lines are sampled (about max 5/sec plus 5xx). Inventory/payments log mostly at startup/errors; check `kubectl --kubeconfig ... -n ecommerce logs deploy/<service> --tail=50`. |
| Platform node memory pressure / Prometheus or NGF evicted | The platform `t3.small` (2 GiB) runs NGF, CoreDNS, metrics-server and Prometheus. Check `kubectl --kubeconfig ... top node` and `kubectl --kubeconfig ... -n observability describe pod -l app.kubernetes.io/name=prometheus`. Lower Prometheus limit/retention or `--storage.tsdb.retention.size` in `prometheus.yaml`, or move monitoring to a dedicated node later. |
| `/api/products` returns HTTP 502 under load | Check CloudWatch `DatabaseConnections` against `db.t4g.micro` `max_connections=79` (about 76 usable after 3 superuser-reserved). With 8 loaded pods, the old `DB_POOL_MAX=10` default allowed 80 connections and caused 1,719 HTTP 502s in the 19:05 run. The default is now 5 (40 at 8 loaded pods, 60 at the 12-pod HPA maximum); keep `active app pods x DB_POOL_MAX <= 60` and redeploy all three services. |
| Pods fail startup with `DB_POOL_MAX must be a positive integer` | Set `DB_POOL_MAX` to a positive integer, or leave it unset/blank for the default 5. Invalid values fail startup of gateway, inventory and payments. Fix the env value in the Deployment or overlay and rerun the rollout. |
| GitHub Pages workflow fails on pnpm/Vite | Ensure the workflow ran after `apps/ecommerce-web` and lockfile changes; it runs `pnpm install --frozen-lockfile` then `pnpm --filter @ecommerce/web build` and `node scripts/build-pages.mjs --out _site`. Locally reproduce with `pnpm --filter @ecommerce/web build && node scripts/build-pages.mjs --out _site`. |
| CORS error in browser | The CORS origin is scheme + host only, no path (`https://davidk4leido5.github.io`). Verify with the `OPTIONS` curl in section 8. |
| `aws-down.sh` says instances are still terminating | CAPA can take a few minutes to delete nodes. Re-run `bash infra/aws/scripts/aws-down.sh --yes`; it skips already-deleted resources and continues from Terraform destroy. |
| Terraform destroy fails on VPC dependencies | Delete the CAPI workload cluster first and wait for EC2/EBS/ENIs to disappear; RDS and security groups may still be deleting. Rerun `terraform destroy`. |
| `aws-down.sh` finishes with `WARN: residual: CloudFront distribution (legacy): None` | False positive fixed in the current script: AWS CLI `--output text` prints the literal `None` for an empty CloudFront list and older script versions treated it as a distribution. Update to the latest `main`; verify the account is clean with the commands in section 10. The warning did not indicate a leftover AWS resource. |
| Terraform state lost or resources orphaned | State is local (`terraform.tfstate`); do not delete it while resources exist. Orphaned manual resources can be imported or deleted with the CLI. |

## 12. Learning notes

- **Terraform** files are split by concern in `infra/aws/terraform`: `vpc.tf`, `security-groups.tf`, `iam.tf`, `manager.tf`, `rds.tf`, `budget.tf`, `outputs.tf`. Read `templates/user-data.yaml.tftpl`, `files/bootstrap.sh`, and `files/haproxy.cfg.tmpl` to see how the manager bootstraps K3s, certbot, and HAProxy.
- **CAPI/CAPA** manifests are in `infra/aws/capi/templates/cluster.yaml.tpl`; the `capi` namespace objects are the Cluster, AWSCluster, KubeadmControlPlane, MachineDeployments, and KubeadmConfigTemplates. `clusterctl describe cluster ecommerce-workload -n capi` is a good live view.
- **HAProxy sync** is a systemd timer on the manager that reads CAPI Machines every 10 seconds and rewrites `/etc/haproxy/haproxy.cfg`: `:443` terminates TLS, enforces basic auth on `/ops*` and `/api/ops*`, and forwards to all workload nodes on `:30080`; `:6443` passthrough goes to the control plane; `:80` serves ACME and redirects. It is the glue between the static Elastic IP and dynamic workload nodes. The ops credentials come from `/etc/haproxy/ops-basic-auth.env`, generated once by bootstrap.
- **RDS** is private, encrypted, and uses Secrets Manager for the master password; app users and databases are created by `init-rds.sh` and app passwords live only in the gitignored `infra/aws/generated/` directory and Kubernetes Secrets. The `psql` package on the manager is only the client. App `DATABASE_URL` values use `sslmode=no-verify` because Node's `pg` driver (v9) treats `sslmode=require` as `verify-full` and the RDS CA is not in Node's trust store; the connection is still TLS-encrypted, just without CA verification. For production, mount the Amazon RDS CA bundle and use `verify-full`.
- **GitHub Actions** has three workflows: `ci.yml` (typecheck/test/build, including the React app and gateway ops API), `images.yml` (GHCR images; the gateway image builds and serves the React SPA), and `frontend-pages.yml` (pnpm install, build `@ecommerce/web`, assemble the React Pages artifact with `scripts/build-pages.mjs`, deploy to Pages).
- **Lifecycle scripts:** `infra/aws/scripts/aws-down.sh`, `aws-up.sh`, and `lifecycle-lib.sh`; read their headers (`--help`) for the step list, state file, and resume behavior.

## 13. Known limitations

- Manager IAM role uses `AdministratorAccess` for the demo so CAPA and `clusterawsadm` can create resources. For production, scope IAM down and use a remote Terraform backend with encryption and locking.
- Single control-plane node; no HA. RDS is Single-AZ. Workload nodes have public IPs (cost included in the estimate). The manager is the single public entry point; if it fails, the workload cluster keeps running but the public API is down until the manager is restored.
- The manager is arm64 (`t4g.small`, Canonical Ubuntu) while the workload nodes are x86_64 (control plane `t3.small`, three `t3.micro` service micro VPS and one `t3.small` platform node, CAPA Ubuntu) because CAPA publishes its Ubuntu 24.04 AMIs for x86_64 only. The control plane is a 2 GB instance without swap, which is tight for production but adequate for this demo. Up to two app pods per micro VPS (2 x 750m CPU requests, 128Mi memory requests each) fit the 1 GiB service nodes alongside Calico and kube-proxy; the platform node is 2 GiB because it carries NGF traffic, CoreDNS, metrics-server and Prometheus. The workload API server sits behind one internal classic ELB created by CAPA (outside Terraform state); the public entry point remains the manager HAProxy.
- No CDN, WAF, or caching in front of the API. Let's Encrypt certificates renew via `certbot.timer`; there is no expiry monitoring, so check `openssl x509 ... -enddate` or `sudo certbot certificates` occasionally. A custom domain is more durable than the default `sslip.io` hostname (which depends on a third-party wildcard DNS service and the manager EIP).
- CAPA v2.13.1 uses the CAPI v1beta1 provider contract. CAPI v1.15 still serves those APIs, but CAPI v1.16 removes them; upgrade CAPA and move manifests to v1beta2 before upgrading CAPI.
- AWS observability is intentionally lightweight (Option B): one Prometheus pod on the platform node scrapes app `/metrics`, logs stream live from the Kubernetes API, and the React `/ops` dashboard reads the gateway's read-only `/api/ops/*` endpoints. There is no Loki, no Grafana, no alerting rules and no historical log store on AWS; the local kube-prometheus-stack in `infra/observability` remains for Docker Desktop. The platform node (2 GiB) now shares NGF, CoreDNS, metrics-server and Prometheus, so watch its memory under load. HAProxy basic auth protects `/ops*` and `/api/ops*`; credentials live in gitignored `infra/aws/generated/ops-basic-auth.txt` after `aws-up.sh` and root-only `/etc/haproxy/ops-basic-auth.env` on the manager.
- Cluster Autoscaler is installed by default (open-source `kubernetes/autoscaler` on the manager, not an AWS-managed service) and scales CAPI MachineDeployments for the three service pools between 1 and 2 nodes each (`gateway-md`, `inventory-md`, `payments-md`; 3 -> 6 service `t3.micro` VPS, plus 1 `t3.small` platform node). Each service pod requests 750m CPU (limit 1500m), so 2 pods fit on the first VPS (2 x 750m = 1500m) and a 3rd replica stays Pending and triggers Cluster Autoscaler to add the second node; there is no required anti-affinity, and `payments-hpa.yaml` gives payments its own CPU HPA (max 4 like gateway/inventory). Both the earlier one-pod-per-VPS path and the two-pods-per-VPS layout, including CAPA adding/terminating EC2 workers from Pending pods, were exercised live on 2026-12-17 (gateway and inventory). Workers created after the CAPI template update also pre-pull their service image in the background during kubeadm join (gateway/inventory/payments only; failures harmless; no warm spare). The `DB_POOL_MAX` cap was verified live in the 20:23 run and the catalog cache in the 08:43 run on 2026-12-18; the HPA min 2 baseline and worker pre-pull await a live retest, as do the payments HPA under checkout load and 320 VUs.
- GHCR packages must be public or pulled with a token. CloudFront is not used. The AWS workload does not use EBS PVCs; RDS is external. If you add stateful workloads, install the AWS EBS CSI driver.
- The local Terraform state contains resource metadata and the RDS secret ARN, not the RDS password. Protect it and consider an S3 backend for teams.
- `aws-down.sh` and all AWS assets were exercised against a live AWS account on 2026-12-17 (teardown verified clean); the Cluster Autoscaler node scale-out path was exercised live for gateway and inventory, and the pool-cap and cached-catalog runs followed on 2026-12-17 and 2026-12-18. `aws-up.sh` has not been exercised live end to end yet; iterate on any live-only detail. HPA min 2 and worker pre-pull, the payments HPA under checkout load and 320 VUs are still unverified live.
