# AWS Deployment Guide

This guide takes the ecommerce showcase from the local Docker Desktop stack to a self-hosted AWS deployment:

- **Storefront (frontend):** static site on GitHub Pages, deployed by GitHub Actions.
- **API:** CloudFront HTTPS endpoint -> manager HAProxy -> NGINX Gateway Fabric on a CAPI/CAPA workload cluster.
- **Microservices:** `gateway`, `inventory`, and `payments` on a self-hosted kubeadm cluster created with Cluster API (CAPI) and Cluster API Provider AWS (CAPA).
- **Database:** Amazon RDS for PostgreSQL in private subnets, with the master password managed in Secrets Manager.
- **Images:** built and published to GHCR by GitHub Actions (`ghcr.io/davidk4leido5/ecommerce-*:latest`).

You run every AWS step yourself from the CLI. The repository provides Terraform, CAPI/CAPA manifests, bootstrap scripts, and GitHub Actions workflows. Only two things happen outside the CLI/Terraform workflow: creating the IAM access key (bootstrap credential) and toggling GHCR package visibility in GitHub.

Deep-dive references:

- [infra/aws/terraform/README.md](../infra/aws/terraform/README.md): resources, security groups, cost, state, troubleshooting.
- [infra/aws/capi/README.md](../infra/aws/capi/README.md): CAPI/CAPA versions, add-ons, run order, risks.
- [infra/aws/addons/README.md](../infra/aws/addons/README.md): NGF and Cluster Autoscaler add-on details.
- [README.md](../README.md): local stack, tests, architecture overview.

## 1. Architecture

```text
GitHub Actions: images.yml ---> GHCR ecommerce-{gateway,inventory,payments}:latest
GitHub Actions: frontend-pages.yml ---> GitHub Pages (https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/)

Browser (GitHub Pages, HTTPS)
   |  fetch API_BASE_URL + /api/...  (CORS_ORIGINS = GitHub Pages origin)
   v
CloudFront HTTPS endpoint (default *.cloudfront.net certificate, no caching)
   |  HTTP :80 to manager EIP public DNS
   v
Manager EC2 (t4g.medium, Ubuntu 24.04 arm64, Elastic IP, K3s v1.36.8+k3s1)
   - HAProxy :80   -> all workload nodes :30080 (NGF NodePort)
   - HAProxy :6443 -> workload control plane :6443 (TLS passthrough)
   - K3s API on 127.0.0.1:6444, CAPI v1.15.0 + CAPA v2.13.1 controllers
   - clusterctl / clusterawsadm / helm / aws CLI / psql installed on first boot
   - CAPI objects live in namespace 'capi'
   |  CAPI/CAPA creates and manages EC2 instances; no AWS load balancer
   v
Workload cluster ecommerce-workload (Kubernetes v1.35.7, Ubuntu 24.04 arm64 AMIs)
   - 1 control plane  t4g.medium  (kubeadm)
   - gateway-md       t4g.small   min 1, max 2
   - inventory-md     t4g.small   min 1, max 3
   - payments-md      t4g.small   min 1, max 1
   - Calico CNI, AWS CCM (ClusterResourceSet), Gateway API v1.7.0,
     NGINX Gateway Fabric 2.9.2, metrics-server, optional Cluster Autoscaler
   - namespace ecommerce: Deployments, HPAs, migration Jobs, Gateway + HTTPRoute
   |  sslmode=require, TCP 5432 from the workload security group
   v
Amazon RDS PostgreSQL 17.12 (db.t4g.micro, 20 GB gp3, private DB subnets, Secrets Manager password)
```

Network layout: VPC `10.30.0.0/16`; public subnets `10.30.0.0/24` and `10.30.1.0/24` (manager + workload nodes, public IPs, no NAT); private DB subnets `10.30.10.0/24` and `10.30.11.0/24`. Security groups allow only the traffic described in the Terraform README; no ingress rule uses `0.0.0.0/0`.

How traffic reaches the workload cluster without an AWS load balancer:

- The CAPI control plane endpoint is the manager public DNS name on port 6443. Inside the VPC, the manager and workload nodes map that name to the manager private IP via `/etc/hosts`; on the manager the Elastic IP is also added to loopback. HAProxy owns `:6443` and forwards to the control-plane Machine on `:6443`.
- HAProxy owns `:80` and forwards to every CAPI Machine on `:30080`, the NGF NodePort. CloudFront's origin is the manager EIP public DNS over HTTP/80.
- AWS Cloud Controller Manager is required because kubelets run with `cloud-provider: external`; the CCM sets each Node providerID so CAPI can match Nodes to Machines and untaints them.

## 2. Cost and time

Estimated on-demand cost in `ap-southeast-1` as of December 2026: **about USD 155-160 per month** for the full stack. Main items: manager t4g.medium (~$31), control-plane t4g.medium (~$31), three t4g.small workers (~$46), 110 GB gp3 EBS (~$11), RDS db.t4g.micro + 20 GB (~$21), five public IPv4 addresses (~$18), Secrets Manager (~$0.40), CloudFront (~$0 in the free tier). Prices exclude tax and credits; check the AWS Pricing Calculator.

For a learning session, apply the stack, run the checks and demo, then tear it down the same day; a few hours costs a few dollars. Do not leave the four EC2 instances running overnight. Terraform can create an account-wide AWS Budget (default `$100`, alerts at 80% actual and 100% forecasted) when `budget_alert_email` is set. Treat it as an early warning, not a hard cap, since the full stack exceeds $100/month.

Expected timings: Terraform apply 15-25 minutes (RDS 8-15, CloudFront 3-10, manager boot 3-6); CAPI cluster 10-15 minutes; add-ons and RDS init 5-10 minutes; app deploy 3-5 minutes. Total around 45-60 minutes.

## 3. Before you start

### 3.1 Local tools

```powershell
winget install --id Amazon.AWSCLI -e
winget install --id Hashicorp.Terraform -e
# reopen PowerShell, then:
aws --version
terraform version   # >= 1.9 required; validated with 1.17.3
git --version
ssh -V
gh --version        # optional, for Pages variable/workflow commands
```

### 3.2 IAM access key (console bootstrap)

Terraform needs credentials before it can create anything. Sign in to the AWS console for account `300053505080`. If you are root, create an IAM admin user (for example `ecommerce-terraform`) with `AdministratorAccess` and MFA; otherwise use your IAM admin user. Create an access key under **Security credentials -> Create access key -> Command Line Interface (CLI)**, then:

```powershell
aws configure --profile ecommerce
# access key, secret key, region ap-southeast-1, output json
$env:AWS_PROFILE = "ecommerce"
$env:AWS_REGION  = "ap-southeast-1"
aws sts get-caller-identity
```

Never put access keys in `terraform.tfvars`, `.env`, or the repository. Keep the same `$env:AWS_PROFILE` and `$env:AWS_REGION` in every PowerShell window you use for Terraform. `AdministratorAccess` covers the demo. For production, scope the IAM policy down.

### 3.3 EC2 key pair

Terraform reuses an existing key pair named `ec2-access-key-pair` by default (`create_key_pair = false`). Confirm it exists in `ap-southeast-1`:

```powershell
aws ec2 describe-key-pairs --query "KeyPairs[].KeyName" --output table
```

Keep the private key on your machine, never in the repository. For this project it was moved to `~/.ssh`:

```powershell
Move-Item .\ec2-access-key-pair.pem "$env:USERPROFILE\.ssh\ec2-access-key-pair.pem"
icacls "$env:USERPROFILE\.ssh\ec2-access-key-pair.pem" /inheritance:r /grant:r "$env:USERNAME:R"
```

If you do not have the key pair yet, either create it with `aws ec2 create-key-pair` or let Terraform import a local public key: set `create_key_pair = true` and `ssh_public_key_path = "~/.ssh/ecommerce-aws.pub"` in `terraform.tfvars` after running `ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\ecommerce-aws"`.

