# Ops dashboard API contract (AWS)

The React ops dashboard (served at `/ops/` through the gateway, behind HAProxy basic auth) reads from three read-only gateway endpoints. All are implemented in `apps/ecommerce-gateway/src/ops`. None accept arbitrary PromQL, paths or Kubernetes object names.

HAProxy basic auth protects `/ops*` and `/api/ops*` on the HTTPS frontend. Other `/api/*` storefront routes stay public. The dashboard is same-origin with the API, so the browser sends the HAProxy credentials automatically after the prompt.

## GET /api/ops/overview

Snapshot of the workload cluster. Read from the Kubernetes API (in-cluster ServiceAccount) plus metrics-server (`metrics.k8s.io/v1beta1`). Never returns secrets, tokens, kubeconfigs or environment variables.

```json
{
  "timestamp": "2026-12-17T05:40:00.000Z",
  "namespace": "ecommerce",
  "prometheus": { "configured": true, "reachable": true },
  "nodes": [
    {
      "name": "ip-10-30-0-12",
      "pool": "gateway",
      "instanceType": "t3.micro",
      "zone": "ap-southeast-1a",
      "internalIp": "10.30.0.12",
      "roles": ["worker"],
      "ready": true,
      "allocatable": { "cpuMilli": 2000, "memoryMi": 1900 },
      "usage": { "cpuMilli": 42, "memoryMi": 420 }
    }
  ],
  "pods": [
    {
      "name": "gateway-6d9f7c8b5-abcde",
      "service": "gateway",
      "component": "gateway",
      "node": "ip-10-30-0-12",
      "phase": "Running",
      "ready": true,
      "restarts": 0,
      "cpuMilli": 35,
      "memoryMi": 95,
      "requests": { "cpuMilli": 500, "memoryMi": 128 },
      "limits": { "cpuMilli": 1500, "memoryMi": 512 }
    }
  ],
  "hpas": [
    {
      "name": "gateway-hpa",
      "service": "gateway",
      "currentReplicas": 1,
      "desiredReplicas": 1,
      "minReplicas": 1,
      "maxReplicas": 2,
      "targetCpuUtilization": 60,
      "currentCpuUtilization": 18
    }
  ],
  "deployments": [
    { "name": "gateway", "service": "gateway", "desired": 1, "ready": 1, "available": 1, "updated": 1 }
  ],
  "events": [
    {
      "time": "2026-12-17T05:39:58.000Z",
      "type": "Normal",
      "reason": "ScalingReplicaSet",
      "object": "deployment/payments",
      "message": "Scaled up replica set payments-7c9d to 2",
      "service": "payments"
    }
  ]
}
```

- `nodes`: every Node. `pool` is `gateway|inventory|payments|platform` from label `ecommerce.microservice`, `control-plane` when `node-role.kubernetes.io/control-plane` is present, else `other`. `roles` includes `control-plane` for the CP. `instanceType` from `node.kubernetes.io/instance-type` (or `beta.kubernetes.io/instance-type`). `zone` from `topology.kubernetes.io/zone`. `usage` from metrics-server nodes, `null` when unavailable. `allocatable` in milli-CPU and MiB.
- `pods`: pods in namespace `ecommerce` only. `requests` and `limits` are optional objects summing container resource requests/limits (`cpuMilli`, `memoryMi`); they are omitted when a pod declares no such resource. Public read endpoint: these are the workload's own resource settings, not cloud credentials. The dashboard divides per-pod `cpuMilli` by `requests.cpuMilli` and `memoryMi` by `limits.memoryMi ?? requests.memoryMi` to show each pod/VPS as a percentage. `service` is `gateway|inventory|payments` for the three app Deployments (label `app.kubernetes.io/component` or name prefix), `ingress` for the NGF data plane pod, else `other`. `component` is the `app.kubernetes.io/component` label (or `ingress`/`other`). `cpuMilli`/`memoryMi` from metrics-server pods, `null` when missing. `node` is `spec.nodeName` or `null`.
- `hpas`: HPAs in `ecommerce`, with `currentReplicas`/`desiredReplicas` from status (fall back to 0), min/max from spec, target CPU utilization from first Resource metric, current CPU utilization from first current metric (or `null`).
- `deployments`: Deployments in `ecommerce`; `desired` from `spec.replicas` (default 1), `ready`/`available`/`updated` from status or 0.
- `events`: latest 30 Events in namespace `ecommerce`, newest first, time from `lastTimestamp`/`eventTime`/`series.lastObservedTime`; `object` as `kind/name` lower-case kind; `service` inferred from name when it starts with gateway/inventory/payments, else `null`.
- `prometheus`: `configured` is whether `PROMETHEUS_URL` is set; `reachable` from a short `/-/ready` or `/-/healthy` probe (timeout ~1.5s). Never fail the whole overview because Prometheus is down.
- If the Kubernetes API cannot be reached, return HTTP 503 with `{ "error": "..." }`.

