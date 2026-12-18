# AWS workload cluster: CAPI/CAPA, add-ons, RDS and app deployment

Self-managed Kubernetes on AWS for the ecommerce showcase. Terraform (owned by
aws-infra-dev under `infra/aws/terraform`) creates the VPC, public subnets, manager EC2
(K3s + HAProxy + certbot/Let's Encrypt), security groups and RDS PostgreSQL; this
directory and `infra/aws/scripts` turn that infrastructure into a CAPI-managed workload
cluster and deploy the ecommerce apps onto it, exposed as **self-hosted HTTPS** on the
manager (the public API is served directly by HAProxy; no CDN). CAPA creates one
internal classic ELB for the workload cluster's kubeadm API server (required by CAPA;
it is not the public entry point).

All commands below are run **on the manager EC2 instance** as the `ubuntu` user from a
clone of this repository, except Terraform itself (run locally), the GitHub Pages
workflow and laptop-side verification curls. The AWS CLI on the manager uses the
instance profile; no access keys are needed.

## Architecture

```
GitHub Actions (images.yml) --push--> GHCR ghcr.io/davidk4leido5/ecommerce-{gateway,inventory,payments}:latest
GitHub Actions (pages) ------------> GitHub Pages React storefront (origin GITHUB_PAGES_ORIGIN; /ops links/redirects to API origin /ops/ behind HAProxy basic auth)

Browser -> https://API_HOSTNAME  (API_BASE_URL, e.g. https://api.49-148-35-181.sslip.io)
             |  public DNS: sslip.io default resolves to MANAGER_PUBLIC_IP;
             |  custom api_hostname needs an A record -> MANAGER_PUBLIC_IP
             v  Manager HAProxy :443 (TLS termination, Let's Encrypt cert for API_HOSTNAME)
Manager EC2 (K3s v1.36.8+k3s1, arm64, Elastic IP) ------------------------------
  - HAProxy :443  -> every workload node :30080 (NGF NodePort, externalTrafficPolicy Cluster)
  - HAProxy :80   -> ACME HTTP-01 (/.well-known/acme-challenge -> local webroot helper
                     acme-webroot.service 127.0.0.1:8080 -> /var/www/certbot)
                     + 301 redirect to https://API_HOSTNAME<request-uri> for all other paths
  - HAProxy :6443 -> workload control-plane node :6443 (admin path; TLS passthrough)
  - certbot + certbot.timer; cert bundle /etc/haproxy/certs/api.pem (LE fullchain+privkey)
  - K3s API on 127.0.0.1:6444
  - CAPI v1.15.0 + CAPA v2.13.1 controllers (namespaces capi-system, capa-system, ...)
  - CAPI objects in namespace "capi": Cluster/AWSCluster/KCP/MachineDeployments
  - Cluster Autoscaler (CAPI provider; installed by default, namespace cluster-autoscaler)
             |                                 ^
             | EC2 RunInstances + internal ELB | kubectl + clusterctl (workload kubeconfig)
             v                                 |
Workload cluster "ecommerce-workload" (K8s v1.35.7, kubeadm on CAPA Ubuntu 24.04 x86_64 AMIs)
  - 1 control plane  t3.small  ("ecommerce-workload-control-plane")
  - Dedicated VPS pools, UP TO TWO APP PODS PER VPS (750m CPU request each, no anti-affinity), min 1 node at baseline (HPA minReplicas 2 packs two pods on that node):
      gateway-md    1-2  t3.micro (2 vCPU, 1 GiB)  label ecommerce.microservice=gateway    gateway pods + migrate-gateway
      inventory-md  1-2  t3.micro                  label ecommerce.microservice=inventory  inventory pods + migrate-inventory
      payments-md   1-2  t3.micro                  label ecommerce.microservice=payments   payments pods + migrate-payments
      platform-md   1-1  t3.small (2 vCPU, 2 GiB)  label ecommerce.microservice=platform   NGF controller/data plane, cert-generator, CoreDNS, metrics-server, Prometheus
    (t3.micro/t3.small are x86_64 and Free Tier eligible; CAPA publishes Ubuntu 24.04 AMIs for x86_64 only. No swap: kubelet uses failSwapOn=true.)
    (App Deployments/Jobs use nodeSelector ecommerce.microservice=<pool>; a 2 vCPU t3.micro fits two 750m-request app pods, so the HPA baseline of 2 replicas packs on the first VPS and a 3rd replica triggers Cluster Autoscaler; worker KubeadmConfigTemplates also pre-pull their service image in the background at bootstrap (new nodes only); platform add-ons are pinned in infra/aws/addons/*-values.yaml, CoreDNS is pinned by install-addons.sh, and lightweight Prometheus is applied there too.)
  - add-ons: Calico v3.33.1 CNI, AWS CCM v1.35.3 (CRS), Gateway API v1.7.0,
             NGF 2.9.2 (HTTP NodePort 30080, no TLS on the Gateway),
             metrics-server chart 3.14.0, lightweight Prometheus v3.17.0 (platform node),
             Cluster Autoscaler v1.35.3 (open-source, on the manager)
   - gateway ops API: /api/ops/{overview,metrics,logs} (read-only RBAC; HAProxy basic auth on AWS)
   - React SPA (apps/ecommerce-web) at / (storefront) and /ops/ (dashboard behind HAProxy basic auth)
  - namespace ecommerce: gateway/inventory/payments Deployments + HPAs + migration Jobs + Gateway/HTTPRoute
             |
             v  TLS sslmode=no-verify (5432, from workload SG)
Amazon RDS PostgreSQL (private subnets, Terraform-managed)
```

Manager and workload nodes live in the same Terraform VPC, so all node <-> manager
traffic stays in the VPC. The kubeadm control-plane endpoint is an **internal classic
ELB created by CAPA** (`ecommerce-workload-apiserver`, scheme `internal`) in the two
public subnets; it uses `WORKLOAD_SECURITY_GROUP_ID` and its DNS name is written by
CAPA to `AWSCluster.spec.controlPlaneEndpoint` and copied to
`Cluster.spec.controlPlaneEndpoint`. The DNS name resolves to private IPs inside the
VPC for kubeadm/kubelet on the manager and workload nodes, and kubeadm adds it to the
API server certificate SANs. The manager and workload nodes still map
`MANAGER_PUBLIC_DNS` to `MANAGER_PRIVATE_IP` in `/etc/hosts` (and the manager routes
the EIP to loopback) so the HAProxy `:6443` admin path and the
`MANAGER_PUBLIC_DNS`/`MANAGER_PUBLIC_IP` certSANs keep working; kubeadm itself uses
the ELB endpoint.
The **public API** endpoint is separate: `https://API_HOSTNAME` (default
`api.<EIP-with-dashes>.sslip.io`) is served by HAProxy on the manager with a Let's
Encrypt certificate; HAProxy proxies plain HTTP to NGF on the workload nodes.

## Pinned versions and why