### 3.4 Clean up manual resources first

If you created resources by hand while learning (for example an RDS instance named `database-1`, EC2 instances, or security groups), remove them so Terraform owns everything and you do not pay twice.

A console-created `database-1` in the default VPC (for example `172.31.19.109`) is not reachable from the new `10.30.0.0/16` VPC without VPC peering, so this runbook uses the Terraform-managed RDS instance instead. Delete the manual instance:

```powershell
aws rds describe-db-instances `
  --query "DBInstances[].{Id:DBInstanceIdentifier,Status:DBInstanceStatus,Engine:Engine,Class:DBInstanceClass,Public:PubliclyAccessible,Endpoint:Endpoint.Address}" `
  --output table

aws rds delete-db-instance `
  --db-instance-identifier database-1 `
  --skip-final-snapshot `
  --delete-automated-backups
aws rds wait db-instance-deleted --db-instance-identifier database-1
```

If deletion protection blocks it, run `aws rds modify-db-instance --db-instance-identifier database-1 --no-deletion-protection --apply-immediately` first, then delete. Also check for manual EC2 instances:

```powershell
aws ec2 describe-instances --filters Name=instance-state-name,Values=pending,running,stopped `
  --query "Reservations[].Instances[].{Id:InstanceId,Type:InstanceType,State:State.Name,Name:Tags[?Key=='Name']|[0].Value}" `
  --output table
```

The optional `create_rds = false` + `existing_rds_*` variables exist for advanced users who already have an RDS instance reachable from this VPC with a Secrets Manager master secret. Do not use them for a default-VPC instance without VPC peering and security groups first.

### 3.5 Inputs for `terraform.tfvars`

Collect these before the apply:

- Your current public IP in CIDR form (`admin_cidr`). Find it with `curl.exe -s https://checkip.amazonaws.com`; append `/32`.
- The EC2 key pair name (`ssh_key_name`; default `ec2-access-key-pair`).
- A budget alert email (`budget_alert_email`; optional, empty skips the Budget).
- Optionally a different `budget_limit_usd` (default `100`).
- Optional instance sizing overrides (`manager_instance_type`, `rds_instance_class`). The CAPI worker and control-plane sizes live in `infra/aws/capi/templates/cluster.yaml.tpl`.
- Optional `availability_zones` override. By default Terraform selects the region's standard AZs (opt-in-not-required), which excludes Local Zones such as `ap-southeast-1-mnl-1a` because RDS and CAPA AMIs are not guaranteed there. If you want specific AZs, set `availability_zones = ["ap-southeast-1a", "ap-southeast-1b"]`.

## 4. Phase 1: Terraform baseline (run on your laptop)

Run from the repository root. If you cloned fresh, `git pull` first.

```powershell
$env:AWS_PROFILE = "ecommerce"
$env:AWS_REGION  = "ap-southeast-1"
Set-Location infra\aws\terraform
Copy-Item terraform.tfvars.example terraform.tfvars
notepad terraform.tfvars
```

Set at least `admin_cidr`, `ssh_key_name`, `ssh_private_key_path`, and `budget_alert_email`. Example:

```hcl
aws_region           = "ap-southeast-1"
admin_cidr           = "203.0.113.10/32"
ssh_key_name         = "ec2-access-key-pair"
create_key_pair      = false
ssh_private_key_path = "~/.ssh/ec2-access-key-pair.pem"
enable_budget        = true
budget_alert_email   = "you@example.com"
budget_limit_usd     = "100"
```

Initialize, validate, review the plan, and apply:

```powershell
terraform init
terraform fmt -check -recursive
terraform validate
terraform test                 # optional mocked contract tests, no AWS calls
terraform plan -out tfplan
terraform apply tfplan
```

What Terraform creates:

