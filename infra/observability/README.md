# Observability and load testing

Local monitoring for the ecommerce showcase on Docker Desktop Kubernetes: a trimmed
`kube-prometheus-stack` in namespace `monitoring` (release `monitoring`), a PodMonitor in
`monitoring` that scrapes the `ecommerce` namespace, a provisioned Grafana dashboard, and a k6 load
test that drives the HPA scale-out seen in the dashboard.

## Quick start

Run from the repo root (Windows PowerShell 5.1):

```powershell
# Install/upgrade Prometheus, Grafana, PodMonitor and dashboard (idempotent; also `pnpm observe:install`)
powershell -NoProfile -ExecutionPolicy Bypass -File infra/observability/install.ps1
```

The script pins chart `prometheus-community/kube-prometheus-stack` **96.3.0** (Prometheus Operator
v0.95.2, Prometheus v3.17.0, Grafana 13.4.0, kube-state-metrics 2.21.0, node-exporter 1.13.1).
It waits for all monitoring rollouts, ensures namespace `ecommerce` exists, applies the PodMonitor
in namespace `monitoring` (and deletes any legacy copy in `ecommerce`), applies the dashboard
ConfigMap, verifies the dashboard through the Grafana API using a temporary port-forward, and then
exits. It does not leave any port-forward running.

Open two more terminals for the UIs (leave them running while demoing, stop with Ctrl+C):

```powershell
# Grafana: http://localhost:3001  (user: admin, password: admin)
kubectl -n monitoring port-forward svc/monitoring-grafana 3001:80

# Prometheus: http://localhost:9090
kubectl -n monitoring port-forward svc/monitoring-kube-prometheus-prometheus 9090:9090
```

Grafana credentials are `admin` / `admin`, set in `helm/kube-prometheus-stack-values.yaml` for
local demo use only. Change `grafana.adminPassword` before reusing this anywhere shared.
In Grafana open **Dashboards -> Ecommerce Showcase** (uid `ecommerce-showcase`). The Prometheus
datasource is provisioned as `Prometheus` (uid `prometheus`) and is the dashboard's only datasource.

## What is installed and what is trimmed

Kept on (needed by the dashboard):

- Prometheus (single replica, `emptyDir` storage, 12h retention and 1GB size cap, 15s scrape).
- Grafana with the dashboard sidecar (`grafana_dashboard: "1"`, all namespaces) and no bundled dashboards.
- Prometheus Operator (including its admission webhook jobs).
- kube-state-metrics: HPA, Deployment, Pod and Node metrics.
- node-exporter: node CPU/memory. `hostRootFsMount` is disabled because Docker Desktop rejects
  mounting `/` at `/host/root` (`path / is mounted on / but it is not a shared or slave mount`);
  `/proc` and `/sys` still mount, which covers CPU and memory. Filesystem metrics are omitted.
- kubelet ServiceMonitor with cAdvisor (`/metrics/cadvisor`) for container CPU and memory.

Disabled to save the 7.4 GB Docker Desktop VM:

- Alertmanager and all default alerting/recording rules (`defaultRules.create: false`).
- Bundled Grafana dashboards (`defaultDashboardsEnabled: false`).
- Control-plane scrapes: kube-apiserver, etcd, kube-controller-manager, kube-scheduler, kube-proxy,
  CoreDNS and kubelet probe metrics.

Resource requests/limits (all in namespace `monitoring`):

| Component | Requests | Limits |
| --- | --- | --- |
| Prometheus | 100m / 384Mi | 750m / 1Gi |
| Grafana | 100m / 256Mi | 500m / 512Mi |
| Grafana sidecars (x2) | 10m / 32Mi each | 100m / 192Mi each |
| Prometheus Operator | 50m / 64Mi | 250m / 256Mi |
| kube-state-metrics | 20m / 64Mi | 150m / 256Mi |
| node-exporter | 20m / 32Mi | 100m / 96Mi |

Prometheus discovers every ServiceMonitor and PodMonitor in every namespace
(`serviceMonitorSelectorNilUsesHelmValues: false`, `podMonitorSelectorNilUsesHelmValues: false`,
empty selectors and namespace selectors). That is what allows the ecommerce PodMonitor, which lives
in namespace `monitoring` and selects pods in namespace `ecommerce` via
`namespaceSelector.matchNames: [ecommerce]`, to be picked up without Helm release labels.

Keeping the PodMonitor in `monitoring` is deliberate: `infra/scripts/down.ps1` and `up.ps1` delete
and recreate the `ecommerce` namespace, which would also delete a PodMonitor stored there. With the
PodMonitor in `monitoring` it survives stack restarts, and Prometheus starts scraping the new pods
as soon as they appear (allow up to ~30s for target discovery after `up.ps1`).

