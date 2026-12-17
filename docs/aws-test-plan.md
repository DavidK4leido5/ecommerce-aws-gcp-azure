# AWS Live Test Plan

Prepared on 2026-12-17 before the next live AWS run. The AWS stack is still torn down and **no live AWS calls were made while preparing these tests**. Everything here was validated offline against a local mock API and Pages server; the live run needs your explicit go-ahead first.

The goal is to make the live window short and decisive: the moment `aws-up.sh` finishes, run one readiness gate, one browser acceptance pass, then one timed load run while a watcher records the autoscaling timeline, and tear down.

## Fast path: one command

After `aws-up.sh` completes and you have given the go-ahead, run this from the repo root in PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File infra/qa/aws-live-run.ps1
```

It runs the smoke gate (up to 480s wait for backend/Prometheus/Pages readiness, aborting on failure), the Playwright browser acceptance pass (one real checkout plus `/ops/` behind Basic Auth, aborting on failure), starts the watcher and waits for its `BASELINE` line, runs the k6 node-scale profile (`-PeakVus 160 -ThinkTimeMs 50 -HoldSeconds 360 -CheckoutRate 0`), then waits for HPA/CA to return to baseline (watcher auto-stops on baseline; its timeline and logs are printed) and writes everything to `infra/aws/generated/live-test-<timestamp>/` (`smoke.log`, `browser.log`, `watch.log`, `watch.json`, `k6.log`). Exit code is 0 only when smoke, browser, k6 and watcher evidence all succeed. It does **not** tear AWS down; run `aws-down.sh --yes` afterwards.

Useful flags: `-SkipBrowser` (checks and load only), `-SkipLoad -SkipBrowser` (smoke gate only), `-SkipSmoke` (if you just ran it), `-PeakVus 220 -ThinkTimeMs 30` to push harder, `-HoldSeconds 360`, `-PagesWaitSeconds 480`, `-OutDir <path>`. The manual steps below explain each stage and are the fallback for debugging or when you want to run stages individually. The orchestrator was rehearsed end to end against a local mock (baseline no-scale-out path and scaled-out/back-to-baseline path); it has not touched AWS.

## Test objectives

| # | Objective | Evidence |
|---|---|---|
| 1 | HAProxy Basic Auth protects `/ops*` and `/api/ops*` only; public storefront and API routes stay open | `aws-smoke.mjs`: 401 without or with wrong credentials, 200 with credentials, public 200/404 checks |
| 2 | React storefront works from GitHub Pages against the new API origin, including CORS and one paid checkout | `aws-browser-check.mjs` storefront flow + `aws-smoke.mjs` Pages/CORS checks |
| 3 | React ops dashboard works live behind Basic Auth with real topology, metrics, logs and events | `aws-browser-check.mjs` ops flow; `aws-smoke.mjs` `/api/ops/*` checks |
| 4 | `/api/ops/overview` matches the real cluster: pools, t3.micro service VPS, t3.small platform/control plane, metrics-server usage, up to 2 app pods per VPS (each in its service pool, never more than 2 app pods on a node), HPAs max 4 at 60%, NGF ingress on platform | `aws-smoke.mjs` overview assertions |
| 5 | Prometheus scrapes app `/metrics`; `/api/ops/metrics` returns the seven fixed series with real samples | `aws-smoke.mjs` metrics checks (waits for first sample) |
| 6 | Pod logs stream from the Kubernetes API for gateway, inventory and payments | `aws-smoke.mjs` logs checks |
| 7 | HPA 1->2 packs two pods onto the first VPS with no new node; at a 3rd replica, Cluster Autoscaler adds a service VPS, the new node joins, the 3rd (and 4th) pod runs there, then scale-in returns to baseline | `aws-watch.mjs` timeline + JSON evidence, k6 summary, optional kubectl watch |
| 8 | Cost stays bounded and teardown is clean | bounded test window, `aws-down.sh --yes`, clean-account check |

## Harness ready before the live run

All commands run from the repo root. Read `docs/aws-test-plan.md` and the scripts' `--help` before starting.

| Tool | Command | What it does |
|---|---|---|
| One-command sequence | `powershell -NoProfile -ExecutionPolicy Bypass -File infra/qa/aws-live-run.ps1` | Runs smoke gate -> browser acceptance -> watcher + k6 node-scale -> scale-in wait; aborts before load if a check fails; writes logs and watcher JSON under `infra/aws/generated/live-test-<timestamp>/`; leaves teardown to you. |
| Smoke gate | `node infra/qa/aws-smoke.mjs --wait 480` | Read-only acceptance gate. Reads `infra/aws/generated/aws-outputs.env` and `ops-basic-auth.txt`; waits for the backend, Prometheus and Pages config; exits 0 only if every hard check passes. Use `--skip-pages` for API-only reruns and `--wait 0` for an immediate pass. Never prints the password. |
| Browser acceptance | `node infra/qa/aws-browser-check.mjs` | Playwright: live Pages storefront (catalog, cart, one real checkout, paid receipt, Ops link) and gateway `/ops/` behind Basic Auth (Live status, topology, VPS cards, HPAs, charts, logs, auth boundary). Uses the same generated outputs/credentials; `--skip-checkout`, `--skip-pages`, `--skip-ops` and `--wait` are available. |
| Timeline watcher | `node infra/qa/aws-watch.mjs --duration 900 --stop-on-baseline` | Polls `/api/ops/overview` every 2s and prints only changes: VPS node added/removed, pod counts/placement, HPA replicas, Kubernetes scaling events. With `--stop-on-baseline` it stops early once a seen scale-out returns to baseline; otherwise it runs the full duration. Writes JSON evidence to `infra/aws/generated/qa-watch-<timestamp>.json` (or `--out`). Ctrl+C still writes evidence. The orchestrator passes `--stop-on-baseline --stop-file <runDir>/watch.stop` and stops the watcher promptly if no scale-out occurred. |
| Load generator | `powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -BaseUrl $API -Mode products -PeakVus 160 -ThinkTimeMs 50 -HoldSeconds 360 -CheckoutRate 0` | k6 v2.4.0 from this laptop to the public HTTPS API. `-HoldSeconds 360` keeps peak load for 6 minutes so a new VPS has time to launch, join and run the third pod (the first node scale-out trigger) while load is still active. `-CheckoutRate 0` keeps the load read-only (no stock consumed). |
| k6 smoke | `powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -BaseUrl $API -Mode smoke` | One VU: health, one product list, one real checkout. Use for a quick end-to-end transaction before load. |
| Manager checks | `kubectl --kubeconfig <workload-kubeconfig> get hpa,pods -o wide -w`, `kubectl get machinedeployments -A`, `kubectl top nodes`, CAPI/autoscaler logs | Authoritative cluster view from the manager; use alongside the dashboard and watcher. Existing commands are in [aws-deployment.md](aws-deployment.md) section 8. |

Playwright resolution: `aws-browser-check.mjs` first tries `import('playwright')`, then the global npm Playwright installed on this device (Chromium already present); override with `PLAYWRIGHT_MODULE` if needed. No Playwright dependency was added to the repo.

## Live sequence after `aws-up.sh` finishes

Set the API URL once in PowerShell. `aws-up.sh` writes the generated outputs and credentials; smoke, browser check and watcher read them automatically. k6 needs the URL explicitly:

```powershell
Set-Location C:\Users\Dev\Desktop\Dev\ecommerce-aws-gcp-azure
$API = ((Get-Content .\infra\aws\generated\aws-outputs.env | Select-String '^\s*(?:export\s+)?API_BASE_URL=').Line -split '=', 2)[1].Trim().Trim([char]34).Trim([char]39).TrimEnd('/')
```

Run the steps in order. Total test window after the backend is up is roughly 15 to 20 minutes; the 6-minute load hold plus scale-in wait is most of it.

### Step 1: Readiness gate (about 10 to 60 seconds; waits up to 8 minutes if Pages is still deploying)

```powershell
node infra/qa/aws-smoke.mjs --wait 480
```

Expected: `Summary: ... 0 failed` and exit code 0. Typical first-pass time is a few seconds; if the Pages workflow is still propagating the new `API_BASE_URL`, the script prints `[WAIT]` and polls until the Pages config matches. If it fails:

- `Backend readiness ... timed out`: read the last `[WAIT]` reason; check `aws-up` logs, gateway pods and `ops-basic-auth.txt`.
- `metrics ... available=false`: check Prometheus pods/logs and `PROMETHEUS_URL`; `kubectl --kubeconfig ... -n observability get pods,svc`.
- `GitHub Pages runtime config ...`: check the `frontend-pages.yml` run and the `API_BASE_URL` repository variable; the live Pages config must equal `$API`.
- `HAProxy ... 401`: credentials are stale or wrong; re-run `aws-up.sh --from wait-manager --yes` or copy `/etc/haproxy/ops-basic-auth.env` manually.
- Any `overview:` failure: the message names the missing pool, pod, HPA or metric. Inspect with `kubectl --kubeconfig ... -n ecommerce get pods,hpa,deploy -o wide`.

Do not start load until the smoke gate passes.

### Step 2: Browser acceptance (about 30 to 60 seconds)

```powershell
node infra/qa/aws-browser-check.mjs
```

Expected: `[PASS]` lines and exit 0. This performs **one real checkout** on the Pages storefront (order created in RDS; stock decremented by one; payment is the mock provider), then loads the live `/ops/` dashboard with HTTP credentials and checks the auth boundary (401 without credentials, 200 with). Use `--skip-checkout` for a later rerun that should not place another order. If it fails, fix the issue before running k6; do not stack load tests on a broken UI.

### Step 3: Start the watcher (one terminal, leave running)

```powershell
node infra/qa/aws-watch.mjs --duration 900 --stop-on-baseline
```

Wait for the `BASELINE` line. Expected baseline: `nodes=[control-plane=1, platform=1, gateway=1, inventory=1, payments=1]`, `appPods=[gateway 1/1 ready, inventory 1/1 ready, payments 1/1 ready]`, `hpas=[gateway 1/1, inventory 1/1, payments 1/1]`, `prometheus=reachable`. The watcher prints changes only (plus a 30s heartbeat) and records everything to `infra/aws/generated/qa-watch-*.json`.

Optional second terminal: watch the workload cluster from the manager (see section 8 of the deployment guide for the kubeconfig paths):

```bash
kubectl --kubeconfig ~/ecommerce-aws-gcp-azure/infra/aws/generated/ecommerce-workload.kubeconfig -n ecommerce get hpa,pods -o wide -w
# On the manager, default kubeconfig:
kubectl get machinedeployments.cluster.x-k8s.io -A
```

### Step 4: Node-scale k6 run (about 7 minutes 20 seconds)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -BaseUrl $API -Mode products -PeakVus 160 -ThinkTimeMs 50 -HoldSeconds 360 -CheckoutRate 0
```

Profile: 15s ramp to 24 VUs, 25s to 80 VUs, 20s to 160 VUs, **360s hold at 160 VUs**, 20s ramp down (`+ ~15s graceful ramp-down`). `-Mode products` hits `GET /api/products`, which exercises gateway and inventory (through gRPC), not payments.

Expected sequence for each pool that pushes past 60% CPU (450m per pod; gateway and/or inventory). Under high load the HPA can jump straight from 1 to 3 or 4 replicas, so read the sequence as possible steps rather than a fixed order:

1. HPA asks for 2 replicas: watcher prints `HPA gateway replicas 1/1 -> 2/2` (or inventory; CPU and timing vary) and `PODS gateway 1 -> 2`; the 2nd pod packs onto the first VPS (2 x 750m = 1500m of 1750m usable). No `NODE +` is expected at this step; two pods on one node is the normal 2-replica state.
2. If per-pod CPU stays above 450m, HPA asks for more than 2 replicas: watcher prints `HPA <service> replicas ... -> 3/3` or `... -> 4/4` (or a jump from 1 directly to 3/4). The 3rd pod stays Pending because the first VPS has no room for another 750m request (3 x 750m = 2250m > 1750m).
3. Cluster Autoscaler raises that pool's MachineDeployment 1 -> 2 and CAPA launches a `t3.micro`.
4. After boot and kubeadm join, the new node becomes Ready with `ecommerce.microservice=<pool>`; the Pending pod schedules on it. Watcher prints `NODE + <pool> ip-...`, `PODS <pool> 2 -> 3`, `POD + ... on <new-node>`, and workload-cluster Kubernetes events (for example `ScalingReplicaSet`). Cluster Autoscaler's `TriggeredScaleUp` event is emitted on the manager cluster, not in the workload event feed the watcher polls; confirm it with `kubectl -n cluster-autoscaler logs deploy/cluster-autoscaler` or manager events if needed.
5. If load pushes the HPA to 4 replicas, the 4th pod also schedules on the new VPS (2 per VPS); each VPS never runs more than 2 app pods.
6. Because the hold lasts 6 minutes, you should see the new node and the Running 3rd pod before load ends, not only after ramp-down.

Stop conditions / tuning:

- If no HPA change after roughly 2 minutes at peak, the laptop load did not push CPU past 60%. Let the run end, then retry with a higher `-PeakVus` (for example 220 to 260) or lower `-ThinkTimeMs` (for example 25 to 30). One run at a time.
- If the HPA reaches only 2/2, the 2nd pod is packed on the first VPS; that is healthy and adds no node. To exercise Cluster Autoscaler, push a service to 3 replicas: raise `-PeakVus` (for example 220 to 300) or lower `-ThinkTimeMs` (for example 25 to 30) and rerun one run at a time.
- If a 3rd pod is Pending but no `NODE +` appears after about 2 to 3 minutes, check Cluster Autoscaler logs and MachineDeployment annotations on the manager (section 5 of the deployment guide); the watcher's `HPA` evidence still shows the pod demand.
- If k6 exits 99, thresholds were missed (`http_req_failed` < 10% and checks > 90% during scale-out). Read the k6 summary: some latency/error spikes are expected while a new VPS joins; sustained failures point to a real issue. Record the summary and watcher timeline together.
- Laptop/ISP is the load source. If 260 VUs still does not move CPU, the bottleneck may be home upload/Wi-Fi rather than the cluster; stop and decide whether a temporary in-region load source is worth it. Do not add one without asking.

### Step 5: Scale-in observation (about 3 to 5 minutes after k6 ends)

Leave the watcher running (duration 900s from Step 3 covers it). After k6 ramps down:

- HPA returns to 1 replica after the 45s scale-down window (`HPA <service> replicas 3/3 -> 2/2 -> 1/1`); the remaining pod packs onto the first VPS, so the extra node becomes empty.
- Cluster Autoscaler marks the now-empty extra node unneeded after about 2 minutes, drains it, and CAPA terminates it (`NODE - <pool> ip-...`); service VPS counts return to 1 each.
- Expected final baseline: `nodes=[control-plane=1, platform=1, gateway=1, inventory=1, payments=1]`, `appPods=[gateway 1/1 ready, inventory 1/1 ready, payments 1/1 ready]`; 4 workers total (3 service micro VPS + 1 platform), 6 EC2 instances including manager and control plane.
- The watcher exits after its duration (or Ctrl+C), printing `[watch] evidence written: ...`. Keep that JSON with the k6 output and smoke/browser output for the final report.

### Step 6: Optional payments-focused run (decide before live)

`-Mode products` does not call payments, so the payments HPA and `payments-md` pool are not exercised by Steps 4 and 5. If you want to test payments scaling live, the only current path is real checkout traffic, for example:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -BaseUrl $API -Mode checkout -CheckoutRate 0.5 -CheckoutDuration 60s
```

Caveats: this creates up to about 30 real orders and consumes up to 30 units of the default product (initial stock 60). Payments may or may not cross the 60% CPU target at that rate, and stock caps how long the run can continue. Recommended: skip this in the first live session, validate gateway and inventory scale-out first, then decide with real CPU data. Do not raise the checkout rate blindly; stock depletion turns later requests into 409s and distorts the picture.

### Step 7: Rerun read-only telemetry checks after traffic (optional, about 15 seconds)

With real traffic having flowed, rerun the smoke gate without waiting for Pages:

```powershell
node infra/qa/aws-smoke.mjs --skip-pages --wait 0
```

This should show stronger evidence than the first pass: non-null samples for `gatewayRps`, `gatewayP95Ms`, `inventoryRps`, etc. in `/api/ops/metrics`, and gateway/inventory logs populated. The browser script can also be rerun with `--skip-checkout --skip-pages` if you want a live screenshot of the scaled-out state, though the watcher JSON is the primary scale-out evidence.

### Step 8: Teardown and account check

When the evidence is collected, tear down with `bash infra/aws/scripts/aws-down.sh --yes` (from Git Bash with `AWS_PROFILE=ecommerce` and `AWS_REGION=ap-southeast-1`). Do not leave the stack running for later "maybe" tests; baseline is about USD 150-155/month on demand. Existing teardown and account-clean checks are in [aws-deployment.md](aws-deployment.md) sections 9 and 10. Keep `infra/aws/generated/qa-watch-*.json` and other QA outputs if useful, but never commit credentials or `aws-outputs.env`.

## 2026-12-17 live run findings and follow-up fixes

**Superseded sizing:** these runs used the earlier one-app-pod-per-VPS layout (required anti-affinity, 500m CPU requests, HPA max 2; a 2nd replica stayed Pending and Cluster Autoscaler added a VPS). That layout is superseded by the current two-pods-per-VPS layout (750m requests, HPA max 4; HPA 1->2 packs on the first VPS and a 3rd replica triggers Cluster Autoscaler). The findings below are kept as history.

Two live runs happened on the Singapore stack (managed by the user; not rerun by the agent):

1. **16:42 run (node scale-out broken).** Gateway and inventory HPAs reached `2/2` while second pods stayed `Pending` and no VPS was added. Cluster Autoscaler logged repeatedly:

   ```text
   Failed to watch ... awsmachinetemplates.infrastructure.cluster.x-k8s.io is forbidden:
   User "system:serviceaccount:cluster-autoscaler:cluster-autoscaler" cannot list resource
   "awsmachinetemplates" in namespace "capi"
   ```

   Cause: ClusterRole `cluster-autoscaler-management` only granted `cluster.x-k8s.io`, not CAPA's `infrastructure.cluster.x-k8s.io` objects, so the autoscaler could not build a template node. Fixed by commit `85326c4`: read-only `get/list/watch` on `awsmachines`, `awsmachinetemplates`, `awsclusters`; applied on the live manager and autoscaler restarted. Verified with `kubectl auth can-i` and autoscaler logs showing node groups discovered and zero `forbidden` errors.

2. **16:59 run (scale-out confirmed; dashboard and latency issues found).** Watcher timeline: HPA gateway `1->2` at 17:00:04, inventory `1->2` at 17:00:18, CA `TriggeredScaleUp` at 17:00:32, gateway node Ready 17:01:26, inventory node Ready 17:01:52, both pods Ready 17:02:00 and 17:02:22. The test was stopped around 17:03:32 (k6 4m16s), so no `watch.json` or k6 summary was written; the watcher scale-in log is incomplete. Gateway and inventory both had 2 VPS and 2 ready pods.

   Prometheus at the peak (~800 requests/s, 2 gateway pods, 2 inventory pods):

   - Gateway `/api/products` p50 58ms, p95 233ms, p99 308-350ms; during the single-pod warm-up p95 was ~420ms. Inventory `GetStock` p95 184ms.
   - All ~145k inventory gRPC calls landed on one pod (`inventory-bccc7db49-2wcb5`); the second inventory pod received zero calls. Cause: gateway gRPC clients used the ClusterIP Service with gRPC's default `pick_first`, pinning each gateway pod's HTTP/2 connection to one inventory endpoint.
   - EC2 5-minute node CPU peaked around 52% on the hot gateway and inventory nodes (2 vCPU = ~1.0 core), while RDS CPU peaked at 28.6% and manager/platform nodes stayed under 35%. The `1000m` pod CPU limit, not node or database capacity, was throttling the hot pods. `t3.micro` runs T3 Unlimited (credit balance 0), so there was no credit exhaustion; sustained extra CPU can add a small surplus-credit charge.

   Follow-up changes in the same commit as this note:

   - PromQL error-rate numerators use `or vector(0)`, so gateway 5xx, inventory gRPC and payments gRPC error rates render `0%` instead of `No samples` when no errors exist. Payments stays at 0 during a products-only load; the dashboard now says so instead of looking broken.
   - Overview pods include summed container `requests` and `limits`. The dashboard labels HPA CPU as `HPA avg CPU` (it is the HPA average across pods), adds per-pod CPU/memory rows with percent of request/limit, and shows per-VPS node CPU/memory percentages. One pod views each VPS's CPU and memory; the HPA average is kept for scaling context.
   - Gateway gRPC clients use `round_robin` with `grpc.dns_min_time_between_resolutions_ms: 2000` against new headless Services `inventory-headless` and `payments-headless` (AWS overlay env `INVENTORY_GRPC_URL` / `PAYMENTS_GRPC_URL`). Local env defaults are unchanged.
   - AWS overlay pod CPU limits raised from `1000m` to `1500m` for gateway, inventory and payments; requests stay `500m` so the HPA still targets 60% (300m). One app pod per 2 vCPU `t3.micro` leaves headroom for this.

   **Retest required:** the live gateway still runs the pre-change image and the cluster still has the old overlay until the new image builds and the overlay is applied. After deploy, rerun `aws-live-run.ps1 -SkipSmoke -SkipBrowser` and check: error-rate panels read 0% (not empty), gateway/inventory pods each show per-pod CPU/memory, inventory gRPC calls split across both inventory pods, node CPU rises above the old ~52% cap, and p95 improves from ~230ms at 800 req/s. If p95 is still too high after both replicas are balanced, options are a staged ramp (reach ~80-100 VUs first, wait for the ~2 min node join, then ramp to 160) or lowering `-PeakVus`; raising HPA max beyond 2 adds VPS cost and needs approval.

### Node-platform optimizations checked against the live stack (2026-12-17)

Before changing node infrastructure, each generic EC2 tuning suggestion was checked against the repo and the live Singapore stack:

| Suggestion | Finding on this stack | Action now |
|---|---|---|
| Switch root EBS from gp2 to gp3 | **Already gp3 everywhere.** Live `describe-volumes`: manager 30 GB gp3, five workload nodes 20 GB gp3 each (130 GB total), each with 3000 IOPS and 125 MB/s throughput. `manager.tf` sets `volume_type = "gp3"`; every `AWSMachineTemplate` in `capi/templates/cluster.yaml.tpl` sets `rootVolume: {size: 20, type: gp3}`. There is no gp2 or 8 GB/100 IOPS volume. Total EBS is already well above the 30 GB Free Tier allowance, so reducing it is a cost decision, not an IOPS fix. | No change. |
| Bake a custom AMI | **Already prebuilt by CAPA.** Workload nodes use CAPA Ubuntu 24.04 Kubernetes images (owner 819546954734, `imageLookupFormat: capa-ami-{{.BaseOS}}-?{{.K8sVersion}}-*`) with containerd, kubeadm and kubelet included. `KubeadmConfigTemplate` only writes the manager hostname to `/etc/hosts` and runs kubeadm join; there are no apt installs or image pulls in user_data. In the 17:00 run, nodes went from launch to Ready in 54 s (gateway) and 59 s (inventory); pod image pull took about 13 s. App images are `:latest` and `imagePullPolicy: Always`, so baking them into an AMI would go stale on every deploy. | No custom AMI now. Revisit only if node join or image pull becomes a measured bottleneck. |
| Disable swap / minimal OS / Flannel / kube-reserved | Swap is already disabled by kubelet defaults; total node memory is 1 GiB with 811 Mi allocatable. Live `kubectl top nodes` idle usage is ~510 to 530 Mi (50 to 64%) on the t3.micro nodes; no `MemoryPressure`, `DiskPressure`, OOM or eviction events existed. Calico uses ~82 to 123 Mi per node and kube-proxy ~12 to 26 Mi. `kube-reserved=250Mi` would cut allocatable to ~561 Mi without evidence of memory pressure and could hurt scheduling; switching OS or CNI means rebuilding the whole live cluster. | Defer. Revisit only if the next run shows OOM evictions or memory-pressure conditions. |
| EC2 Auto Scaling warm pool | **Not applicable architecture.** Workload nodes are Cluster API `MachineDeployment`s managed by CAPA and Cluster Autoscaler, not EC2 Auto Scaling Groups, so there is no ASG warm-pool feature to enable. Emulating it with always-on `min replicas 2` adds three extra VPS at baseline cost; a custom stopped-node pool adds machinery for a node join that is already ~1 minute. | Defer. Prefer a staged k6 ramp or lower `-PeakVus` if the warm-up window dominates p95. |

**What is worth changing now** is already in commit `50aa276`: gateway gRPC `round_robin` across the headless inventory/payments Services (the measured cause of the idle second inventory VPS) and 1500m pod CPU limits (the measured throttle on nodes that were only ~52% busy). Deploy those two changes and rerun the load test before doing node-platform work; otherwise it is hard to tell which change moved p95.

Next run measurements to capture before choosing any node-platform optimization:

- Gateway p50/p95/p99 and inventory `GetStock` p95 while both replicas are Ready.
- Inventory gRPC calls per pod (should split across both after round_robin plus the new 10s server connection recycling that forces DNS re-resolution; previously 100% on one, then 75/25 without recycling).
- Node CPU and memory on the gateway/inventory pools (higher CPU is expected with 1500m limits; watch for >85% CPU or memory pressure).
- Node launch -> Ready time and pod pull -> Ready time from the watcher events.
- Any OOM, eviction, `MemoryPressure`, `DiskPressure`, or image-pull errors in the next watcher evidence.

Decision rules after that run: app-level tail latency with nodes under ~60% CPU points to per-request work (profiling/caching/Node workers), not node sizing; node CPU above ~85% or T3 surplus credits points to more replicas/VPS capacity; OOM or memory pressure justifies kubelet reservations or a lighter OS/CNI; node join above ~2 minutes justifies revisiting image pre-pull or AMI work.

## Pass criteria

| Gate | Pass |
|---|---|
| Smoke gate | Exit 0, 0 failed. Warnings (for example HPA current CPU null, empty logs) are investigated but do not fail the gate. |
| Browser acceptance | Exit 0: Pages storefront shows 10 products; one checkout produces a paid receipt with a `mock_` payment reference; `/ops/` loads live with credentials; unauthenticated ops API returns 401; no page errors. |
| k6 node-scale | k6 exits 0 (thresholds: failed requests < 10%, checks > 90%). Watcher or kubectl shows at least one service pool HPA above 2 replicas (it may scale 1->2->3/4 or jump directly to 3/4), the 3rd pod Pending because the first VPS is full, at least one `NODE +` for that pool, the Pending pod Running on the new node, and never more than 2 app pods on any node (the 4th replica, if reached, also lands on the new VPS). A run that only reaches HPA 2/2 has two pods packed on one VPS and has not exercised node scale-out; raise `-PeakVus` and rerun. |
| Scale-in | Watcher shows HPA back to 1/1 and `NODE -` for every extra node; final nodes back to the 5-node baseline. |
| Teardown | `aws-down.sh` complete, clean-account check passes, no lingering EC2/EBS/EIP/RDS/ELB/CloudFormation/budget. |

## Cost and time budget

- `aws-up.sh`: about 45 to 65 minutes (existing estimate).
- Test window after backend is ready: smoke under 1 minute when ready (up to 8 minutes if Pages is still deploying), browser about 1 minute, k6 about 7.5 minutes, scale-in wait about 3 to 5 minutes; around 15 to 20 minutes total.
- Extra nodes exist only during scale-out: up to three extra `t3.micro` VPS (one per service pool), each roughly USD 0.02/hour on demand plus a 20 GB EBS volume; minutes of runtime are negligible next to the baseline hourly cost. The main cost is the stack simply being up, so tear down right after the evidence is captured. The 2-replica state (two pods on the first VPS) adds no EC2 cost; a new node appears only at the 3rd replica.
- No new EC2, no load generator EC2, no Loki/Grafana; k6 runs on this laptop.

## Open decisions before live

1. **Payments scaling scope:** default is gateway and inventory only via products load. Say if you want the optional checkout-focused payments run in the same live window or want to defer it.
2. **Laptop as the only load source:** assumed yes. If 160 to 260 VUs on this laptop and home network cannot push CPU over 60%, we decide together whether to add a temporary in-region load source (extra cost) or accept HPA/CA evidence at the achieved load.
3. **Timing:** the live run needs your explicit go-ahead and a window of roughly 1.5 hours (up run, tests, teardown). No AWS calls happen until then.

## What was validated offline

**Note:** these offline runs predate the current two-pods-per-VPS expectations in `aws-smoke.mjs` (HPA max 4, at most 2 app pods per VPS); rerun the mock smoke check when validating this revision.

- `aws-smoke.mjs` against a temporary local mock of the API (HAProxy-equivalent auth, ops endpoints, real built React assets) and Pages: 43 passed, 0 failed, exit 0; failure paths checked for wrong credentials (401 message, exit 1), missing credentials (exit 2), invalid flags (exit 2) and `--skip-pages --wait 0` (36 passed, exit 0).
- `aws-watch.mjs` against the mock while toggling baseline -> payments scaled state -> baseline: recorded baseline, `NODE +`, `PODS payments 1 -> 2`, `POD +`, `HPA payments 1/1 -> 2/2`, Kubernetes events, `NODE -`, `HPA 2/2 -> 1/1`, `BASELINE RESTORED`, wrote valid JSON evidence, and auto-stopped with `--stop-on-baseline`. A separate stop-file test confirmed graceful stop with evidence.
- `aws-live-run.ps1` rehearsed against the mock: (a) smoke + watcher + k6 products (`HoldSeconds=1`) with no scale-out: smoke passed, k6 passed (82s, 2 VUs, thresholds met), watcher stopped on stop-file and wrote evidence, exit 0; (b) `-SkipSmoke -SkipBrowser` with the mock toggled scaled then baseline during k6: timeline recorded `NODE +` and `NODE -`, HPA/pod transitions and events, watcher auto-stopped, exit 0. The browser step was not run inside the orchestrator during these mock rehearsals; it is exercised separately (see below).
- k6 script inspected with `HOLD_SECONDS=360`, `PEAK_VUS=160`: products stages include a 6m0s hold at 160 VUs; checkout scenario duration stretches to match. `run.ps1` parsed `-HoldSeconds` and printed the effective hold; the Playwright-independent k6 rehearsal through the orchestrator sent 323 product requests with 0 failed requests.
- Browser script (`aws-browser-check.mjs`, Playwright 1.61.1 from the global install, headless Chromium): local mock Pages + mock API serving the actual built React dist. Full run passed 27 checks, 0 failed, exit 0, with exactly one real order, receipt Paid, order id, `mock_` payment reference, Ops link to the API origin, 7 charts Prometheus live, and clean page/API error checks. `--skip-checkout` passed 20 checks with 0 orders; `--skip-pages` passed 15; `--skip-ops` passed 13 with 1 order. Negative paths behaved: wrong creds exit 1 (401 boundary, dashboard skipped), API down exit 1 at readiness, stale empty Pages config exit 1 with redeploy hint, bogus `PLAYWRIGHT_MODULE` exit 2, missing creds/auth file/invalid URL/unknown option/`--password` exit 2; passwords and Authorization headers never appeared in captured output. An independent ops-only run against a separate mock API and the built dashboard passed 15/15 after a KPI label casing fix (CSS renders labels uppercase; the script now reads raw text). Caveat: no live AWS HTTPS/HAProxy/Pages was exercised; `--headed`, Prometheus-unavailable/stale states and error/empty log states were not exercised in a browser. Temp mock files and screenshots were deleted. None of this is a substitute for the live run.
- Not validated live: anything that requires the real AWS cluster, real Prometheus/metrics-server data, real HAProxy hardware, real Let's Encrypt TLS, real GitHub Pages deployment for the new API hostname, and real EC2 scale-out timing. Those are exactly what the live sequence is for.