| Component | Version | Rationale / source |
| --- | --- | --- |
| Cluster API (core + kubeadm bootstrap/control-plane) | **v1.15.0** | Latest stable (2026-12-08). Supports management K8s v1.34.x-v1.37.x and workload K8s v1.32.x-v1.37.x. Core contract v1beta2; clusterctl's compatibility set still includes v1beta1 for providers. v1beta1 APIs remain served (removed in v1.16). |
| Cluster API Provider AWS (CAPA) | **v2.13.1** | Latest stable (2026-09-30); metadata declares the v1beta1 contract (built against CAPI v1.13.4); CAPI v1.15.0 clusterctl accepts v1beta1 providers and CAPI v1.15 still serves v1beta1 core/bootstrap/control-plane APIs. CAPA CRDs serve infrastructure.cluster.x-k8s.io/v1beta2. |
| Manager K3s | **v1.36.8+k3s1** | Terraform/cloud-init pin. K8s v1.36 is inside CAPI v1.15.0's management range v1.34-v1.37 (do not let cloud-init drift to v1.38+). |
| Workload Kubernetes | **v1.35.7** | Inside CAPI v1.15.0 workload range v1.32-v1.37, available on pkgs.k8s.io (`v1.35`), and in CAPA v2.13.1's AMI inventory (1.34.0-1.34.10, 1.35.0-1.35.7, 1.36.0-1.36.3). Override with `KUBERNETES_VERSION=...` for `render-cluster.sh`; `preflight.sh` checks AMI availability first. |
| Node OS / AMI | CAPA prebuilt **Ubuntu 24.04 x86_64** | CAPA default lookup: `capa-ami-ubuntu-24.04-v1.35.7-*`, owner `819546954734` (CNCF image-builder account). CAPA publishes these AMIs for **x86_64 only** (no arm64 images exist), so workload nodes use `t3.micro` service workers, a `t3.small` platform worker and a `t3.small` control plane, which are Free Tier eligible. AMIs already include containerd/kubeadm/kubelet; no bootstrap package install is needed. The manager stays arm64 `t4g.small` on a Canonical AMI. |
| CNI | **Calico v3.33.1** | Calico v3.33 is tested against K8s 1.35/1.36/1.37; default pod CIDR 192.168.0.0/16 matches `Cluster.spec.clusterNetwork`; no VPC CIDR overlap (VPC 10.30.0.0/16, services 10.96.0.0/12). |
| AWS Cloud Controller Manager | **v1.35.3** | External CCM required for `cloud-provider: external` kubelets (see below); image tag matches workload K8s 1.35. Applied once by `ClusterResourceSet` `crs-ccm`. |
| Gateway API CRDs | **v1.7.0** | Same version exercised locally by `infra/scripts/install-addons.ps1`; required by NGF 2.9.2. |
| NGINX Gateway Fabric | chart **2.9.2** | Same version as the local stack. Data-plane Service forced to NodePort 30080 with `externalTrafficPolicy: Cluster`; Gateway stays HTTP-only behind HAProxy :443. |
| API TLS / ACME | **certbot** (Ubuntu package) + Let's Encrypt | Manager bootstrap owns issuance/renewal; HAProxy :443 serves the LE certificate for `API_HOSTNAME`; :80 serves ACME HTTP-01 and redirects to HTTPS. Owned by Terraform/cloud-init, not by these scripts. |
| metrics-server | chart **3.14.0** | Same version as local; `--kubelet-insecure-tls` because kubeadm kubelet serving certs are self-signed (HPA needs metrics). |
| Prometheus | **v3.17.0** | Lightweight single pod from `infra/aws/addons/prometheus.yaml`, pinned to `platform-md` in namespace `observability`; scrapes only app pods (`metrics=enabled`, port `http`, `/metrics`, 15s), 6 h / 350 MB retention. Used by the gateway `/api/ops/metrics` endpoint. No Loki or Grafana on AWS. |
| Cluster Autoscaler | **v1.35.3** | Open-source `kubernetes/autoscaler` (Apache-2.0, not an AWS-managed service), run on the manager; scales the dedicated CAPI MachineDeployment pools (gateway-md 1-2, inventory-md 1-2, payments-md 1-2, platform-md 1-1): 3 -> 6 service `t3.micro` workers plus one `t3.small` platform node. Up to two app pods run per 2 vCPU VPS (2 x 750m = 1500m of 1750m usable after Calico's 250m request), so the HPA baseline of 2 adds no node; a 3rd replica stays Pending on CPU requests (2250m > 1750m) until CA adds a node. MachineDeployments carry `capacity.cluster-autoscaler.kubernetes.io/{cpu,memory,labels}` annotations (cpu 1750m fits two 750m pods, not a third) so the CAPI provider's template nodes match each pod's nodeSelector. Installed by default via `install-addons.sh`; opt out with `--without-cluster-autoscaler`. |

## Why AWS CCM / providerID is required

The CAPA template and our manifests run kubelets with `cloud-provider: external` (the
in-tree cloud provider was removed in Kubernetes 1.33). With an external cloud provider,
kubelet does **not** set `Node.spec.providerID` and adds the
`node.cloudprovider.kubernetes.io/uninitialized=true:NoSchedule` taint. CAPI's Machine
controller matches a workload Node to a Machine by comparing
`Node.spec.providerID` with `Machine.spec.providerID` (which CAPA sets to
`aws:///<az>/<instance-id>`). Without the AWS CCM:

* no Node ever matches its Machine, so Machines never become `Running`;
* KubeadmControlPlane never considers the control plane ready and cannot roll out;
* the uninitialized taint stays on every node, blocking regular pods.

We therefore install the AWS CCM as a DaemonSet on control-plane nodes through a
`ClusterResourceSet` (`crs-ccm`, selected by the `ccm: external` label on the Cluster),
following the official CAPA v2.13.1 template. The CCM uses the
`control-plane.cluster-api-provider-aws.sigs.k8s.io` instance profile created by
`clusterawsadm bootstrap`; kubelets use the `nodes.cluster-api-provider-aws.sigs.k8s.io`
profile. The CCM image is `registry.k8s.io/provider-aws/cloud-controller-manager:v1.35.3`.

## AWS resources, IAM and security groups

Terraform (aws-infra-dev) owns: VPC 10.30.0.0/16, public subnets 10.30.0.0/24 + 10.30.1.0/24
(2 AZs, public IPs, no NAT), private DB subnets, manager EC2 + EIP, SSH key pair, RDS
PostgreSQL (private), the security groups, and the manager bootstrap (K3s, Helm, AWS CLI,
HAProxy with :80/:443/:6443, certbot + Let's Encrypt certificate/renewal). The public
API is served directly by HAProxy; there is no CDN in front of it. CAPA creates one
internal classic ELB for the workload kubeadm API server (outside Terraform state,
deleted with the cluster); Terraform itself creates no load balancer.

Required Terraform outputs (in `infra/aws/generated/aws-outputs.env`):
`AWS_REGION`, `CLUSTER_NAME` (must be `ecommerce-workload`), `VPC_ID`,
`PUBLIC_SUBNET_IDS` (comma-separated), `SSH_KEY_NAME`, `MANAGER_PUBLIC_IP`,
`MANAGER_PUBLIC_DNS`, `MANAGER_PRIVATE_IP`, `WORKLOAD_SECURITY_GROUP_ID`,
`API_BASE_URL` (`https://<API_HOSTNAME>`, no trailing slash), `API_HOSTNAME`
(default `api.<EIP-with-dashes>.sslip.io`; e.g. `api.49-148-35-181.sslip.io`),
`RDS_ENDPOINT`, `RDS_PORT`, `RDS_MASTER_SECRET_ARN`, `RDS_MASTER_USERNAME` (fallback),
`GITHUB_PAGES_ORIGIN`. The API host is addressed by `API_BASE_URL` / `API_HOSTNAME`; the
output file and everything under `infra/aws/generated/` are gitignored.

API contract with Terraform (already implemented by aws-infra-dev, verify before running):

* **Manager IAM**: instance profile with AdministratorAccess + SSM core; IMDS
  `http_tokens=required`, `http_put_response_hop_limit=2`. clusterawsadm bootstrap,
  CAPA controllers and `init-rds.sh` (Secrets Manager read) all use ambient IMDS
  credentials. CAPA's auto-created `AWSClusterControllerIdentity` (`default`,
  all namespaces) uses the controller's ambient credentials, so no `identityRef` is
  needed.
* **Workload SG**: all traffic from self + from VPC CIDR, SSH from admin CIDR, egress all.
  CAPA is told to create **zero** security groups: `AWSCluster.spec.network.securityGroupOverrides`
  maps all four CAPA roles (`apiserver-lb`, `lb`, `controlplane`, `node`) to
  `WORKLOAD_SECURITY_GROUP_ID`. CAPA then skips its own SG creation/rule reconciliation
  and attaches that SG to every control-plane and worker instance. Because it is
  listed as an *override*, CAPA does not manage its rules; Terraform owns them.
* **Manager SG**: allows `tcp/80` and `tcp/443` from `0.0.0.0/0` (public Pages browsers +
  Let's Encrypt ACME HTTP-01), `tcp/22` and `tcp/6443` from `admin_cidr` (debug/SSH), and
  all traffic from the VPC (nodes -> manager :6443, HAProxy -> nodes :6443/:30080 via the
  workload SG's VPC-CIDR rule). Egress is open.
* **RDS SG**: allows 5432 from the manager SG (init-rds.sh) and the workload SG (pods).
  RDS must be in the same VPC; the user's existing default-VPC `database-1`
  (172.31.19.109) is **not** reachable from this VPC without peering or moving the
  workload into the default VPC. This runbook assumes the Terraform-managed RDS.
* **Node IAM**: `clusterawsadm bootstrap iam create-cloudformation-stack` creates roles,
  instance profiles and policies named `*.cluster-api-provider-aws.sigs.k8s.io`:
  `controllers`, `control-plane` (AWS CCM control-plane policy), `nodes` (AWS CCM node
  policy + CNI). The CAPA manifests reference `control-plane...` for the control plane
  and `nodes...` for workers.
* **SSH key**: `SSH_KEY_NAME` must be an existing EC2 key pair in `AWS_REGION`.
  Terraform defaults to reusing a console-created key pair (`create_key_pair=false`);
  set `create_key_pair=true` + `ssh_public_key_path` to have Terraform create one. The
  same name is attached to the manager and to the CAPI control-plane/worker instances
  (for break-glass SSH; the runbook itself does not require SSH to workload nodes).
* **Public-only subnets**: all five `AWSMachineTemplate`s (control plane, gateway, inventory, payments, platform) set `publicIP: true`.
  CAPA's subnet chooser defaults to `FilterPrivate()` when `publicIP` is unset, which
  would fail with "no subnets available" on a public-only VPC; setting `publicIP: true`
  also explicitly requests a public IP on launch (matching `map_public_ip_on_launch=true`).
* **One internal classic ELB for the kubeadm API server**: `loadBalancerType: classic`
  with `scheme: internal` (no hardcoded `controlPlaneEndpoint`; CAPA writes the ELB DNS
  and CAPI syncs it into the Cluster). CAPA v2.13.1 cannot create a kubeadm control-plane
  machine with `loadBalancerType: disabled`: machine creation fails with
  `APIServer ELB not available` and LB attachment rejects the disabled type (that mode
  is for externally managed control planes such as EKS). With `securityGroupOverrides`
  mapping `apiserver-lb`/`lb` to the workload SG, the ELB uses the workload SG, so 6443
  is reachable only from the VPC and `admin_cidr` (no public API exposure, no 0.0.0.0/0
  rule). The ELB costs roughly $18-20/month and is deleted with the CAPI cluster.
* **HAProxy sync** (cloud-init, owned by aws-infra-dev): systemd timer
  `haproxy-sync.timer` every 10s runs `haproxy-sync.sh` with
  `KUBECONFIG=/etc/rancher/k3s/k3s.yaml`, reads
  `kubectl get machines -n capi -l cluster.x-k8s.io/cluster-name=ecommerce-workload`,
  routes `:6443` to control-plane Machines' InternalIP:6443 (TLS passthrough) and the
  `:443` API frontend to all workload Machines' InternalIP:30080 (TCP connect health
  checks). `:80` is static in HAProxy (ACME webroot + redirect), not a proxy to NGF. Run
  `sudo systemctl start haproxy-sync.service` once after the cluster is up if needed.
* **Self-hosted HTTPS / ACME** (cloud-init, owned by aws-infra-dev): the API hostname is
  `API_HOSTNAME` (default `api.<EIP-with-dashes>.sslip.io`; custom `api_hostname` in
  Terraform requires an `A` record -> `MANAGER_PUBLIC_IP` and either `acme_email` or
  `budget_alert_email`). HAProxy owns `:443` and terminates TLS with the Let's Encrypt
  certificate for `API_HOSTNAME` (bundle `/etc/haproxy/certs/api.pem`, 0600 in a 0700
  directory; HTTP/2 + HTTP/1.1 ALPN, TLS >= 1.2) and proxies HTTP to the workload nodes'
  :30080. `:80` routes `/.well-known/acme-challenge/*` to the local webroot helper
  `acme-webroot.service` (python3 `http.server` on 127.0.0.1:8080 serving
  `/var/www/certbot`) and returns a `301` to `https://API_HOSTNAME<request-uri>` for all
  other paths. `:6443` is unchanged. A temporary self-signed certificate is installed
  at boot until certbot issues the LE certificate; certbot runs synchronously in manager
  bootstrap with retries, and the deploy hook
  `/etc/letsencrypt/renewal-hooks/deploy/haproxy-api-cert.sh` (from
  `infra/aws/terraform/files/haproxy-cert-deploy.sh`) combines
  `fullchain.pem` + `privkey.pem` into `api.pem`, validates HAProxy and reloads it.
  Bootstrap invokes the hook explicitly after `certbot certonly` succeeds (directory
  hooks are only run automatically by `certbot renew`, i.e. `certbot.timer`). Bootstrap never fails cloud-init on ACME
  errors: if DNS/port 80 are wrong it logs a `WARN` and keeps the self-signed cert.
  Logs: `/var/log/ecommerce-bootstrap.log`, `/var/log/letsencrypt/letsencrypt.log`.
  Re-run idempotently with `sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh`.
  There is no CDN caching or WAF in front of the API; the gateway CORS config is
  unchanged and still permits `GITHUB_PAGES_ORIGIN`.

## Run order

Everything after Terraform apply runs on the manager. `infra/aws/scripts/lib.sh` resolves
the repo root and loads `infra/aws/generated/aws-outputs.env`; scripts can be invoked as
`bash <script>` (recommended; the executable bit may not survive Windows checkouts).
aws-ops-dev's `aws-up.sh` / `aws-down.sh` orchestrate the same step scripts in this order
over SSH and consume the same outputs (`API_BASE_URL` / `API_HOSTNAME` included).

```bash
# On the manager: clone the repo (or pull latest) and export nothing else.
cd ~/ecommerce-aws-gcp-azure

# 0. Preflight: outputs, tools, K3s version, API_BASE_URL/API_HOSTNAME + DNS + local
#    TLS :443/:80 + :80->HTTPS redirect + ACME cert, VPC/SG, CAPA AMI, RDS TCP.
#    Safe to run before or after step 1; if bootstrap/certbot is still running it
#    reports INFO with the next step instead of failing.
bash infra/aws/capi/preflight.sh

# 1. Install pinned clusterctl v1.15.0 + clusterawsadm v2.13.1, bootstrap IAM,
#    initialize CAPI/CAPA on the manager K3s cluster, create namespace capi.
bash infra/aws/scripts/install-capi-tools.sh

# 2. Render (+ validate) and apply the CAPI/CAPA workload manifests, then wait for
#    the control plane and write the workload kubeconfig.
bash infra/aws/capi/render-cluster.sh        # optional if step 2 auto-renders
bash infra/aws/scripts/apply-cluster.sh

# 3. Install workload add-ons: Calico, wait for CCM + Ready nodes, Gateway API CRDs,
#    NGF 2.9.2 (NodePort 30080), metrics-server, and Cluster Autoscaler on the manager
#    (opt out with --without-cluster-autoscaler).
bash infra/aws/scripts/install-addons.sh

# 4. Create RDS databases/users and the ecommerce DB Secrets on the workload cluster.
bash infra/aws/scripts/init-rds.sh

# 5. Apply the AWS overlay, rerun migration Jobs, wait, verify pods/HPAs/Gateway/NodePort
#    and the direct-HTTPS API via HAProxy :443 (local --resolve and public API_BASE_URL).
bash infra/aws/scripts/deploy-app.sh
```

Cluster Autoscaler is installed by default in step 3 (open-source `kubernetes/autoscaler` on the manager; opt out with `--without-cluster-autoscaler`). To reinstall it or refresh its workload-kubeconfig Secret after rotating the kubeconfig, run `bash infra/aws/scripts/install-cluster-autoscaler.sh`. Requires the workload kubeconfig from step 2. The AWS overlay requests 750m CPU (1500m limit) at a 60% CPU target and sets HPA `minReplicas: 2`, `maxReplicas: 4` for all three services (gateway/inventory/payments). It pins each service's pods (and migration Job) to its own `t3.micro` pool via `nodeSelector: ecommerce.microservice=<pool>` and has no required `podAntiAffinity`: two 750m pods fit on one `t3.micro` (2 x 750m = 1500m of 1750m usable), while a 3rd stays Pending (2250m > 1750m). Baseline is therefore 2 pods packed on the first VPS per service, with no extra VPS cost; when HPA asks for a 3rd replica (it may jump to 4) Cluster Autoscaler raises that pool's MachineDeployment 1 -> 2 and CAPA adds a second `t3.micro`, where the 3rd and 4th pods schedule (2 per VPS). Baseline: 3 service micro VPS + 1 `t3.small` platform node; max: 6 service micro VPS + platform (4 -> 7 workers). Rolling updates use maxSurge 0 / maxUnavailable 1. The 19:05 run on 2026-12-17 exercised this two-pods-per-VPS scale-out for gateway and inventory (Pending, `TriggeredScaleUp`, two new nodes, 4/4 ready pods, scale-in to 5 nodes). Later runs: 20:23 verified the `DB_POOL_MAX` cap (5 failed requests, 40 RDS connections, RDS CPU 37.6%, 0 gateway 5xx, 0 inventory gRPC errors); 22:07 was a 240 VU cached run (1,246.2 req/s avg, 1 failed request); 08:43 on 2026-12-18 verified the cached catalog at 160 VUs (442,898 requests, 1,005.8 req/s avg, about 1.3k peak, steady p95 below 50 ms) but still used HPA min 1. The payments HPA, 320 VUs and the new HPA min 2 baseline and worker pre-pull are not yet live-tested.

### Applying the HPA min 2 and worker pre-pull update (existing cluster, no teardown)

Both changes are in the working tree and take effect without destroying the cluster. On the manager, from the repo root after `git pull --ff-only`:

```bash
# 1) HPA minReplicas 2 via the AWS overlay (full deploy alternative: bash infra/aws/scripts/deploy-app.sh)
kubectl --kubeconfig ~/ecommerce-aws-gcp-azure/infra/aws/generated/ecommerce-workload.kubeconfig apply -k infra/k8s/overlays/aws

# 2) Worker image pre-pull: re-render the CAPI templates and apply them on the manager
bash infra/aws/capi/render-cluster.sh
KUBECONFIG="$HOME/.kube/config" kubectl apply -f infra/aws/generated/capi-rendered/cluster.yaml

# Verify
kubectl --kubeconfig ~/ecommerce-aws-gcp-azure/infra/aws/generated/ecommerce-workload.kubeconfig -n ecommerce get hpa
KUBECONFIG="$HOME/.kube/config" kubectl -n capi get kubeadmconfigtemplate gateway-md inventory-md payments-md -o yaml | grep -n 'prepull-'
```

- `apply-cluster.sh` renders only when `infra/aws/generated/capi-rendered/cluster.yaml` is missing, so run `render-cluster.sh` explicitly after pulling template changes and re-run both if the template changes again.
- The pre-pull is a `preKubeadmCommands` `systemd-run --no-block` transient unit on the gateway/inventory/payments worker templates. It runs `/usr/local/bin/ctr -n k8s.io images pull ghcr.io/davidk4leido5/ecommerce-<service>:latest` with 5 attempts (5s apart), overlaps kubeadm join and never blocks it (a failed pull only fails that unit). Existing workers do not rerun it; it applies to new workers created after the updated KubeadmConfigTemplate is applied. No cluster destroy, warm spare or prewarm node is involved. Trigger a scale-out to exercise it and inspect `systemctl status prepull-<service>-image` on the new node.
- Expected retest after applying: baseline HPA 2/2, then HPA 2->3/4, 3rd pod Pending, `EVENT [TriggeredScaleUp]`, `NODE +`, 4/4 Ready, scale-in to 2/2. Run 160 VUs for the regression; optional 240 VUs (already measured at 22:07) and 320 VUs (not yet run).

### What each step does and what to expect

0. **preflight.sh** - read-only checks; safe to run before or after step 1. Base tools
   (kubectl, helm, aws, jq, envsubst, psql, curl, getent); manager K3s v1.34-v1.37; AWS
   caller identity; `/etc/hosts` mapping; HAProxy + `haproxy-sync.timer` (`certbot.timer`
   reported as INFO if inactive); VPC/subnets/SG exist; a CAPA Ubuntu 24.04 AMI exists
   for `KUBERNETES_VERSION` in `AWS_REGION`; TCP 5432 to RDS reachable from the manager.
   **API checks**: `API_BASE_URL` must equal `https://API_HOSTNAME` (hard fail on
   mismatch); `API_HOSTNAME` must resolve to `MANAGER_PUBLIC_IP` (sslip.io or custom A
   record); `127.0.0.1:443` and `127.0.0.1:80` must be listening; a trusted Let's Encrypt
   certificate for `API_HOSTNAME` must verify via
   `curl --resolve API_HOSTNAME:443:127.0.0.1 https://API_HOSTNAME/` (no `-k`; HTTP
   502/503 over a valid certificate is expected before the workload cluster exists and
   does **not** fail); `http://127.0.0.1/` with `Host: API_HOSTNAME` must return `301` to
   `https://API_HOSTNAME/`; a probe under `/.well-known/acme-challenge/` must return `404`
   from the webroot helper (not a redirect or 5xx). If manager bootstrap/certbot is still running
   (`pgrep -f 'cloud-init|ecommerce-manager-bootstrap|bin/certbot( |$)'`; the pattern intentionally avoids the acme-webroot helper whose path is `/var/www/certbot`), TLS/:443/:80 findings are INFO
   with the next step; otherwise they are FAIL with ACME troubleshooting commands.
   CAPI/CAPA controllers, instance profiles and tools that only exist after step 1 are
   reported as INFO, not failures. If the AMI check fails it prints recent available
   versions; re-render with `KUBERNETES_VERSION=v1.35.x bash infra/aws/capi/render-cluster.sh`
   and retry.
1. **install-capi-tools.sh** - downloads ~35 MB `clusterctl` and ~84 MB `clusterawsadm`
   from GitHub release assets (pin via `CAPI_VERSION`/`CAPA_VERSION` to change), runs
   `clusterawsadm bootstrap iam create-cloudformation-stack --region $AWS_REGION`
   (CloudFormation stack `cluster-api-provider-aws-sigs-k8s-io`, a few minutes), then
   exports `AWS_B64ENCODED_CREDENTIALS="$(clusterawsadm bootstrap credentials encode-as-profile)"`
   (required by clusterctl for the AWS provider; without it `clusterctl init` fails with
   `value for variables [AWS_B64ENCODED_CREDENTIALS] is not set`), runs
   `clusterctl init --core cluster-api:v1.15.0 --bootstrap kubeadm:v1.15.0 --control-plane kubeadm:v1.15.0 --infrastructure aws:v2.13.1`
   (installs cert-manager v1.21.x if absent) and waits for the four controller
   Deployments. Re-running is safe: matching tool versions are skipped, the CFN stack is
   updated in place (an up-to-date stack makes CloudFormation report
   `No updates are to be performed`, which the script treats as success), and clusterctl
   skips already-installed providers. If GitHub API
   rate-limits clusterctl, export `GITHUB_TOKEN` and retry.
2. **render-cluster.sh / apply-cluster.sh** - renders
   `infra/aws/capi/templates/cluster.yaml.tpl` into
   `infra/aws/generated/capi-rendered/cluster.yaml` with envsubst (fails on unresolved
   placeholders or malformed outputs), then `kubectl apply -f`. Expect CAPA to create:
   1 internal classic ELB (`ecommerce-workload-apiserver`, scheme internal, workload SG),
   1 control-plane t3.small + 4 worker EC2 instances: gateway-md, inventory-md and
   payments-md each 1 x t3.micro, and platform-md 1 x t3.small (x86_64, public IPs,
   workload SG, Ubuntu 24.04 CAPA AMIs);
   no CAPA-created security groups. Worker nodes register with node label
   `ecommerce.microservice=<gateway|inventory|payments|platform>` from their
   KubeadmConfigTemplate's kubelet `--node-labels`; verify with
   `kubectl --kubeconfig "$KUBECONFIG" get nodes -L ecommerce.microservice`. No swap is
   configured: kubelet defaults to `failSwapOn=true`, so a swapfile would stop kubelet
   from starting; the 2 GB control plane runs without swap and the 1 GiB micro workers
   have no room for it anyway.
   `apply-cluster.sh` waits for the `ecommerce-workload-kubeconfig` secret and
   `clusterctl get kubeconfig ecommerce-workload -n capi` to succeed, writes
   `infra/aws/generated/ecommerce-workload.kubeconfig` and checks `/readyz`.
   The kubeadm/API endpoint is the ELB DNS (`AWSCluster.spec.controlPlaneEndpoint`); the
   manager HAProxy `:6443` remains an admin path. Nodes may still be NotReady until
   Calico is installed in step 3. The CCM CRS is applied automatically as soon as the
   kubeconfig secret exists.
3. **install-addons.sh** - applies pinned Calico v3.33.1 to the workload cluster, waits
   for the `aws-cloud-controller-manager` DaemonSet (CRS) and for all nodes `Ready`
   with providerIDs, applies Gateway API v1.7.0 CRDs, installs NGF chart 2.9.2 with
   `infra/aws/addons/ngf-values.yaml` (NodePort 30080, externalTrafficPolicy Cluster),
   verifies `GatewayClass nginx` Accepted, installs metrics-server chart 3.14.0 with
   `--kubelet-insecure-tls`, waits for `kubectl top nodes`, then applies
   `infra/aws/addons/prometheus.yaml` (namespace `observability`, pinned to `platform`,
   scrapes app `/metrics`) and waits for its rollout. CoreDNS is pinned to `platform`
   right after nodes become Ready.
   The NGF data-plane Deployment/Service `ecommerce-gateway-nginx` is created only after
   the Gateway is applied in step 5.
4. **init-rds.sh** - reads the RDS master secret from Secrets Manager, connects to
   `postgres` on `RDS_ENDPOINT:RDS_PORT` (admin psql uses `PGSSLMODE=require`), creates
   `gateway_db`/`inventory_db`/`payments_db` and `gateway_app`/`inventory_app`/
   `payments_app` (idempotent; passwords generated once into
   `infra/aws/generated/rds-app-credentials.env`, chmod 600), grants schema access,
   verifies each app user can connect, and creates/updates Secrets `gateway-db`,
   `inventory-db`, `payments-db` (key `DATABASE_URL`, `sslmode=no-verify`; Node `pg` v9 treats `require` as `verify-full` and does not trust the RDS CA) in namespace
   `ecommerce`. Delete the credentials file to rotate passwords on the next run.
5. **deploy-app.sh** - deletes prior migration Jobs, applies
   `infra/k8s/overlays/aws` (GHCR images + `imagePullPolicy: Always`, `CORS_ORIGINS`,
   no Postgres), waits for `migrate-gateway`/`migrate-inventory`/`migrate-payments` Jobs,
   rolls out gateway/inventory/payments, waits for NGF data plane and asserts HTTP
   NodePort 30080, prints pods/HPAs/Gateway, then checks the **direct HTTPS API**:
   * manager-local TLS path: `curl -fsS --resolve "$API_HOSTNAME:443:127.0.0.1" "https://$API_HOSTNAME/healthz"`
     with retries (primary check: it exercises the real certificate + HAProxy :443 +
     NodePort + gateway without public DNS/hairpin; failure is reported as a WARN with
     TLS/HAProxy diagnostics);
   * public path: `curl -fsS --retry 10 --retry-delay 3 --retry-all-errors "$API_BASE_URL/healthz"`,
     falling back to `--resolve "$API_HOSTNAME:443:$MANAGER_PUBLIC_IP"` to distinguish a
     DNS problem from an API problem (public failure is a WARN with DNS/SG hints).
   `:80` is not health-checked because it only serves ACME and redirects to HTTPS.
   If `GITHUB_PAGES_ORIGIN` differs from `https://davidk4leido5.github.io`, it overrides
   `CORS_ORIGINS` on the gateway Deployment.
   **Private GHCR packages**: export `GHCR_TOKEN=<PAT with read:packages>` (and optionally
   `GHCR_USERNAME`, default `davidk4leido5`) before running; the script creates
   `ecommerce/ghcr-pull` and patches the `ecommerce/default` ServiceAccount so pods and
   Jobs inherit `imagePullSecrets`. With public packages no token is needed.

### Manual verification after step 5

```bash
# Manager cluster: CAPI objects and controller health
kubectl -n capi get cluster,awscluster,kubeadmcontrolplane,machinedeployment,machine -o wide
kubectl get providers.clusterctl.cluster.x-k8s.io -A
kubectl -n capa-system logs deploy/capa-controller-manager --tail=50

# Workload cluster (use the generated kubeconfig)
export KUBECONFIG=~/ecommerce-aws-gcp-azure/infra/aws/generated/ecommerce-workload.kubeconfig
kubectl get nodes -o wide
kubectl get nodes -o custom-columns='NAME:.metadata.name,PROVIDER_ID:.spec.providerID'
kubectl -n kube-system get pods -l k8s-app=aws-cloud-controller-manager
kubectl -n kube-system get pods -l k8s-app=calico-node
kubectl -n nginx-gateway get pods
kubectl -n ecommerce get pods,hpa,gateway,svc
kubectl -n ecommerce get svc ecommerce-gateway-nginx -o jsonpath='{.spec.ports[?(@.port==80)].nodePort}{"\n"}'  # expect 30080
kubectl top nodes

# Self-hosted HTTPS API on the manager: TLS + cert + NodePort + gateway
# (manager IP is on loopback, so this resolves and connects locally; no -k)
curl -fsS "https://$API_HOSTNAME/healthz"
curl -fsS --resolve "$API_HOSTNAME:443:127.0.0.1" "https://$API_HOSTNAME/healthz"

# HTTP :80 redirects to HTTPS (and only serves ACME under /.well-known/acme-challenge/)
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' -H "Host: $API_HOSTNAME" http://127.0.0.1/

# TLS certificate details / expiry
echo | openssl s_client -connect "$API_HOSTNAME:443" -servername "$API_HOSTNAME" 2>/dev/null | openssl x509 -noout -subject -issuer -dates
```

From your laptop (public internet path; replace the API hostname if custom):

```bash
curl -fsS "$API_BASE_URL/healthz"                 # 200 {"status":"ok"}
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' "http://$API_HOSTNAME/healthz"  # 301 https://...
getent ahostsv4 "$API_HOSTNAME"                   # resolves to MANAGER_PUBLIC_IP
```

Storefront: open `GITHUB_PAGES_ORIGIN` (GitHub Pages). The browser calls the API at
`API_BASE_URL` (`https://API_HOSTNAME`); the gateway allows the Pages origin via
`CORS_ORIGINS`. Set the GitHub repository variable `API_BASE_URL` to the Terraform output
`api_base_url` (`gh variable set API_BASE_URL --body "$API_BASE_URL"`), then re-run the
Pages workflow. The Pages workflow renders `config.js` with `apiBaseUrl = API_BASE_URL`;
re-run it whenever `API_HOSTNAME` / `API_BASE_URL` changes (for example after an EIP
change changes the default sslip.io name).

### TLS / DNS / ACME troubleshooting

The API hostname must resolve to `MANAGER_PUBLIC_IP` and the manager must accept public
`:80` and `:443` for Let's Encrypt HTTP-01. Default `api.<EIP-with-dashes>.sslip.io` needs
no DNS setup; a custom `api_hostname` needs an `A` record -> `MANAGER_PUBLIC_IP` and an
ACME email (Terraform `acme_email`, else `budget_alert_email`).

```bash
# 1. Is the certificate issued and what is HAProxy serving?
sudo certbot certificates
sudo tail -100 /var/log/letsencrypt/letsencrypt.log
sudo tail -100 /var/log/ecommerce-bootstrap.log
curl -vk --resolve "$API_HOSTNAME:443:127.0.0.1" "https://$API_HOSTNAME/"   # exit 60 => self-signed still

# 2. Does DNS point at the EIP, and are 80/443 listening/reachable?
getent ahostsv4 "$API_HOSTNAME"                 # expect MANAGER_PUBLIC_IP
sudo ss -lntp | grep -E ':(80|443|6443)\b'     # haproxy should own 80/443/6443
sudo systemctl status haproxy haproxy-sync.timer certbot.timer acme-webroot.service --no-pager
curl -sS -o /dev/null -w '%{http_code}\n' -H "Host: $API_HOSTNAME" \
  "http://127.0.0.1/.well-known/acme-challenge/__probe__"   # expect 404, not 301/503

# 3. Re-run the idempotent manager bootstrap (retries ACME + reinstalls cert hook/reload)
sudo /usr/local/sbin/ecommerce-manager-bootstrap.sh

# 4. Manual issuance + deploy hook if bootstrap logs are not enough
sudo certbot certonly --webroot --webroot-path /var/www/certbot -d "$API_HOSTNAME" \
  --email "<acme_email or budget_alert_email from terraform.tfvars>" --agree-tos \
  --non-interactive --no-eff-email --keep-until-expiring
sudo /etc/letsencrypt/renewal-hooks/deploy/haproxy-api-cert.sh
```

Common causes: DNS not pointing at `MANAGER_PUBLIC_IP` (custom `api_hostname` A record
missing/wrong; sslip.io name derived from an old EIP); manager SG missing `tcp/80` or
`tcp/443` from `0.0.0.0/0` (ACME HTTP-01 needs public `:80`); Let's Encrypt rate limits
after repeated failed attempts; HAProxy reload not run after a manual certbot issuance.
After fixing DNS or SG, wait ~1 minute and re-run bootstrap or preflight. `:80` returning
`301` is expected; a `502/503` over a valid certificate before step 5 just means the
workload/NGF backends are not up yet.

## Local validation performed (no AWS access)

All validation used synthetic Terraform outputs (same shape as `aws-outputs.env`) and
tools under the gitignored `.tools/` directory; no AWS/terraform/curl-to-AWS command was
run.

* **Kustomize**: `kubectl kustomize infra/k8s/overlays/aws` (15 resources) and
  `.../overlays/local` (22 resources) both build. AWS output inspected for GHCR images
  (`ghcr.io/davidk4leido5/ecommerce-{gateway,inventory,payments}:latest`),
  `imagePullPolicy: Always` on all 3 Deployments + 3 migration Jobs, `CORS_ORIGINS`,
  DB secret references, and absence of local Postgres resources. Local overlay unchanged.
* **kubeconform v0.8.0 (strict)**: all 16 rendered CAPI/CAPA resources valid against
  JSON schemas generated from the official CAPI v1.15.0 core/bootstrap/control-plane and
  CAPA v2.13.1 CRDs (owner enum keys `apiserver-lb`/`lb`/`controlplane`/`node`, KCP
  certSANs, `publicIP`, CRS `addons.cluster.x-k8s.io/v1beta1`, ...). Built-in resources
  validated against kubeconform's upstream Kubernetes schemas: AWS overlay 15/15 valid,
  local overlay 22/22 valid, Cluster Autoscaler add-on 5/5 valid, embedded AWS CCM
  manifest (extracted from the CRS ConfigMap) 5/5 valid.
* **Helm**: `helm template` of NGF chart 2.9.2 with `ngf-values.yaml` (pulled from
  `oci://ghcr.io/nginx/charts/nginx-gateway-fabric:2.9.2`) renders GatewayClass `nginx`,
  NginxProxy `service.type=NodePort`, `nodePorts: [{listenerPort: 80, port: 30080}]`,
  `externalTrafficPolicy: Cluster`, and 12/12 resources valid with kubeconform.
  `metrics-server` chart 3.14.0 with `metrics-server-values.yaml` renders
  `--kubelet-insecure-tls` (9/9 valid). (A single-item `--set args={...}` was found to
  fail on the metrics-server chart, hence the values file.)
* **Scripts**: `bash -n` passes on all 9 scripts; ShellCheck v0.12.0 `-x -S warning`
  is clean on all 9. `render-cluster.sh` was exercised end-to-end with synthetic outputs
  and renders the expected endpoint, subnets, certSANs, hosts entries, SG overrides and
  instance profiles. `preflight.sh` was exercised with mocked AWS/kubectl/systemctl/
  curl/getent/pgrep and a mock `/etc/hosts`: (a) valid outputs + DNS->EIP + trusted TLS
  (503 before the workload exists) + :80 301 + ACME probe 404 -> exit 0; (b) certbot
  still running + self-signed TLS -> INFO with next step, exit 0; (c) self-signed TLS
  after bootstrap finished -> FAIL/exit 1; (d) DNS resolving elsewhere -> FAIL/exit 1.
  `deploy-app.sh` was run end-to-end with a mocked kubectl and curl: migrations,
  NodePort 30080 assertion, manager-local `--resolve` healthz and public `--retry`
  healthz all succeeded (exit 0); a mismatched `API_BASE_URL` failed fast before any
  cluster call (exit 1). `init-rds.sh` was exercised
  end-to-end against a temporary local PostgreSQL 17 container with mocked
  `aws`/`kubectl`/`psql`: it created `gateway_db`/`inventory_db`/`payments_db` owned by
  `gateway_app`/`inventory_app`/`payments_app`, verified DDL as `gateway_app`, wrote
  chmod-600 credentials, created the three Kubernetes Secrets, and an idempotent re-run
  reused the same passwords. No live AWS, Terraform or public Let's Encrypt request was
  made during validation.
* **Endpoint cleanup**: no references to the retired CDN output names remain in
  `infra/aws/capi`, `infra/aws/scripts` (excluding aws-down/up owned by aws-ops-dev),
  `infra/aws/addons` or `infra/k8s/overlays/aws`; scripts consume only `API_BASE_URL` /
  `API_HOSTNAME`.
* **Not validated live (requires AWS)**: actual EC2 provisioning, CAPA AMI lookup in
  ap-southeast-1, IAM bootstrap, RDS connectivity, HAProxy sync against real Machines,
  Let's Encrypt issuance/renewal over public :80/:443, NGF/Calico/CCM readiness, GHCR
  visibility, and Cluster Autoscaler EC2 scale-out.

## Known limitations and open questions

1. **RDS in default VPC**: the user's existing `database-1` (172.31.19.109) cannot be
   reached from the 10.30.0.0/16 VPC. If the user insists on reusing it, the Terraform
   wiring (`RDS_ENDPOINT`, `RDS_MASTER_SECRET_ARN`) would need VPC peering or the
   workload/manager would need to live in the default VPC. The scripts are agnostic: they
   read RDS_* from `aws-outputs.env`; only the network path would change.
2. **Private GHCR packages**: default runbook assumes the three packages are public.
   Until then, `deploy-app.sh` with `GHCR_TOKEN` works via `ghcr-pull` + default
   ServiceAccount patch; add-on installs do not touch app images.
3. **CAPA AMI availability and architecture**: the lookup is per exact Kubernetes patch
   version, region and architecture. CAPA's Ubuntu 24.04 AMIs are x86_64 only, so the
   workload nodes use `t3.micro` service workers, a `t3.small` platform worker and a `t3.small` control plane; `preflight.sh` requires an x86_64 AMI and prints
   alternatives; `KUBERNETES_VERSION` can be overridden without editing templates. If
   you must use arm64 `t4g` nodes, build a custom Ubuntu 24.04 arm64 AMI (image-builder)
   and add the kubeadm/containerd install to `preKubeadmCommands`, or set
   `AWSMachineTemplate.spec.template.spec.ami.id` to a Canonical arm64 AMI with a
   bootstrap install step. If no x86_64 AMI exists for a version, pick another version
   or build a custom AMI.
4. **Self-hosted TLS / public exposure**: HAProxy on the single manager terminates TLS
   directly on :443 and answers ACME on :80, so the manager SG must allow `tcp/80` and
   `tcp/443` from `0.0.0.0/0`. This replaces managed CDN TLS/WAF/caching; there is
   no WAF or CDN in front of the API (API responses are not cached). Default
   `api.<EIP-with-dashes>.sslip.io` depends on the public sslip.io wildcard DNS service
   (no SLA); a custom `api_hostname` needs an `A` record -> `MANAGER_PUBLIC_IP` and an
   ACME email. Let's Encrypt HTTP-01 requires DNS to resolve to the EIP and port 80 to be
   publicly reachable; issuance/renewal can fail on DNS/SG mistakes or hit LE rate limits.
   Certificates renew via `certbot.timer` (90-day LE certs); if renewal fails the cert
   expires and browsers reject the API. Changing the EIP changes the default sslip.io
   hostname: re-run `terraform apply`, re-issue the cert (bootstrap runs automatically),
   update the GitHub `API_BASE_URL` variable and re-run Pages. The manager is the single
   TLS termination point and a single point of failure for the API.
5. **Single control plane**: 1 x t3.small means a control-plane replacement or AZ
   event causes API downtime until KCP recreates it. Fine for a learning/demo cluster;
   raise `KubeadmControlPlane.spec.replicas` to 3 for production (needs 3 subnets/AZs or
   multi-AZ public subnets; HAProxy tolerates multiple backends).
6. **CAPI v1.16 removes v1beta1**: this setup uses v1beta1 core/bootstrap/control-plane
   objects because CAPA v2.13.1 implements the v1beta1 contract. Before upgrading CAPI
   to v1.16, move to a CAPA release implementing the v1beta2 contract and switch the
   Cluster/KCP/MachineDeployment/KubeadmConfigTemplate manifests to v1beta2.
7. **Cluster Autoscaler + two-pods-per-VPS** is installed by default (open-source,
   on the manager). The earlier one-pod-per-VPS layout was exercised live on 2026-12-17,
   and the current two-pods-per-VPS revision was exercised live later the same day:
   gateway 1->2 and inventory 1->2 packed on the first VPS, 2->4/2->3 Pending triggered
   `TriggeredScaleUp`, two new `t3.micro` nodes joined (`ip-10-30-0-65` gateway,
   `ip-10-30-0-47` inventory), all 4 pods per service became Ready, and scale-in returned
   to the 5-node baseline. The 20:23 run verified the `DB_POOL_MAX` cap and the 08:43
   cached run verified the catalog cache; the payments HPA, 320 VUs, the HPA
   `minReplicas: 2` baseline and the worker image pre-pull are still not live-tested. It
   scales MachineDeployments only after HPA-scaled pods stay Pending. The AWS overlay
   uses 750m CPU requests / 1500m limits, HPA min 2 / max 4 and a 60% target for each of
   gateway, inventory and payments (`payments-hpa.yaml` is AWS-only; base local starts
   gateway/inventory at 1 and keeps payments at 1). It pins
   each app Deployment/Job to its pool with `nodeSelector: ecommerce.microservice=<pool>`
   and removes required anti-affinity. A 2 vCPU `t3.micro` (2000m allocatable) minus
   Calico's 250m DaemonSet request leaves 1750m for app pods: 2 x 750m = 1500m fits, a
   3rd 750m pod does not (2250m > 1750m). Baseline 2 replicas therefore pack onto the
   first VPS with no new node and no extra EC2 cost; when HPA asks for a 3rd replica, it
   stays Pending and Cluster Autoscaler raises that service's MachineDeployment 1 -> 2, CAPA launches a new
   `t3.micro`, and the 3rd and 4th replicas schedule there (2 per VPS). MachineDeployment
   bounds are gateway-md 1-2, inventory-md 1-2, payments-md 1-2, platform-md 1-1:
   baseline 3 service `t3.micro` + 1 `t3.small` platform, max 6 service `t3.micro` +
   platform. Rolling updates use maxSurge 0 / maxUnavailable 1 so a single-node pool
   never creates a 3rd Pending pod (maxSurge 1 would trigger CA during a normal rollout).
   Each worker KubeadmConfigTemplate for gateway, inventory and payments also runs a
   non-blocking `preKubeadmCommands` `systemd-run ... ctr -n k8s.io images pull ...` job at
   bootstrap; it overlaps kubeadm join, retries 5 times, and a failure is harmless. It
   applies only to new workers created after the CAPI template is rendered and applied
   (existing nodes keep running); no warm spare or prewarm node is used.
   Each MachineDeployment has `capacity.cluster-autoscaler.kubernetes.io/` annotations:
   `cpu: 1750m` (fits two 750m pods, not a third), `memory: 768Mi` (1600Mi and t3.small
   for platform), `labels: ecommerce.microservice=<pool>`. The CAPI provider's scale-up
   template node needs capacity to be eligible and the labels annotation to match
   nodeSelector-pinned Pending pods; without the labels annotation it would only see
   standard arch/os/zone labels and never pick the pool.
   `--node-group-auto-discovery=clusterapi:namespace=capi,clusterName=ecommerce-workload`
   and the MD min/max annotations are already in the manifests. Opt out with
   `--without-cluster-autoscaler` (HPA-only pod scaling). The per-service max 2 VPS
   (4 replicas, 2 per VPS) is a cost ceiling: raise both the HPA maxReplicas and the
   matching MD max-size together. HPA target is 60% of CPU request (450m per pod);
   adjust in hpa.yaml / payments-hpa.yaml and the overlay if live load shows scaling too
   early or too late.
8. **HAProxy sync timing**: backends update every 10s from CAPI Machines' InternalIPs.
   Right after machines appear, `:6443` and `:443` may briefly return 503 until the sync
   tick runs (`sudo systemctl start haproxy-sync.service` forces a refresh).
9. **No EBS CSI / storage class**: the apps need no persistent volumes (RDS is external).
   If PVCs are added later, install the AWS EBS CSI driver and its IAM policy
   (`ControlPlane.EnableCSIPolicy` in clusterawsadm config).
10. **cloud-init/kube-proxy**: kubeadm defaults are used for kube-proxy (iptables mode) and
    CoreDNS; no service CIDR conflict with the VPC or Calico pod CIDR.
11. **Node placement**: worker MachineDeployments do not set `failureDomain`, so CAPA
    places all workers in the first public subnet (10.30.0.0/24); control-plane failure
    domains may spread across both public subnets. Each pool (gateway/inventory/payments/
    platform) is identified by the node label `ecommerce.microservice=<pool>`, not by AZ;
    app pods only run in their own pool; CPU requests fit two app pods per service VPS
    (no anti-affinity), and a 3rd replica triggers a second VPS. CoreDNS is pinned to `platform-md` by `install-addons.sh`; Calico and
    kube-proxy remain DaemonSets on every node. This is fine for the demo; add
    `failureDomain: ap-southeast-1a/1b` per MD to spread workers.

## Files

```
infra/aws/capi/
  README.md                      this runbook + design notes
  preflight.sh                   read-only pre-apply checks incl. API DNS/TLS/:80/:443 (run on manager)
  render-cluster.sh              envsubst render of the template -> generated/capi-rendered/cluster.yaml
  templates/cluster.yaml.tpl     Cluster, AWSCluster, KCP, AWSMachineTemplates, KubeadmConfigTemplates,
                                 MachineDeployments, CRS + AWS CCM ConfigMap
infra/aws/scripts/
  lib.sh                         env loading, logging, wait helpers
  install-capi-tools.sh          clusterctl v1.15.0 + clusterawsadm v2.13.1, IAM bootstrap, clusterctl init
  apply-cluster.sh               apply manifests + wait for workload kubeconfig
  install-addons.sh              Calico, CCM/nodes wait, CoreDNS pin, Gateway API, NGF, metrics-server, Prometheus, CA (default; opt-out flag)
  install-cluster-autoscaler.sh  Cluster Autoscaler on the manager (installed by default; standalone reinstall)
  init-rds.sh                    RDS DBs/users + ecommerce DB Secrets
  deploy-app.sh                  AWS overlay deploy, migrations, direct-HTTPS API verification
infra/aws/addons/
  ngf-values.yaml                NGF 2.9.2 Helm values (NodePort 30080, externalTrafficPolicy Cluster)
  metrics-server-values.yaml     metrics-server chart 3.14.0 args (--kubelet-insecure-tls)
  prometheus.yaml                Prometheus v3.17.0 on platform: RBAC, scrape config, Deployment, Service
  cluster-autoscaler.yaml        Cluster Autoscaler manifest (CAPI provider; deployed on the manager)
infra/k8s/overlays/aws/
  kustomization.yaml             AWS overlay over ../../base (GHCR images, CORS, Always pull)
infra/aws/generated/             gitignored: aws-outputs.env, kubeconfigs, RDS app creds, addon cache
```

HAProxy TLS/ACME, certbot, the Let's Encrypt deploy hook and the manager security groups
live in Terraform/cloud-init (`infra/aws/terraform`, owned by aws-infra-dev); this
directory consumes `API_BASE_URL` / `API_HOSTNAME` and the resulting HTTPS endpoint.
Lifecycle scripts (`aws-up.sh` / `aws-down.sh`) live in `infra/aws/scripts` and are owned
by aws-ops-dev.
