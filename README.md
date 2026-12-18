# ecommerce-aws-gcp-azure

A self-hosted ecommerce microservices showcase. The demo storefront brand is **Northstar Supply**. The repository targets both local Docker Desktop Kubernetes and AWS, with a GitHub Pages storefront, a self-hosted EC2/K3s + CAPI/CAPA workload cluster, and Amazon RDS PostgreSQL.

Three NestJS microservices talk over gRPC, run behind Gateway API + NGINX Gateway Fabric, store data in Postgres (one database per service), autoscale pods with HPA (and, on AWS, add/remove EC2 workers with CAPI/CAPA and the open-source Cluster Autoscaler), and are served by a React storefront plus a live React operations dashboard showing the infrastructure, metrics, logs and autoscaling events. Local monitoring is a trimmed Prometheus/Grafana stack; AWS uses a lightweight Prometheus on the platform node with the ops dashboard at `/ops` behind HAProxy basic auth. The local phase is live-verified; the AWS phase is implemented as Terraform, CAPI/CAPA manifests, bootstrap scripts, and GitHub Actions, was exercised live on 2026-12-17 and 2026-12-18, and is run step by step by you via [docs/aws-deployment.md](docs/aws-deployment.md). Current live results and remaining gaps are under Validation below.

## Stack