- VPC, internet gateway, two public subnets, two private DB subnets, route tables.
- Three security groups: manager, workload nodes, RDS.
- Manager EC2 (Ubuntu 24.04 arm64), Elastic IP, key pair reference, IAM role/instance profile with `AdministratorAccess` + SSM (demo-only), and cloud-init that installs K3s, Helm, AWS CLI, HAProxy, psql, and the HAProxy sync timer.
- RDS PostgreSQL 17.12 (`ecommerce-workload-pg`) in private subnets, with the master password managed by RDS in Secrets Manager.
- CloudFront distribution for the API on a default `*.cloudfront.net` HTTPS domain.
- Optional AWS Budget.

If the plan fails on the key pair, re-check step 3.3. If AMI lookup fails, set `manager_ami_id` to the current Canonical Ubuntu 24.04 arm64 gp3 AMI for `ap-southeast-1`. If RDS engine version fails, set `rds_engine_version = "17"`.

The apply takes 15-25 minutes. When it finishes, inspect outputs:

```powershell
terraform output
Get-Content ..\generated\aws-outputs.env
$managerIp = terraform output -raw manager_public_ip
$apiUrl    = terraform output -raw cloudfront_api_url
$managerIp
$apiUrl
```

`terraform output` is safe to read locally; `aws-outputs.env` is gitignored and contains no passwords, only the RDS secret ARN. The RDS master password stays in Secrets Manager.

At this point `curl.exe "$apiUrl/healthz"` returns a CloudFront 502/503 because the workload cluster and NGF do not exist yet. That is expected; CloudFront error caching is disabled.

### Optional: check the manager

Wait 3-6 minutes after apply for cloud-init to finish, then SSH in:

```powershell
$managerIp = terraform output -raw manager_public_ip
ssh -i "$env:USERPROFILE\.ssh\ec2-access-key-pair.pem" ubuntu@$managerIp
```

On the manager, verify the bootstrap:

```bash
kubectl get nodes -o wide
systemctl status k3s --no-pager
systemctl status haproxy-sync.timer --no-pager
aws sts get-caller-identity --region ap-southeast-1
helm version --short; psql --version; haproxy -v | head -1
sudo tail -50 /var/log/ecommerce-bootstrap.log
```

The manager K3s node should be `Ready` and plain `kubectl` should work as `ubuntu`. If bootstrap failed, inspect `/var/log/ecommerce-bootstrap.log` and `/var/log/cloud-init-output.log`, then run `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh` again (idempotent).
## 5. Phase 2: CAPI/CAPA workload cluster (run on the manager)

Clone the repository on the manager and copy the Terraform outputs file there. Run these from your laptop first:

```powershell
$managerIp = terraform output -raw manager_public_ip
$sshKey = "$env:USERPROFILE\.ssh\ec2-access-key-pair.pem"
ssh -i $sshKey ubuntu@$managerIp "git clone https://github.com/DavidK4leido5/ecommerce-aws-gcp-azure.git ~/ecommerce-aws-gcp-azure"
ssh -i $sshKey ubuntu@$managerIp "mkdir -p ~/ecommerce-aws-gcp-azure/infra/aws/generated"
scp -i $sshKey .\generated\aws-outputs.env ubuntu@${managerIp}:~/ecommerce-aws-gcp-azure/infra/aws/generated/aws-outputs.env
ssh -i $sshKey ubuntu@$managerIp
```

On the manager, run the steps in order. Checkpoints follow; full details are in [infra/aws/capi/README.md](../infra/aws/capi/README.md).

```bash
cd ~/ecommerce-aws-gcp-azure

# Step 0: read-only preflight (outputs, tools, K3s version, AMI, RDS TCP)
bash infra/aws/capi/preflight.sh

# Step 1: install clusterctl v1.15.0 + clusterawsadm v2.13.1, bootstrap IAM roles,
#         initialize CAPI/CAPA on manager K3s
bash infra/aws/scripts/install-capi-tools.sh

# Step 2: render + apply the CAPI/CAPA cluster, wait for the control plane, get kubeconfig
bash infra/aws/capi/render-cluster.sh
bash infra/aws/scripts/apply-cluster.sh

# Step 3: install Calico, wait for AWS CCM and Ready nodes, Gateway API, NGF, metrics-server
bash infra/aws/scripts/install-addons.sh

# Step 4: create RDS databases/users + Kubernetes DB secrets
bash infra/aws/scripts/init-rds.sh

# Step 5: deploy the ecommerce workloads (after GHCR packages are public, see section 6)
bash infra/aws/scripts/deploy-app.sh
```