## Files

| Path | Purpose |
| --- | --- |
| `helm/kube-prometheus-stack-values.yaml` | Pinned, trimmed Helm values for the stack. |
| `install.ps1` | Idempotent install/upgrade, PodMonitor + dashboard ConfigMap apply, verification, port-forward hints. |
| `manifests/podmonitor.yaml` | PodMonitor `monitoring/ecommerce-services`: lives in `monitoring`, targets pods in `ecommerce` labeled `metrics=enabled` on port `http`, path `/metrics`, 15s. Survives `ecommerce` namespace deletion. |
| `grafana/ecommerce-dashboard.json` | Grafana dashboard `Ecommerce Showcase` (uid `ecommerce-showcase`). |
| `../load/k6-checkout.js` | k6 load/checkout/smoke scenarios. |
| `../load/run.ps1` | PowerShell wrapper with `-BaseUrl`, `-Mode`, `-CheckoutRate`, `-PeakVus`, etc. |

The PodMonitor scrapes the `http` container port (3000) on every pod in `ecommerce` with label
`metrics: enabled`: gateway, inventory and payments. The application metrics used by the dashboard are:

- gateway: `ecommerce_http_requests_total{service="gateway",method,route,status}`,
  `ecommerce_http_request_duration_seconds_bucket` (labels include `status`), and
  `ecommerce_checkout_total{result}` with results `success`, `payment_declined`,
  `insufficient_stock`, `product_not_found`, `validation_error`, `service_error`.
- inventory/payments: `ecommerce_grpc_requests_total{service,method,status}` and
  `ecommerce_grpc_request_duration_seconds_bucket{service,method,status}`. Inventory uses status
  `ok`/`error`; payments uses gRPC status names such as `OK`/`INTERNAL`.
- Kubernetes: `kube_horizontalpodautoscaler_status_current_replicas`,
  `kube_horizontalpodautoscaler_status_desired_replicas`, `kube_horizontalpodautoscaler_spec_max_replicas`
  (labels `namespace`, `horizontalpodautoscaler`), `kube_deployment_status_replicas_ready`,
  `kube_pod_status_phase`, `kube_pod_container_resource_requests{resource="cpu"}`,
  `kube_node_info`, `container_cpu_usage_seconds_total` (cAdvisor), `node_cpu_seconds_total`.
  Docker Desktop's kubelet reports one pod-level cAdvisor series per pod (`container=""`), so the
  dashboard sums CPU by `pod` without a container filter; `kube_pod_container_resource_requests`
  supplies the 100m CPU request used for the HPA utilization percentages.

## Dashboard layout

- **Service overview**: six stat tiles with sparklines: gateway request rate, gateway 5xx error rate,
  gateway p95 latency, gRPC request rate, gRPC p95 latency, checkout success rate.
- **Traffic & latency**: gateway API request rate by route (`/api/products`, `/api/checkout`);
  gateway 4xx/5xx error rate (with 1% and 5% marker lines); gateway p95 latency by API route (5m
  rate window for the low-rate checkout route); gRPC request rate by service and method; gRPC p95
  latency by service; checkout results per minute as stacked bars by result (green `success`, warm
  colors for failures).
- **Autoscaling**: gateway HPA and inventory HPA, each showing current, desired and max replicas.
- **Pods & nodes**: running pods by app deployment, pending pods, node count, node CPU usage, pod CPU
  usage in cores, and pod CPU as a percentage of requests with the 60% HPA target line.

All panels use datasource uid `prometheus` and `$__rate_interval` windows, so the dashboard works at
any refresh interval and refresh every 10s by default. Time range defaults to the last 15 minutes.

## Load test (k6)

Prerequisites: the stack is deployed (`infra/scripts/deploy.ps1` or `pnpm local:deploy`) and the
NGF data-plane port-forward is running:

```powershell
kubectl -n ecommerce port-forward svc/ecommerce-gateway-nginx 8080:80
```

Recommended run (from the repo root, second terminal next to the port-forward):

```powershell
# Also available as `pnpm load`
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1
```

`run.ps1` resolves `k6` from PATH or `.tools\k6.exe`, sets `BASE_URL`/`MODE`/... for the script,
prints the base URL, and runs `k6 run infrastructure/load/k6-checkout.js`. Defaults for `MODE=load`:

- **products** scenario (`ramping-vus`): 15s warm-up to 12 VUs, 25s ramp to 40 VUs, 20s ramp to 80
  VUs, 75s hold at 80 VUs, 20s ramp-down. Each iteration is `GET /api/products` with a 10s timeout
  and 100ms think time; checks require status 200 and a JSON body containing `products`.