## GET /api/ops/metrics?window=15

Fixed PromQL queries evaluated with `query_range` against `PROMETHEUS_URL` (step 15s). `window` is minutes, clamped to 5..60 (default 15). No arbitrary query parameter is accepted.

```json
{
  "available": true,
  "windowMinutes": 15,
  "stepSeconds": 15,
  "series": [
    { "key": "gatewayRps", "label": "Gateway requests/s", "unit": "req/s", "points": [[1765940000000, 12.5], [1765940015000, null]] },
    { "key": "gatewayErrorPct", "label": "Gateway 5xx rate", "unit": "%", "points": [] },
    { "key": "gatewayP95Ms", "label": "Gateway p95 latency", "unit": "ms", "points": [] },
    { "key": "inventoryRps", "label": "Inventory gRPC calls/s", "unit": "req/s", "points": [] },
    { "key": "inventoryErrorPct", "label": "Inventory gRPC error rate", "unit": "%", "points": [] },
    { "key": "paymentsRps", "label": "Payments gRPC calls/s", "unit": "req/s", "points": [] },
    { "key": "paymentsErrorPct", "label": "Payments gRPC error rate", "unit": "%", "points": [] }
  ]
}
```

Queries (namespace label is added by Prometheus pod discovery):
- `gatewayRps`: `sum(rate(ecommerce_http_requests_total{namespace="ecommerce"}[1m]))`
- `gatewayErrorPct`: `100 * sum(rate(ecommerce_http_requests_total{namespace="ecommerce",status=~"5.."}[1m])) / clamp_min(sum(rate(ecommerce_http_requests_total{namespace="ecommerce"}[1m])), 1e-9)`
- `gatewayP95Ms`: `1000 * histogram_quantile(0.95, sum by (le) (rate(ecommerce_http_request_duration_seconds_bucket{namespace="ecommerce"}[1m])))`
- `inventoryRps`: `sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="inventory"}[1m]))`
- `inventoryErrorPct`: `100 * sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="inventory",status!="ok"}[1m])) / clamp_min(sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="inventory"}[1m])), 1e-9)`
- `paymentsRps`: `sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="payments"}[1m]))`
- `paymentsErrorPct`: `100 * sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="payments",status!~"OK"}[1m])) / clamp_min(sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="payments"}[1m])), 1e-9)`

Prometheus returns timestamps in seconds and string values; map them to `[epochMs, number|null]` (`NaN`/infinite → `null`). If `PROMETHEUS_URL` is not configured or a query fails, return `{ "available": false, "reason": "...", "windowMinutes": ..., "stepSeconds": 15, "series": [] }` with HTTP 200 so the UI can degrade gracefully.

## GET /api/ops/logs?service=gateway&lines=120

`service` = `gateway|inventory|payments` (default `gateway`, invalid → 400). `lines` clamped to 20..200 (default 120).

```json
{
  "service": "gateway",
  "timestamp": "2026-12-17T05:40:02.000Z",
  "pods": ["gateway-6d9f7c8b5-abcde"],
  "lines": [
    { "pod": "gateway-6d9f7c8b5-abcde", "timestamp": "2026-12-17T05:40:01.123Z", "line": "[access] GET /api/products 200 12ms" }
  ]
}
```

- List pods in `ecommerce` for the service (label `app.kubernetes.io/component=<service>`, fallback name prefix). Include Running/Ready pods (and Pending pods with no logs gracefully skipped). For each pod fetch Kubernetes pod logs with `tailLines=80&timestamps=true` (container optional; tolerate per-pod failures). Merge, sort by timestamp ascending (lines without timestamp go first/last stably), keep the last `lines`.
- Gateway access logging: sampled concise stdout lines like `[access] GET /api/products 200 12ms` (cap roughly 5/sec plus all 5xx; never log request bodies, tokens or query secrets) so the live logs panel shows real traffic under k6 without flooding. Existing Nest error logs remain.

## RBAC / environment

- Namespace `ecommerce` ServiceAccount `default` gets a read-only ClusterRole: nodes, pods, pods/log, services, endpoints, events, namespaces (get/list/watch where supported), `metrics.k8s.io` nodes/pods (get/list), `autoscaling` horizontalpodautoscalers (get/list/watch), `apps` deployments/replicasets (get/list/watch). No write verbs. Keep existing GHCR pull secret handling on the default ServiceAccount working.
- Gateway env: `PROMETHEUS_URL=http://prometheus.observability.svc.cluster.local:9090` (overlay only; optional locally).