### Checkpoints

- **preflight:** tools present; K3s `v1.34-v1.37`; manager `/etc/hosts` mapping; HAProxy timer; RDS TCP 5432; a CAPA Ubuntu 24.04 arm64 AMI exists for Kubernetes `v1.35.7`. If the AMI is missing, the script prints alternatives; re-render with `KUBERNETES_VERSION=v1.35.x bash infra/aws/capi/render-cluster.sh`.
- **Step 1:** `clusterawsadm` creates CloudFormation stack `cluster-api-provider-aws-sigs-k8s-io` (a few minutes); `clusterctl init` installs cert-manager, CAPI, kubeadm providers, and CAPA; four controller Deployments become Ready. If GitHub rate-limits clusterctl, export `GITHUB_TOKEN` and rerun.
- **Step 2:** CAPA creates 1 control-plane and 3 worker EC2 instances (public IPs, workload security group). `apply-cluster.sh` waits for the kubeconfig secret and writes `infra/aws/generated/ecommerce-workload.kubeconfig`. Expect Nodes `NotReady` until Calico in step 3.
- **Step 3:** Calico becomes Ready; AWS CCM (applied by ClusterResourceSet) sets providerIDs and removes the uninitialized taint; all Nodes become `Ready`; NGF and metrics-server are installed; `kubectl top nodes` works.
- **Step 4:** `init-rds.sh` creates `gateway_db`, `inventory_db`, `payments_db`, users `gateway_app`, `inventory_app`, `payments_app`, stores generated app passwords in `infra/aws/generated/rds-app-credentials.env` (chmod 600), and creates Secrets in namespace `ecommerce`. Verify with `psql` or the script output; never commit the credentials file.
- **Step 5:** migration Jobs complete, Deployments roll out, HPAs and Gateway/NGF data plane appear, and `http://127.0.0.1/healthz` on the manager returns gateway health through HAProxy -> NodePort. CloudFront `/healthz` should also return 200.

### Optional: Cluster Autoscaler

HPA scales pods; Cluster Autoscaler scales CAPI MachineDeployments. After the app works:

```bash
bash infra/aws/scripts/install-cluster-autoscaler.sh
# or rerun install-addons with: bash infra/aws/scripts/install-addons.sh --with-cluster-autoscaler
```

This is optional and not live-tested; with small pods and three t4g.small workers, scale-up may not trigger unless the cluster is genuinely full. See the CAPI README for details.

## 6. Phase 3: make GHCR images pullable

The `images.yml` workflow builds and pushes `ghcr.io/davidk4leido5/ecommerce-{gateway,inventory,payments}:latest`. GHCR packages default to private, so choose one:

**Option A (recommended): make the three packages public.** In GitHub, open your profile -> Packages -> each package -> Package settings -> Danger Zone -> Change visibility -> Public:

- `https://github.com/users/DavidK4leido5/packages/container/ecommerce-gateway/settings`
- `https://github.com/users/DavidK4leido5/packages/container/ecommerce-inventory/settings`
- `https://github.com/users/DavidK4leido5/packages/container/ecommerce-payments/settings`

**Option B: use a pull token.** Create a PAT with `read:packages` (and repository access), then on the manager before step 5:

```bash
export GHCR_TOKEN='<pat>'
export GHCR_USERNAME='DavidK4leido5'
bash infra/aws/scripts/deploy-app.sh
```

`deploy-app.sh` creates `ecommerce/ghcr-pull` and attaches it to the `default` ServiceAccount, so migration Jobs and Deployments can pull.

## 7. Phase 4: wire GitHub Pages to the AWS API

The Pages workflow is already deployed and Pages is enabled. Set repository variable `API_BASE_URL` to the Terraform CloudFront output, then run the workflow. From your laptop, in the repository root:

```powershell
Set-Location infra\aws\terraform
$apiUrl = terraform output -raw cloudfront_api_url
Set-Location ..\..\..
gh variable set API_BASE_URL --repo DavidK4leido5/ecommerce-aws-gcp-azure --body $apiUrl
gh workflow run frontend-pages.yml --repo DavidK4leido5/ecommerce-aws-gcp-azure
gh run watch --repo DavidK4leido5/ecommerce-aws-gcp-azure
```

You can also set it in GitHub UI: Settings -> Secrets and variables -> Actions -> Variables -> `API_BASE_URL`. Then open `https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/`. The workflow writes `config.js` with `apiBaseUrl = API_BASE_URL`; the gateway allows `https://davidk4leido5.github.io` via `CORS_ORIGINS`.

## 8. End-to-end verification checklist

Run these from your laptop after step 5 and the Pages workflow:

```powershell
$apiUrl = terraform -chdir=infra/aws/terraform output -raw cloudfront_api_url

# 1. API health through CloudFront
curl.exe -i "$apiUrl/healthz"
# expect 200 {"status":"ok","service":"gateway"}

# 2. Product catalog
curl.exe -s "$apiUrl/api/products"
# expect 10 products with available/reserved stock

# 3. CORS preflight from the GitHub Pages origin
curl.exe -i -X OPTIONS "$apiUrl/api/checkout" `
  -H "Origin: https://davidk4leido5.github.io" `
  -H "Access-Control-Request-Method: POST" `
  -H "Access-Control-Request-Headers: content-type"
# expect 204 with access-control-allow-origin: https://davidk4leido5.github.io
```

On the manager, verify the cluster and app:

```bash
export KUBECONFIG=~/ecommerce-aws-gcp-azure/infra/aws/generated/ecommerce-workload.kubeconfig
kubectl get nodes -o wide
kubectl get nodes -o custom-columns='NAME:.metadata.name,PROVIDER_ID:.spec.providerID'
kubectl -n kube-system get pods -l k8s-app=aws-cloud-controller-manager
kubectl -n kube-system get pods -l k8s-app=calico-node
kubectl -n nginx-gateway get pods
kubectl -n ecommerce get pods,hpa,gateway,svc
kubectl -n ecommerce get svc ecommerce-gateway-nginx -o jsonpath='{.spec.ports[?(@.port==80)].nodePort}{"\n"}'
kubectl top nodes
sudo systemctl start haproxy-sync.service && sudo cat /etc/haproxy/haproxy.cfg | grep -E 'server (cp|web)-'
```

Browser verification on `https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/`:

1. Ten products load from CloudFront (no product-load error).
2. Add two items to the cart, enter an email, and check out; the receipt shows a paid order and a `mock_<order-id>` payment reference.
3. Stock badges update and the cart clears.
4. Optional: open DevTools -> Network and confirm API requests go to `*.cloudfront.net`, not the Pages host.

Optional HPA test from your laptop (consumes no stock with `-CheckoutRate 0`):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File infra\load\run.ps1 -BaseUrl $apiUrl -CheckoutRate 0
```

Watch `kubectl -n ecommerce get hpa,pods` on the manager; expect gateway 1 -> 2 and inventory up to 3, then a return to 1/1.
## 9. Teardown and cost control

Stop paying for compute when you are done. Order matters because CAPI-created EC2 instances are outside Terraform state.

1. **Delete the workload cluster from the manager:**

```bash
kubectl delete cluster ecommerce-workload -n capi
# wait until all Machines, AWSMachines and instances are gone:
kubectl -n capi get cluster,machines,awsmachines
```

CAPI/CAPA terminates the EC2 instances and their EBS volumes and deletes CAPA-created resources. Confirm no workload instances remain in the VPC.

2. **Optionally delete the CAPA bootstrap CloudFormation stack** (from the manager or your laptop):