| Piece | Choice |
|---|---|
| Services | NestJS 12 (TypeScript), gRPC internal calls, REST gateway |
| Frontend | React 19 + Vite 8 + TypeScript SPA (`apps/ecommerce-web`): Northstar Supply storefront + live `/ops` operations dashboard; built and deployed by GitHub Actions to GitHub Pages (storefront) and served by the gateway at `/ops/` (dashboard) |
| Data | PostgreSQL 17 in-cluster, Drizzle ORM + migrations, one DB per service |
| Orchestration | Docker Desktop Kubernetes (single node, `docker-desktop` context) |
| Ingress | Gateway API v1.7.0 + NGINX Gateway Fabric 2.9.2 |
| Scaling | Local: HPA (CPU) with metrics-server (gateway 1-2, inventory 1-3, payments fixed at 1). AWS: up to two app pods per `t3.micro` micro VPS (750m CPU request each, 1500m limit) in a dedicated pool per microservice, plus a `t3.small` platform node; HPA min 2 / max 4 pods at 60% CPU for all three services (baseline 2 pods packed on one VPS per service); new workers pre-pull their service image in the background at bootstrap; open-source Cluster Autoscaler scales the matching CAPI MachineDeployment when a 3rd replica stays Pending (3 service micro VPS at baseline, up to 6; 4-7 workers total). HPA min 2 and pre-pull are implemented, not yet live-tested |
| Observability | Local: kube-prometheus-stack (Prometheus + Grafana), provisioned dashboard, PodMonitor. AWS: lightweight Prometheus v3.17.0 on the platform node (app `/metrics`, 6 h / 350 MB retention) + gateway ops API (`/api/ops/overview`, `/metrics`, `/logs`) + live React `/ops` dashboard; logs stream from the Kubernetes pod-log API; no Loki or Grafana on AWS |
| Load test | k6 |
| Package manager | pnpm workspace (apps + packages) |
| AWS target | React storefront on GitHub Pages, live React ops dashboard at `/ops` behind HAProxy basic auth, lightweight Prometheus on the platform node, self-hosted HTTPS API on the manager (HAProxy + Let's Encrypt), EC2/K3s manager + CAPI/CAPA kubeadm workload cluster, RDS PostgreSQL |
| Delivery | GitHub Actions (CI, GHCR images, GitHub Pages React build) |

## Architecture

```text
Browser / k6
    |  HTTP  http://localhost:8080 (port-forward)
    v
NGINX Gateway Fabric data plane
    |  Gateway API: Gateway ecommerce-gateway -> HTTPRoute ecommerce
    v
gateway (http :3000) ----------------> gateway_db
    |  gRPC
    +--> inventory (:50051) -----------> inventory_db
    +--> payments (:50051) ------------> payments_db
                                    (mock provider by default, Stripe test adapter optional)
```

| Service | Folder | Protocol | Responsibility |
|---|---|---|---|
| gateway | `apps/ecommerce-gateway` | HTTP :3000 | Serves the React SPA, catalog, checkout orchestration, orders, metrics, read-only `/api/ops/*` dashboard API |
| web | `apps/ecommerce-web` | static SPA | React 19 + Vite storefront (Northstar Supply) and `/ops` operations dashboard |
| inventory | `apps/ecommerce-inventory` | gRPC :50051, HTTP :3000 for health/metrics | Stock, atomic reservations, confirm/release |
| payments | `apps/ecommerce-payments` | gRPC :50051, HTTP :3000 for health/metrics | Idempotent payments, mock + Stripe providers |
| contracts | `packages/contracts` | proto + TS types + demo catalog | Shared gRPC contracts and seed catalog |

Checkout saga: create order -> reserve stock -> create payment -> confirm stock (paid) or release stock / fail order.

## AWS deployment

The AWS path is implemented in this repo and run with CLI + Terraform, not the console. Visual map of the AWS components and connections: [docs/aws-infrastructure-map.png](docs/aws-infrastructure-map.png). Start with the step-by-step [AWS deployment guide](docs/aws-deployment.md); the component details live in [infra/aws/terraform/README.md](infra/aws/terraform/README.md), [infra/aws/capi/README.md](infra/aws/capi/README.md), and [infra/aws/addons/README.md](infra/aws/addons/README.md).

- **Storefront (React):** `apps/ecommerce-web` (Vite + React 19 + TypeScript) is built and deployed to GitHub Pages at `https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/` by `.github/workflows/frontend-pages.yml` (`pnpm --filter @ecommerce/web build`, then `scripts/build-pages.mjs`). The API base is configured with the `API_BASE_URL` repository variable (`terraform output -raw api_base_url`).
- **Ops dashboard and observability (Option B):** the same React SPA includes `/ops`, served by the gateway at `https://$API_HOSTNAME/ops/` behind HAProxy basic auth. It reads `GET /api/ops/overview` (live nodes/VPS, pods, HPAs, deployments, events from the Kubernetes API plus metrics-server), `GET /api/ops/metrics` (fixed PromQL series for gateway/inventory/payments) and `GET /api/ops/logs` (live pod logs via the Kubernetes API). Lightweight Prometheus (`infra/aws/addons/prometheus.yaml`, installed by `install-addons.sh`) runs on the platform node and scrapes the app pods' `/metrics`; there is no Loki or Grafana on AWS. HAProxy basic auth protects `/ops*` and `/api/ops*` only; the bootstrap generates the credentials and `aws-up.sh` saves them to gitignored `infra/aws/generated/ops-basic-auth.txt` (username `ops`, 128-bit random password). Pages `/ops` redirects to the API origin `/ops/` because GitHub Pages cannot enforce server-side auth. See [docs/ops-api-contract.md](docs/ops-api-contract.md). Preview of the dashboard (scaled-out payments state, rendered from mocked API responses): [docs/ops-dashboard-preview.png](docs/ops-dashboard-preview.png) and [baseline](docs/ops-dashboard-baseline.png).
- **Live tests (live-tested 2026-12-17 and 2026-12-18):** the suite and scripts are ready for the next run: [docs/aws-test-plan.md](docs/aws-test-plan.md). One command runs the whole sequence after `aws-up.sh`: `powershell -NoProfile -ExecutionPolicy Bypass -File infra/qa/aws-live-run.ps1` (smoke gate -> browser acceptance -> watcher + k6 node-scale -> scale-in wait, with logs/evidence under `infra/aws/generated/live-test-<timestamp>/`). `node infra/qa/aws-smoke.mjs --wait 480` is the read-only acceptance gate (HAProxy auth boundary, React SPA, `/api/ops/*`, Prometheus samples, logs, CORS, Pages config/redirect); `node infra/qa/aws-browser-check.mjs` runs Playwright against the live Pages storefront (one checkout) and `/ops/` behind Basic Auth; `node infra/qa/aws-watch.mjs --duration 900` records the HPA/CA node timeline; k6 `run.ps1` accepts `-HoldSeconds 360` for the node-scale run. They were validated locally against mocks before the first live run, then exercised live on 2026-12-17: the 19:05 load run recorded the two-pods-per-VPS scale-out, including `EVENT [TriggeredScaleUp]` in the watcher. A separate read-only live browser check (`--skip-checkout`) passed 21/21 against the live Pages storefront and the `/ops/` dashboard. 160 VUs is the regression profile; `-PeakVus 240` or `320` is the optional capacity run. The 20:23 pool-cap run, the 22:07 240 VU cached run and the 08:43 160 VU cached run are recorded under Validation below; 320 VUs remains unmeasured. The HPA min 2 baseline and worker pre-pull changes are implemented but await a live retest.
- **Images:** `.github/workflows/images.yml` builds and pushes `ghcr.io/davidk4leido5/ecommerce-{gateway,inventory,payments}:latest` to GHCR (make the packages public, or provide a `read:packages` token).
- **Infrastructure:** `infra/aws/terraform` creates the VPC, manager EC2/K3s, self-hosted HTTPS on the manager (HAProxy + Let's Encrypt/certbot, no CloudFront), RDS PostgreSQL, IAM, and optional AWS Budget. CAPA creates the workload cluster's EC2 instances plus one internal classic ELB for its kubeadm API server (required by CAPA; the public entry point remains the manager HAProxy on :443). `infra/aws/capi` + `infra/aws/scripts` create the CAPI/CAPA workload cluster, add-ons, RDS databases/users, and deploy the app. `infra/k8s/overlays/aws` is the AWS Kustomize overlay.
- **Lifecycle:** `bash infra/aws/scripts/aws-down.sh` tears down the workload cluster, CAPA CloudFormation stack, and Terraform baseline to stop all charges; `bash infra/aws/scripts/aws-up.sh` recreates everything, redeploys the app, and updates the Pages `API_BASE_URL`. Both are resume-friendly and prompt before destructive or billable actions.
- **Cost:** roughly USD 150-155/month on demand in `ap-southeast-1` for the baseline stack (manager `t4g.small` arm64, control plane `t3.small`, three `t3.micro` service micro VPS and one `t3.small` platform node, one internal classic ELB for the API server, EBS, RDS `db.t4g.micro`, public IPv4). Prometheus and the ops dashboard add no EC2: Prometheus is a small pod on the existing platform node and the dashboard is served by the gateway. The platform node now carries NGF, CoreDNS, metrics-server and Prometheus in 2 GiB; watch memory under load. Every service is capped at 4 replicas (2 pods per VPS) for now, so Cluster Autoscaler can add at most three more `t3.micro` service nodes (one each for gateway, inventory and payments; 3 -> 6 service micro VPS, 4 -> 7 workers total), and only once a 3rd replica stays Pending. Each extra micro VPS is roughly USD 14/month on demand while it exists (EC2 plus its 20 GB EBS volume and public IPv4) and is removed after demand drops; a full scale-out peaks near USD 190-195/month. All three EC2 instance types are Free Tier eligible. CAPA's Ubuntu 24.04 AMIs are x86_64 only, which is why workers and control plane use `t3.micro`/`t3.small` while the manager uses `t4g.small`. The optional `$100` AWS Budget is an alert only, not a hard cap; tear down when idle.
- **Validation:** the AWS assets are statically validated (Terraform `fmt`/`validate`/mocked `test`, cloud-init and HAProxy container tests, kubeconform, Kustomize, ShellCheck, bash syntax) and were exercised end to end in a live AWS account on 2026-12-17: Terraform apply, manager bootstrap with Let's Encrypt TLS, CAPI/CAPA workload cluster (internal classic ELB, 1 control plane + 3 workers on the earlier shared `t3.small` layout), add-ons, RDS databases/users, app deployment, the earlier vanilla GitHub Pages storefront loading products from the self-hosted API in a headless browser, and an API checkout with a paid order. For the React rewrite revision (commit `63e54b6`), GitHub Actions CI, the GHCR image build and the React Pages workflow all ran green on 2026-12-17: the live GitHub Pages site now serves the React bundle (`https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/`) with `apiBaseUrl=https://api.54-254-216-37.sslip.io` and `basename=/ecommerce-aws-gcp-azure`, and the gateway image now contains the built React SPA. That API hostname targets the torn-down stack, so the storefront will show its normal offline/error states until the next `aws-up.sh`. The `aws-down.sh` lifecycle script was run live on 2026-12-17 and the account verified clean (no EC2/EBS/EIP/RDS/ELB/CloudFormation/VPC/budget left). **Live on 2026-12-17 (19:05 run):** the two-pods-per-VPS layout was exercised live. HPA 1->2 packed two pods on the first VPS; gateway 2->4 and inventory 2->3 replicas stayed Pending with `FailedScheduling ... Insufficient cpu` (no anti-affinity); the watcher recorded `EVENT [TriggeredScaleUp]` for gateway at 19:07:06 and inventory at 19:07:24, then `NODE +` for gateway `ip-10-30-0-65` and inventory `ip-10-30-0-47`; all 4 gateway pods were Ready at 19:08:35 and all 4 inventory pods at 19:09:24, two app pods per VPS. Scale-in returned to the 5-node baseline: the watcher window ended at 19:18:24 while the last gateway node was still draining (final watcher snapshot gateway=2, inventory=1), and a post-watcher kubectl check at 19:27 confirmed exactly 5 workload nodes and CAPI MachineDeployments gateway-md, inventory-md, payments-md and platform-md each at 1/1/1 (surviving gateway/inventory nodes `.65`/`.47`). A separate read-only live Playwright run (`aws-browser-check.mjs --skip-checkout`) after a label-regex fix passed 21/21 checks in 5.3s against the live Pages storefront and `/ops/` dashboard behind HAProxy basic auth (no order placed; no saved log in the 19:05 evidence dir). The gateway `/api/ops/*` endpoints against the real cluster (in-cluster ServiceAccount HTTPS, metrics-server payloads, Prometheus responses, pod-log streams), dashboard topology and auth boundary were exercised live, and lightweight Prometheus scraping works. The 19:05 k6 run sent 395,656 requests (898.5 req/s average, peak rolling 1,258 req/s); median was 74.85 ms and aggregate p95 242.3 ms, with 1,719 failed requests (0.43%), all `/api/products` HTTP 502. Cause was RDS connection exhaustion, not gRPC balancing: 8 loaded gateway/inventory pods at the old default `pg` Pool max of 10 could hold 80 connections against `db.t4g.micro` `max_connections=79` with 3 superuser-reserved (about 76 usable). CloudWatch `DatabaseConnections` peaked at 80 and RDS CPU at 68.5%; the earlier 4-pod layout used 40 connections and had 0 errors. Inventory gRPC split evenly (~313 calls/s per pod) and gateway pods served about 300-342 req/s each. The fix caps each runtime `pg` Pool with `DB_POOL_MAX` (default 5, positive integer, invalid fails startup): 8 loaded pods x 5 = 40 and the 12-pod HPA maximum x 5 = 60, under the ~76 usable budget. **Pool cap verified live (20:23 run, 2026-12-17):** 368,279 requests at 160 VUs (836.4 req/s average, 1,188 req/s peak), 5 failed requests (0.0014%), CloudWatch `DatabaseConnections` max 40, RDS CPU 37.6%, gateway 5xx 0, inventory gRPC errors 0; the earlier 1,719 HTTP 502s did not recur. **Catalog cache verified live (08:43 run, 2026-12-18):** 442,898 requests at 160 VUs (1,005.8 req/s average, about 1.3k peak, 6 failed requests, 12 failed checks, 99.99% checks), aggregate HTTP median 70.21 ms / p95 182.14 ms, steady plateau p95 below 50 ms after scale-out. The 22:07 cached 240 VU run sent 548,777 requests (1,246.2 req/s average, 1 failed request); Prometheus 1m peak was 1,811.9 req/s (30s peak 1,848). 320 VUs is unmeasured. **Cold-start findings (08:43, before the new HPA min 2 and pre-pull):** baseline 08:43:34 with HPA 1/1; gateway 1->2 at 08:44:44 (Ready 08:44:55), 2->3 at 08:44:58, `TriggeredScaleUp` 08:45:22, `NODE +` 08:45:50, pods scheduled 08:46:17, image pull 08:46:28 to 08:48:08 (1m40s including waiting; actual pull 810ms), 4/4 Ready at 08:48:16/18; inventory 3rd Ready 08:47:03, but HPA requested the 4th only at 08:48:44 (Ready 08:48:56); k6 ended about 08:50:54. Node launch/join was fast (about 28s from `TriggeredScaleUp` to `NODE +`); image pull and HPA sequencing were the delays. **Implemented, not yet live-tested:** HPA `minReplicas: 2` for gateway/inventory/payments (two pods packed on the service's first VPS, no extra baseline EC2; 60% target and max 4 unchanged; 3rd replica Pending still triggers CA 1->2), and worker bootstrap image pre-pull for gateway/inventory/payments via KubeadmConfigTemplate `preKubeadmCommands` (`systemd-run --no-block` + `ctr -n k8s.io images pull` with 5 retries, overlapping kubeadm join; failures harmless). Pre-pull applies only to workers created after the CAPI template is re-rendered and applied; no warm spare or prewarm node is used. **Still not exercised live:** `aws-up.sh` end to end; the payments HPA/pool under checkout load (products-only load exercises gateway and inventory); the HPA min 2 and worker pre-pull changes; 320 VUs. No PgBouncer is deployed; it only becomes relevant if scaling beyond the RDS connection budget. Locally, `pnpm check` passes (typecheck, 320+ tests including 79 gateway ops tests and 60 web tests, build), kubeconform validates 19 CAPI + 7 Prometheus + 20 AWS overlay + 24 local overlay resources, ShellCheck and Terraform fmt/validate/tests are clean, and Playwright checks against mocked ops APIs verified the dashboard at desktop and mobile widths.

## Prerequisites

- Windows with Docker Desktop and its Kubernetes cluster enabled (`kubectl config current-context` = `docker-desktop`)
- Node.js 24 and pnpm 12.6
- `kubectl` on PATH
- Helm 4.x and k6 2.x. Scripts look in `.tools/` first, then PATH. You can either install them (for example `winget install --id Helm.Helm -e` and `winget install --id GrafanaLabs.k6 -e`) or place `helm.exe` and `k6.exe` in `.tools/` (gitignored).

## Quick start

From the repo root:

```powershell
pnpm install
pnpm local:up        # build images, install add-ons, deploy the stack from a clean state
pnpm observe:install # install trimmed kube-prometheus-stack + PodMonitor + dashboard
```

Open the storefront:

```powershell
kubectl -n ecommerce port-forward svc/ecommerce-gateway-nginx 8080:80
# then open http://localhost:8080
```

Open Grafana (local demo credentials):

```powershell
kubectl -n monitoring port-forward svc/monitoring-grafana 3001:80
# http://localhost:3001  admin / admin  ->  Dashboards -> Ecommerce Showcase
```

Prometheus:

```powershell
kubectl -n monitoring port-forward svc/monitoring-kube-prometheus-prometheus 9090:9090
# http://localhost:9090
```

## Load test and autoscaling demo

With the storefront port-forward on `localhost:8080` running:

```powershell
pnpm load                              # default k6 load profile (~2 min, ~80 VUs, low checkout rate)
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -Mode smoke   # one quick request
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -CheckoutRate 0  # HPA-only, no stock consumed
```

Expected HPA behavior during the default load:

- `gateway-hpa`: 1 -> 2 replicas at 60% CPU target
- `inventory-hpa`: 1 -> 3 replicas at 60% CPU target
- `payments`: fixed at 1 replica (no HPA)
- After load stops, both return to 1 replica (scale-down stabilization plus HPA poll delay; roughly 1-2 minutes)

```powershell
kubectl -n ecommerce get hpa
kubectl -n ecommerce get pods -o wide
kubectl -n ecommerce get events --sort-by=.lastTimestamp | Select-Object -Last 20
```

On AWS, each microservice runs its own dedicated `t3.micro` micro VPS pool (`gateway-md`, `inventory-md`, `payments-md`), with up to two app pods per VPS. The AWS overlay pins each service's pods and migration Job to its pool with `nodeSelector: ecommerce.microservice=<pool>` and has no required anti-affinity. Each pool's nodes get that label at kubeadm join; the CAPI MachineDeployments carry matching capacity/labels annotations for Cluster Autoscaler. All three services have an HPA (min 2, max 4 replicas, 60% CPU target, 750m request / 1500m limit). Baseline is 2 replicas packed onto the first VPS of each service (2 x 750m = 1500m fits the 1750m pod capacity), so baseline still uses 3 service micro VPS and adds no EC2 cost. When a service's average pod CPU exceeds 450m, HPA asks for a 3rd replica (it may jump to 4): the extra pod stays `Pending` (3 x 750m = 2250m does not fit), Cluster Autoscaler raises that service's pool from 1 to 2, and CAPA launches one more `t3.micro` where the 3rd and 4th pods schedule (2 per VPS). When load stops, HPAs return to 2, and Cluster Autoscaler drains/removes the extra node after about 2 minutes. Baseline: 3 service micro VPS + 1 `t3.small` platform node (NGF, CoreDNS, metrics-server). Maximum: 6 service micro VPS + platform. Per-service max 2 VPS (4 replicas, 2 per VPS) is a cost cap, raised by editing both the HPA maxReplicas and the MachineDeployment max-size. Rolling updates use maxSurge 0 / maxUnavailable 1 so a third pod never appears during a rollout on a single-node pool (maxSurge 1 would trigger Cluster Autoscaler). The earlier one-app-pod-per-VPS layout (required anti-affinity, 500m requests, HPA max 2) was exercised live on 2026-12-17 after adding the missing CAPA `awsmachinetemplates` read RBAC to Cluster Autoscaler; that sizing is superseded by the two-pods-per-VPS layout above. The two-pods-per-VPS path was exercised live on 2026-12-17: HPA 1->2 packed two pods on the first VPS, gateway 2->4 and inventory 2->3 replicas went Pending (Insufficient cpu), the watcher recorded `TriggeredScaleUp` for gateway and inventory, `NODE +` added `ip-10-30-0-65` and `ip-10-30-0-47`, all 4 gateway pods and all 4 inventory pods became Ready, then scale-in returned to the 5-node baseline (CAPI MachineDeployments at 1 each). Worker nodes pre-pull their service image at bootstrap: gateway/inventory/payments KubeadmConfigTemplates start a non-blocking `systemd-run` job that runs `ctr -n k8s.io images pull` with retries while kubeadm joins. Failures are harmless, no warm spare is used, and it applies only to new workers after the CAPI template is re-rendered and applied. The 20:23 run on 2026-12-17 verified the `DB_POOL_MAX` cap (5 failed requests, max 40 RDS connections, RDS CPU 37.6%, 0 gateway 5xx, 0 inventory gRPC errors), and the 08:43 run on 2026-12-18 verified the gateway catalog cache (442,898 requests at 160 VUs, 1,005.8 req/s avg, about 1.3k peak, steady p95 below 50 ms). The 08:43 run still used the one-pod HPA baseline; HPA minReplicas 2 and worker pre-pull are implemented but not yet live-tested. A cached 240 VU run reached 1,246 req/s average (1,811.9 req/s 1m max); 320 VUs is unmeasured.

**RDS connection budget (AWS):** `db.t4g.micro` allows `max_connections=79` with `superuser_reserved_connections=3` (about 76 usable). Each runtime pod caps its `pg` Pool with `DB_POOL_MAX` (default 5; positive integer only; invalid values fail startup; the AWS overlay relies on the default). At the 19:05 peak, 8 loaded gateway/inventory pods with the old default of 10 could hold 80 connections; CloudWatch `DatabaseConnections` maxed at 80 and 1,719 `/api/products` requests (0.43%) returned HTTP 502 from RDS connection exhaustion, not gRPC imbalance. With the cap, 8 loaded pods x 5 = 40 and the 12-pod HPA maximum x 5 = 60, inside the ~76 usable budget. Migration/seed Jobs are transient and outside steady load. No PgBouncer is deployed; it is only worth adding if you scale beyond this connection budget. **Verified live in the 20:23 run on 2026-12-17:** `DatabaseConnections` max 40, RDS CPU 37.6%, 5 failed requests (0.0014%), gateway 5xx 0 and inventory gRPC errors 0.

The ops dashboard shows gateway request rate, error rate and p95 latency, inventory/payments gRPC rates and latency, checkout outcomes, HPA current/desired/max replicas (HPA average CPU plus per-pod CPU/memory, with up to two app pods per VPS), node CPU/memory percentages, and pending pods. Error rates read 0% when no errors are recorded; payments stays at 0 during a products-only load test.

## Verify / test

```powershell
pnpm check   # typecheck + all unit tests + build
```

Unit tests (224 total, no database or network needed):

- `@ecommerce/contracts`: 2
- `@ecommerce/inventory`: 37
- `@ecommerce/payments`: 40
- `@ecommerce/gateway`: 145

GitHub Actions runs CI on pushes, publishes GHCR images from `main`, and deploys the storefront to GitHub Pages. Live verification of the local stack is documented in [docs/qa-report.md](docs/qa-report.md). Repeatable QA scripts live in `infra/qa/` (see `infra/qa/README.md`):

```powershell
# with the 8080 gateway port-forward running:
node infra/qa/api-e2e.mjs                      # 56-check API/DB suite (toggles and restores mock decline)
node infra/qa/load-verify.mjs --runs 3 --checkout-rate 0   # k6 load + HPA timeline + NGF logs + Prometheus targets
```

## Local operations

```powershell
pnpm local:status    # pods, deployments, services, jobs, HPA, Gateway/HTTPRoute, access commands
pnpm local:down      # delete the ecommerce namespace (keeps add-ons and monitoring)
pnpm local:up        # rebuild images and deploy again
```

`infra/scripts`:

| Script | Purpose |
|---|---|
| `install-addons.ps1` | Gateway API CRDs, NGINX Gateway Fabric, metrics-server |
| `build-images.ps1` | Build `ecommerce-gateway:local`, `ecommerce-inventory:local`, `ecommerce-payments:local` |
| `deploy.ps1` | Apply local Kustomize overlay, run migration/seed Jobs, wait for rollouts and Gateway readiness |
| `up.ps1` | `build-images` -> `install-addons` -> `deploy` |
| `down.ps1` | Delete `ecommerce` namespace; `-All` also removes add-ons/monitoring |
| `status.ps1` | Print current stack state and port-forward commands |

The PodMonitor lives in namespace `monitoring` so `pnpm local:down` does not remove it and a later `pnpm local:up` resumes scraping automatically. `pnpm local:up` does not install the monitoring stack; run `pnpm observe:install` once.

## Repository layout

```text
.github/
  workflows/                 CI, GHCR image publishing, GitHub Pages deployment
apps/
  ecommerce-gateway/     HTTP API + checkout saga + ops API + tests
  ecommerce-web/         React 19 + Vite storefront + /ops dashboard + Pages artifact source
  ecommerce-inventory/   gRPC inventory service + Postgres schema/migrations + tests
  ecommerce-payments/    gRPC payments service + providers + Postgres schema/migrations + tests
packages/
  contracts/             proto files, shared gRPC helpers/types, demo catalog seed
infra/
  docker/Dockerfile.service   shared multi-stage image builder
  k8s/base/                   app deployments, services, HPAs, Gateway/HTTPRoute, migration Jobs
  k8s/overlays/local/         local Postgres, secrets, migration init-wait patch
  k8s/overlays/aws/           AWS overlay: GHCR images, CORS for Pages, RDS secrets, two-pods-per-VPS placement (750m CPU requests, HPA min 2 / max 4), ops RBAC, no Postgres
  scripts/                    local lifecycle scripts (PowerShell 5.1)
  observability/              kube-prometheus-stack values, PodMonitor, dashboard JSON, install script
  load/                       k6 load script and run wrapper
  qa/                         repeatable API E2E and load/HPA verification scripts
  aws/terraform/              AWS VPC, manager EC2/K3s + HAProxy/certbot TLS, RDS, IAM, budget, HAProxy sync
  aws/capi/                   CAPI/CAPA workload cluster templates, add-ons, version notes
  aws/scripts/                CAPI bootstrap, RDS init, app deployment, and aws-down.sh/aws-up.sh lifecycle scripts
  aws/addons/                 NGF/metrics-server values, lightweight Prometheus, Cluster Autoscaler (installed by default)
scripts/
  build-pages.mjs            GitHub Pages artifact builder (copies the React dist, writes config.js, emits 404 redirect)
docs/
  aws-deployment.md           AWS step-by-step runbook
  ops-api-contract.md         /api/ops/* contract used by the React dashboard
  aws-test-plan.md            live AWS test sequence, commands, pass criteria and open decisions
  aws-infrastructure-map.png  infrastructure connections map (HTML source alongside)
  qa-report.md                local independent verification report
```

## Service endpoints

Via the Gateway API port-forward (`http://localhost:8080`):

| Method | Path | Notes |
|---|---|---|
| GET | `/` | Northstar Supply React storefront (also served from GitHub Pages) |
| GET | `/ops` | React ops dashboard; on AWS served by the gateway behind HAProxy basic auth |
| GET | `/api/ops/overview` | Read-only snapshot: nodes/VPS pools, pods, HPAs, deployments, recent events (Basic Auth on AWS) |
| GET | `/api/ops/metrics?window=15` | Fixed PromQL series from Prometheus: gateway/inventory/payments RPS, error %, gateway p95 (Basic Auth on AWS) |
| GET | `/api/ops/logs?service=gateway&lines=120` | Recent pod logs for gateway, inventory or payments, streamed from the Kubernetes API (Basic Auth on AWS) |
| GET | `/api/products` | 10 seeded products merged with live stock |
| POST | `/api/checkout` | `{ items: [{ productId, quantity }], customerEmail?, idempotencyKey? }` |
| GET | `/api/orders/:id` | Order receipt |
| GET | `/healthz` | Gateway health |
| GET | `/metrics` | Prometheus metrics |

Checkout responses: `201` paid order, `200` idempotent replay, `400` validation/product not found, `402` payment declined, `409` insufficient stock, `5xx` downstream errors. `/api/ops/*` responses are documented in [docs/ops-api-contract.md](docs/ops-api-contract.md); on AWS, HAProxy requires HTTP Basic Auth for `/ops*` and `/api/ops*`, while storefront routes stay public. See `apps/ecommerce-gateway/README.md` for full saga/edge-case behavior.

## Design notes and current limits

- Payments default to the deterministic `mock` provider so the demo and load tests need no external keys. A Stripe test-mode adapter (`PAYMENTS_PROVIDER=stripe`, `STRIPE_SECRET_KEY`) is implemented but not live-tested in this phase.
- No auth/login, single currency (USD), no refunds, and no email receipts. If stock confirmation fails after a successful payment, the order is marked failed and the failure is logged (no automatic refund in v1).
- Local Kubernetes is a single Docker Desktop node. HPA pod autoscaling is real and tested here. AWS adds a self-hosted CAPI/CAPA workload cluster, RDS PostgreSQL, and the open-source Cluster Autoscaler (installed by default on the manager) so EC2 worker nodes can scale out when pods go `Pending`. Both the earlier one-pod-per-VPS path and the two-pods-per-VPS path (gateway and inventory) were exercised live on 2026-12-17; the 20:23 run verified the `DB_POOL_MAX` cap and the 08:43 run on 2026-12-18 verified the gateway catalog cache. The HPA `minReplicas: 2` baseline and worker image pre-pull are implemented but not yet live-tested. See [docs/aws-deployment.md](docs/aws-deployment.md).
- NGF uses an `UpstreamSettingsPolicy` for the gateway Service (`maxFails: 0` passive health check plus upstream keepalive), and the gateway Node HTTP server timeouts are aligned with it. This prevents a transient upstream reset from marking every gateway endpoint unavailable under load; see `infra/k8s/base/upstream-settings-policy.yaml` and the load notes in [docs/qa-report.md](docs/qa-report.md).
- The Grafana gateway 5xx panel reflects errors emitted by the gateway itself. Edge-level 502s generated by NGF when no upstream is reachable are visible in NGF logs and k6 client metrics, not in gateway `/metrics`.
- The local Prometheus/Grafana stack is trimmed for Docker Desktop (12h retention, emptyDir, Alertmanager disabled, local admin/admin credentials). It is a demo setup, not production monitoring. On AWS, Prometheus is a single lightweight pod on the platform node (6 h / 350 MB retention, emptyDir) and logs are read live from the Kubernetes pod-log API, so there is no historical log store, no alerting rules and no Grafana UI on AWS; the React `/ops` dashboard is the UI. The ops API uses the ecommerce default ServiceAccount with a read-only ClusterRole (nodes, pods, pods/log, events, metrics-server, HPAs, deployments); logs may contain customer emails/order details, so `/ops*` and `/api/ops*` must stay behind basic auth (HAProxy, on AWS). The gateway access log is sampled (about 5 lines/second plus all 5xx) and never logs request bodies or query strings.
- The platform node is a single `t3.small` (2 vCPU, 2 GiB) running NGF data plane, NGF controller, CoreDNS, metrics-server and Prometheus; it is the only ingress/DNS/metrics/observability node. It ran through the 2026-12-17 and 2026-12-18 live load runs; watch its memory under higher offered load and trim Prometheus retention or limits if it gets tight.
- Local Postgres runs in-cluster with a 1 GiB PVC and demo credentials; the AWS overlay uses Amazon RDS PostgreSQL with per-service databases and Secrets Manager-managed master credentials.
- `demo` data (orders placed during QA/demo runs) persists in local Postgres until the namespace/PVC is removed (`pnpm local:down` deletes the namespace, including its PVC).

## Cloud roadmap

- **AWS (implemented):** Terraform baseline, self-hosted manager K3s + CAPI/CAPA workload cluster, self-hosted HTTPS API on the manager (HAProxy + Let's Encrypt, no CloudFront), RDS PostgreSQL, React storefront on GitHub Pages, live React ops dashboard at `/ops` behind HAProxy basic auth, lightweight Prometheus, GHCR images, and one-command lifecycle scripts. Start with [docs/aws-deployment.md](docs/aws-deployment.md).
- **GCP and Azure:** planned next; the repo name reflects the multi-cloud goal. The service images, Kustomize base, Gateway API resources, HPA settings, Prometheus/Grafana stack, and storefront workflow are designed to be reused.