- **checkout** scenario (`constant-arrival-rate`): 0.1 requests/sec (6/min) from 25s for 105s,
  about 10 checkouts per run. Each iteration buys one unit of the fixed in-stock Braided USB-C Cable
  (`11111111-1111-4111-8111-111111111110`, initial stock 60 in `packages/contracts/src/catalog.ts`)
  with a unique idempotency key. Checkout success keeps stock safe for repeat HPA runs; set
  `-CheckoutRate 0` (or `MODE=products`) to turn checkout traffic off entirely.
- Thresholds: `http_req_failed < 10%` and `checks > 90%` (load), `1%`/`99%` (smoke). k6 exits `0` on
  success, `99` when a threshold fails, and other non-zero codes on script or connection errors.

Expected scaling effect on Docker Desktop: gateway and inventory each request 100m CPU and their
HPAs target 60% average CPU utilization (60m). The products ramp saturates both quickly: in a
verified clean run, **gateway scaled 1 -> 2 and inventory 1 -> 2 about 30 seconds after k6
started**, then **inventory scaled 2 -> 3 about 90 seconds in** (during the hold, as it absorbs the
gateway's gRPC `GetStock` calls). At peak, HPA CPU utilization read around 400-500% for gateway
and 250-280% for inventory (i.e. 0.4-0.5 cores of the 100m request), so both sit at max replicas.
Watch the **Autoscaling** row for `current`/`desired` stepping up to the `max` line and
**Pod CPU vs requests** crossing the 60% line. After the ramp-down the HPAs wait 45s of
stabilization, then remove at most one pod per 30s: gateway returned to 1 about a minute after the
load ended and inventory returned to 1 roughly two minutes after the load ended. The whole run
plus scale-down fits in the dashboard's 15 minute window. For a stronger or longer demo use
`-PeakVus 120`; for a lighter laptop use `-PeakVus 50`.

### Options

| Parameter | Default | Notes |
| --- | --- | --- |
| `-BaseUrl` | `http://localhost:8080` | Gateway URL through the NGF port-forward. |
| `-Mode` | `load` | `load` (products + low-rate checkout), `products` (products only), `checkout` (checkout only), `smoke` (1 VU: health, products, one checkout). |
| `-CheckoutRate` | `0.1`/s in `load`, `0.2`/s in `checkout` | Checkout requests per second; rounded to whole requests per minute for k6 (`0.1` -> 6/min). `0` disables checkout in `load`. |
| `-PeakVus` | `80` | Peak VUs for the products ramp. |
| `-ThinkTimeMs` | `100` | Pause between products requests per VU (0 for maximum pressure). |
| `-CheckoutProductId` | Braided USB-C Cable | Fixed product bought by checkout iterations. |
| `-K6Args` | none | Extra arguments inserted before the script, e.g. `-K6Args @('--no-color', '--summary-export=summary.json')`. |

Examples:

```powershell
# HPA run without checkout traffic
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -CheckoutRate 0

# Faster smoke test (also verifies one checkout)
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -Mode smoke

# Checkout-only traffic (about 12 orders/min) on a chosen in-stock product
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -Mode checkout -CheckoutRate 0.2 -CheckoutProductId 11111111-1111-4111-8111-111111111109
```

Stock note: every successful checkout reserves and confirms one unit of the checkout product. The
default product starts at 60 units. If it runs out, checkouts return `409` and are recorded as
`insufficient_stock` (shown as failures on the dashboard); pick another in-stock product with
`-CheckoutProductId` or re-seed with `infra/scripts/deploy.ps1`. Manual checkout tests are separate
from the load script.

## Verification

Cluster checks:

```powershell
# All monitoring pods should be Running/Ready (Grafana 3/3, Prometheus 2/2)
kubectl -n monitoring get pods -o wide

# PodMonitor lives in monitoring (ecommerce should have no PodMonitor copy) and dashboard ConfigMap exists
kubectl -n monitoring get podmonitor ecommerce-services
kubectl -n ecommerce get podmonitor 2>$null   # expected: none
kubectl -n monitoring get configmap ecommerce-dashboard --show-labels

# Sidecar picked up the dashboard
kubectl -n monitoring logs deployment/monitoring-grafana -c grafana-sc-dashboard --tail=20 | Select-String ecommerce

# HPA status under load
kubectl -n ecommerce get hpa -w
kubectl -n ecommerce get pods -w
```

Prometheus checks (UI at http://localhost:9090, or API):

```promql
# Scrape targets: expect 3 ecommerce pods, job="monitoring/ecommerce-services", health up
up{namespace="ecommerce"}

# Gateway traffic and latency
sum by (route) (rate(ecommerce_http_requests_total{service="gateway"}[1m]))
histogram_quantile(0.95, sum by (le, route) (rate(ecommerce_http_request_duration_seconds_bucket{service="gateway"}[1m])))

# gRPC traffic and latency
sum by (service, method) (rate(ecommerce_grpc_requests_total{service=~"inventory|payments"}[1m]))
histogram_quantile(0.95, sum by (le, service) (rate(ecommerce_grpc_request_duration_seconds_bucket{service=~"inventory|payments"}[1m])))

# Checkout outcomes per minute
sum by (result) (rate(ecommerce_checkout_total[1m])) * 60

# HPA replicas (KSM names verified on chart 96.3.0 / kube-state-metrics 2.21.0)
kube_horizontalpodautoscaler_status_current_replicas{namespace="ecommerce"}
kube_horizontalpodautoscaler_status_desired_replicas{namespace="ecommerce"}
kube_horizontalpodautoscaler_spec_max_replicas{namespace="ecommerce"}

# Pod CPU in cores and as a percentage of requests (60% is the HPA target)
sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="ecommerce"}[1m]))
100 * sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="ecommerce"}[1m])) / sum by (pod) (kube_pod_container_resource_requests{namespace="ecommerce", resource="cpu"})

# Pod counts and node health
sum by (deployment) (kube_deployment_status_replicas_ready{namespace="ecommerce"})
sum(kube_pod_status_phase{namespace="ecommerce", phase="Pending"})
count(kube_node_info)
100 - (avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[1m])) * 100)
```

Grafana API check (with the Grafana port-forward on 3001 running):

```powershell
$headers = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes('admin:admin')) }
(Invoke-RestMethod http://localhost:3001/api/dashboards/uid/ecommerce-showcase -Headers $headers).dashboard | Select-Object title, uid, version
```

`install.ps1` already performs this API check after applying the ConfigMap, using a temporary
port-forward on a free local port that is stopped before the script exits.

## Troubleshooting

- **`node-exporter` in `RunContainerError`**: Docker Desktop cannot bind-mount `/` with propagation.
  `helm/kube-prometheus-stack-values.yaml` disables `prometheus-node-exporter.hostRootFsMount`; keep
  it disabled. Node CPU and memory metrics still work from `/proc` and `/sys`.
- **HPA shows `<unknown>` or 0 desired replicas for the first minute**: metrics-server and the HPA
  controller need a scrape cycle. Wait 30 to 60s after creating an HPA; real HPAs settle on 1
  replica at idle. A brief `<unknown>` window during a run usually means metrics-server or the app
  pods were just restarted (add-on upgrade, redeploy, or rolling restart); the HPA recovers on its
  next sync once the new pods report metrics.
- **No ecommerce targets in Prometheus**: confirm pods are running with labels `metrics=enabled` and a
  named port `http` (`kubectl -n ecommerce get pods --show-labels`), confirm the PodMonitor exists in
  namespace `monitoring` (`kubectl -n monitoring get podmonitor ecommerce-services`), and check
  `http://localhost:9090/targets` for job `monitoring/ecommerce-services`. Prometheus discovers all
  namespaces, so no Helm labels are needed on the PodMonitor. If an old PodMonitor also exists in
  `ecommerce`, delete it (`kubectl -n ecommerce delete podmonitor ecommerce-services`) or re-run
  `install.ps1`, otherwise each pod is scraped twice. After `down.ps1`/`up.ps1` allow up to ~30s for
  the new pods to be discovered; the PodMonitor itself does not need to be re-applied.
- **k6 exits immediately with a connection error**: start
  `kubectl -n ecommerce port-forward svc/ecommerce-gateway-nginx 8080:80`, then check
  `http://localhost:8080/healthz`. Use `-BaseUrl` if you forwarded to another port.
- **Checkout failures in k6 or on the dashboard**: most likely stock depletion of the selected
  product (`insufficient_stock`), or payments configured to decline. Check `GET /api/products` for
  `available` stock and override `-CheckoutProductId`.
- **Dashboard missing from Grafana**: confirm the ConfigMap has label `grafana_dashboard=1` in
  namespace `monitoring` and inspect the sidecar logs above. The bundled Kubernetes dashboards are
  intentionally disabled; only `Ecommerce Showcase` is provisioned.
- **Re-running install**: `install.ps1` is idempotent (`helm upgrade --install`, `kubectl apply`, label
  overwrite). It never switches kubectl contexts and refuses to run outside the `docker-desktop`
  context. To remove the stack entirely: `helm uninstall monitoring -n monitoring` (Prometheus data
  lives in an `emptyDir`, so it is removed with the pod).