```bash
# on the manager, before destroying it:
clusterawsadm bootstrap iam delete-cloudformation-stack --region ap-southeast-1
# or from the laptop:
aws cloudformation delete-stack --region ap-southeast-1 --stack-name cluster-api-provider-aws-sigs-k8s-io
aws cloudformation wait stack-delete-complete --region ap-southeast-1 --stack-name cluster-api-provider-aws-sigs-k8s-io
```

3. **Destroy the Terraform baseline from your laptop:**

```powershell
$env:AWS_PROFILE = "ecommerce"
$env:AWS_REGION  = "ap-southeast-1"
Set-Location infra\aws\terraform
terraform destroy
```

This deletes manager EC2, EIP, RDS (skip final snapshot, deletion protection off), CloudFront, security groups, IAM role, VPC, and the Budget. CloudFront and RDS deletion can take several minutes. Wait until it completes.

4. **Verify there are no leftovers:**

```powershell
aws ec2 describe-instances --filters Name=instance-state-name,Values=pending,running,stopped --query "Reservations[].Instances[].InstanceId" --output table
aws ec2 describe-addresses --query "Addresses[].{IP:PublicIp,AllocationId:AllocationId}" --output table
aws rds describe-db-instances --query "DBInstances[].DBInstanceIdentifier" --output table
aws cloudfront list-distributions --query "DistributionList.Items[].{Id:Id,Domain:DomainName,Status:Status}" --output table
aws budgets describe-budgets --account-id 300053505080 --query "Budgets[].BudgetName" --output table
```

5. Remove local deployment artifacts you no longer need: `infra/aws/generated/` (kubeconfigs, app passwords, caches), `terraform.tfstate*`, `terraform.tfplan`, and `.terraform/`. They are gitignored. Keep `terraform.tfvars` out of Git too. The EC2 key pair is free to keep. GHCR packages, GitHub Pages, and the GitHub repository are free; delete the packages in GitHub if you want them removed.

If you only need a short break rather than teardown, stop the manager instance to save its compute; RDS, EIP, public IPv4 addresses, and worker instances still incur charges. Full teardown is the only reliable way to stop the meter.

## 10. Troubleshooting

| Symptom | What to check |
| --- | --- |
| `terraform plan` cannot find key pair | Run `aws ec2 describe-key-pairs --region ap-southeast-1`. Set `ssh_key_name` to the real name or use `create_key_pair = true` with `ssh_public_key_path`. |
| SSH to manager times out | `admin_cidr` must be your current public IP `/32`. Update `terraform.tfvars`, run `terraform apply`, and confirm the manager SG allows 22 from it. |
| Manager bootstrap failed | Read `/var/log/ecommerce-bootstrap.log` and `/var/log/cloud-init-output.log`; rerun `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh`. K3s uses port 6444 for its own API so HAProxy can own 6443 and 80. |
| `preflight.sh` says no CAPA AMI | Re-render with a supported patch: `KUBERNETES_VERSION=v1.35.x bash infra/aws/capi/render-cluster.sh`, then apply again. |
| CloudFront returns 502 before the workload cluster exists | Expected. It should return 200 after NGF and the gateway are deployed; error caching is off. |
| CloudFront still returns 502 after deploy | On the manager: `sudo systemctl start haproxy-sync.service`, inspect `sudo journalctl -u haproxy-sync.service -n 40`, `sudo cat /etc/haproxy/haproxy.cfg`, `curl -i http://127.0.0.1/healthz`, and check NGF/gateway pods. |
| Workload nodes stay NotReady or Machines not Running | Check Calico and AWS CCM: `kubectl -n kube-system get pods -l k8s-app=calico-node` and `-l k8s-app=aws-cloud-controller-manager`; check providerIDs on Nodes; inspect `kubectl -n capa-system logs deploy/capa-controller-manager --tail=80`. |
| CAPA controllers cannot call AWS | Manager instance profile must exist and IMDS hop limit must be 2. Check `aws sts get-caller-identity` on the manager and `kubectl -n capa-system logs`. |
| `init-rds.sh` cannot connect to RDS | Run `preflight.sh`; RDS SG must allow 5432 from manager and workload SGs; RDS must be in the same VPC. Check `aws secretsmanager get-secret-value --secret-id $RDS_MASTER_SECRET_ARN`. |
| Pods fail with `401 Unauthorized` pulling GHCR | Make the three packages public, or set `GHCR_TOKEN` and rerun `deploy-app.sh`. Check with `docker manifest inspect ghcr.io/davidk4leido5/ecommerce-gateway:latest` after `docker logout ghcr.io`. |
| Pages loads but product list errors | Set the `API_BASE_URL` repository variable to `https://<dist>.cloudfront.net` (no trailing slash) and rerun `frontend-pages.yml`. Confirm gateway `CORS_ORIGINS` is `https://davidk4leido5.github.io`. Check browser DevTools Network/Console. |
| CORS error in browser | CORS origin must be scheme + host only, no path (`https://davidk4leido5.github.io`). Verify with the `OPTIONS` curl above; inspect `kubectl -n ecommerce get deploy gateway -o jsonpath='{...env}'`. |
| Terraform destroy fails on VPC dependencies | Delete the CAPI workload cluster first and wait for EC2/EBS/ENIs to disappear; CloudFront and RDS may still be deleting. Then rerun `terraform destroy`. |
| Terraform state lost or resources orphaned | State is local (`terraform.tfstate`); do not delete it while resources exist. Orphaned manual resources can be imported or deleted in the console/CLI. |

## 11. Learning notes

- **Terraform** files are split by concern in `infra/aws/terraform`: `vpc.tf`, `security-groups.tf`, `iam.tf`, `manager.tf`, `rds.tf`, `cloudfront.tf`, `budget.tf`, `outputs.tf`. Read `templates/user-data.yaml.tftpl` and `files/bootstrap.sh` to see how the manager bootstraps K3s and HAProxy.
- **CAPI/CAPA** manifests are in `infra/aws/capi/templates/cluster.yaml.tpl`; the `capi` namespace objects are the Cluster, AWSCluster, KubeadmControlPlane, MachineDeployments, and KubeadmConfigTemplates. `clusterctl describe cluster ecommerce-workload -n capi` is a good live view.
- **HAProxy sync** is a systemd timer on the manager that reads CAPI Machines every 10 seconds and rewrites `/etc/haproxy/haproxy.cfg`; it is the glue between the static Elastic IP and dynamic workload nodes.
- **RDS** is private, encrypted, and uses Secrets Manager for the master password; app users and databases are created by `init-rds.sh` and app passwords live only in the gitignored `infra/aws/generated/` directory and Kubernetes Secrets.
- **GitHub Actions** has three workflows: `ci.yml` (typecheck/test/build), `images.yml` (GHCR images), and `frontend-pages.yml` (static storefront to Pages).

## 12. Known limitations

- Manager IAM role uses `AdministratorAccess` for the demo so CAPA and `clusterawsadm` can create resources. For production, scope IAM down and use a remote Terraform backend with encryption and locking.
- Single control-plane node; no HA. RDS is Single-AZ. Workload nodes have public IPs (cost included in the estimate).
- CAPA v2.13.1 uses the CAPI v1beta1 provider contract. CAPI v1.15 still serves those APIs, but CAPI v1.16 removes them; upgrade CAPA and move manifests to v1beta2 before upgrading CAPI.
- No Prometheus/Grafana stack is installed on AWS in this phase; the local observability stack remains in `infra/observability`. App `/metrics` endpoints are available if you add scraping later.
- Cluster Autoscaler is optional and not live-tested. HPA (pods) works with metrics-server.
- GHCR packages must be public or pulled with a token. CloudFront uses its default domain; no custom domain or ACM certificate is configured.
- The AWS workload does not use EBS PVCs; RDS is external. If you add stateful workloads, install the AWS EBS CSI driver.
- The local Terraform state contains resource metadata and the RDS secret ARN, not the RDS password. Protect it and consider an S3 backend for teams.
