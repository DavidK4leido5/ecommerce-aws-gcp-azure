# QA Verification Report: ecommerce-showcase (Northstar Supply)

**Verdict: PASS (post-fix).** All functional, API, data-consistency, storefront UI/accessibility, observability and repository checks pass. The pre-fix intermittent NGF 502 storm (28.15% failures in baseline run #1) did not recur after the deployed mitigation: 4 post-fix k6 load runs, 93,112 requests total, 0 failed requests, 0 NGF `no live upstreams` / `connection reset` / error lines, exit 0 on every run, HPA scaled gateway 1 -> 2 and inventory 1 -> 3 and returned to 1/1 each time, and Prometheus showed 3/3 ecommerce targets up. Residual limitations: NGF-originated 502s remain invisible on the Grafana gateway 5xx panel (known observability gap), the checkout path was not load-tested under sustained concurrency, the stack is single-node local with single Postgres and mock payments by default, and one host-level pod restart occurred during QA with no data loss (section 3.2).

- Independent QA performed by `qa-verifier` against the live local Docker Desktop Kubernetes stack, the deployed images, and the repo `HEAD` working tree.
- Pre-fix baseline (2026-12-16 22:52 to 23:17 +08:00): functional, API, data-consistency, UI and observability checks passed; the k6 load test exposed an intermittent NGF 502 storm (1 of 2 baseline runs failed thresholds: 7,860 / 27,912 requests = 28.15% HTTP 502 over an 11 s window).
- Mitigation was implemented by the team (NGF `UpstreamSettingsPolicy` with `maxFails=0` + upstream keepalive, gateway CPU limit 500m -> 1000m, gateway Node `keepAliveTimeout=65s` / `headersTimeout=66s`) and deployed before 23:13 +08:00.
- Post-fix load re-verification and final checks were repeated on 2026-12-17 05:18 to 06:18 +08:00 after a host tool-worker crash forced a Docker Desktop / Kubernetes pod restart (all ecommerce containers restarted once; Postgres PVC persisted, no data loss). Four post-fix load runs (three scripted runs plus one validation run of the fixed script) all passed; QA cleanup and final cluster verification completed at 06:18 +08:00.

## 1. Environment and artifacts

| Item | Value |
| --- | --- |
| Repo root | `C:\Users\Dev\Desktop\Dev\ecommerce-showcase` |
| Cluster | Docker Desktop Kubernetes, context `docker-desktop`, single node |
| Namespaces | `ecommerce` (app), `monitoring` (kube-prometheus-stack), `nginx-gateway` (NGF control plane) |
| QA window (pre-fix baseline) | 2026-12-16 22:52:39 to 23:17 +08:00 (14:52 to 15:17 UTC) |
| QA window (post-fix, after host restart) | 2026-12-17 05:18 to 06:18 +08:00 (2026-12-16 21:18 to 22:18 UTC) |
| Tools | Node v24.21.0, pnpm 12.6.0, k6 2.4.0 (`.tools/k6.exe`), Playwright 1.61.1 (global, Chromium headless), kubectl, psql via `kubectl exec` |
| Access | `kubectl -n ecommerce port-forward svc/ecommerce-gateway-nginx 8080:80`; Grafana `:3001` (admin/admin); Prometheus `:9090` |
| Delivery commit state | No git commit made by QA; working tree untracked as handed over. QA only wrote `infra/qa/**` and `docs/qa-report.md`. |

Repeatable QA scripts added (owned by QA):

- `infra/qa/api-e2e.mjs`: 56-check API and DB consistency suite (catalog, happy checkout, idempotency, validation/not-found, insufficient stock, payment decline via `MOCK_PAYMENT_OUTCOME` toggle + restore, metrics, final stock reconciliation). Run with `node infra/qa/api-e2e.mjs` while the 8080 port-forward is up; supports `--skip-decline`.
- `infra/qa/load-verify.mjs`: runs N k6 load iterations with `-CheckoutRate 0`, samples HPA/deployment/pod state every 3 s, waits for scale-down, parses k6 summary and NGF access/error logs, checks Prometheus `up` targets. Run with `node infra/qa/load-verify.mjs --runs 3`.
- Scratch Playwright scripts/screenshots, one-off analysis scripts and transient evidence JSON/log files (`%TEMP%\qa-*`) were written outside the repo and deleted during cleanup; everything needed is recorded in this report. Additional docs: `infra/qa/README.md`.

## 2. Repository checks (independent)

Run from repo root on 2026-12-16 22:53 +08:00 (pre-fix `HEAD`; log `%TEMP%\qa-repo-checks.log`):

| Command | Exit | Result |
| --- | --- | --- |
| `cmd /c "pnpm typecheck"` | 0 | `contracts`, `gateway`, `inventory`, `payments` all `tsc --noEmit` clean |
| `cmd /c "pnpm test"` | 0 | 16 test files / 189 tests passed (contracts 1 file / 2 tests; gateway 9 files / 110 tests; inventory 2 files / 37 tests; payments 4 files / 40 tests) |
| `cmd /c "pnpm build"` | 0 | contracts build + gateway/inventory/payments `tsc -p tsconfig.build.json` clean |

Post-mitigation re-run on 2026-12-17 05:42 +08:00 on the mitigated working tree (new `http-server.ts` keepalive code; log `%TEMP%\qa-repo-checks-postfix.log`): `pnpm typecheck` exit 0; `pnpm test` exit 0 with 17 test files / 191 tests passed (contracts 1 file / 2 tests; gateway 10 files / 112 tests, including new `http-server.test.ts` 2 tests; inventory 2 files / 37 tests; payments 4 files / 40 tests); `pnpm build` exit 0.

## 3. Deployment and cluster health

### 3.1 Pre-fix baseline (2026-12-16 22:52 to 23:00 +08:00)

- `ecommerce` pods: all `Running`/`1/1`, 0 restarts, no OOMKills; `migrate-gateway`, `migrate-inventory`, `migrate-payments` Jobs `Complete 1/1` (12 to 14 s each).
- Deployments: gateway 1/1, inventory 1/1, payments 1/1, postgres 1/1, NGF data plane `ecommerce-gateway-nginx` 1/1.
- Gateway API: `GatewayClass/nginx` Accepted/SupportedVersion/ResolvedRefs all True; `Gateway/ecommerce-gateway` Accepted=True + Programmed=True; `HTTPRoute/ecommerce` parent conditions Accepted=True + ResolvedRefs=True.
- Services/EndpointSlices present: `ecommerce-gateway-nginx` ClusterIP 80; `gateway` 80 -> pod port 3000; `inventory` 50051+3000; `payments` 50051+3000; `postgres` 5432.
- HPA baseline: gateway `cpu: 9%/60%` 1 replica, inventory `cpu: 9%/60%` 1 replica (numeric targets, metrics-server healthy).
- Live storefront not the placeholder: `GET /` 200, 22,402 bytes, title `Northstar Supply — Good tools for focused days`; `GET /styles.css` 200, 37,880 bytes; `GET /app.js` 200, 40,886 bytes; `/healthz` 200 `{status:ok,service:gateway}`.
- Application logs: gateway/inventory/payments logs show normal startup; only expected checkout `WARN` lines (`INSUFFICIENT_STOCK`, `PAYMENT_DECLINED`) from QA error-path tests; no exceptions, crashes or OOM.
- NGF data plane logs: clean before load; only `kubectl port-forward` connection churn.

### 3.2 After host crash / pod restart (2026-12-17 05:15 to 05:19 +08:00)

- The DSH tool worker crashed at ~2026-12-16 23:17 +08:00 mid-QA; the resumed session found that Docker Desktop/Kubernetes had restarted all `ecommerce` containers once at ~05:15 +08:00 (pod `RESTARTS=1`, `lastState` terminated). No action by QA caused this; no `down.ps1`/`up.ps1`/Helm operations were run.
- Post-restart health at 05:18 +08:00: all ecommerce pods `Running`/`1/1` (gateway-58478f87fc-nrnhl, inventory-5b7b445b59-6mvkc, payments pod, postgres, ecommerce-gateway-nginx, migration Jobs still `Complete`); HPA numeric `gateway-hpa cpu: 10%/60% 1`, `inventory-hpa cpu: 11%/60% 1`; monitoring pods `Running` (Grafana 3/3, Prometheus 2/2, KSM 1/1, node-exporter 1/1, operator 1/1; restart counts 1 to 3 from the host restart).
- Data survived the restart (Postgres PVC): order/payment/reservation rows from pre-crash QA tests still present; inventory stock sum 264 available / 0 reserved at 05:18 before post-fix E2E; 10 products.
- Interrupted state from the crashed session: the interrupted `api-e2e.mjs` run had left `payments` Deployment env `MOCK_PAYMENT_OUTCOME=fail` and 3 partial orders (happy `340a36ba-...`, `PAYMENT_DECLINED` not reached; insufficient `4fcc93f0-...`, `7179e9e3-...`). QA restored `MOCK_PAYMENT_OUTCOME=success` at 05:19 +08:00, waited for rollout, verified payments pod `1/1` with env `success`; then re-ran the full E2E suite (56/56 PASS).
- Gateway API after restart: Gateway Accepted=True/Programmed=True; HTTPRoute Accepted=True/ResolvedRefs=True; GatewayClass conditions True.
- Mitigation persisted across restart: gateway Deployment CPU limit `1` (1000m), ReplicaSet `gateway-58478f87fc`; `UpstreamSettingsPolicy/gateway-upstream-settings` Accepted=True/Accepted + Programmed=True/Programmed with `maxFails: 0`, `keepAlive {connections: 64, requests: 1000, time: 5m, timeout: 60s}`, targetRef Service `gateway`.
- NGF generated config after restart (pod IP changed to 10.1.0.135): `upstream ecommerce_gateway_80 { random two least_conn; zone ...; server 10.1.0.135:3000 max_fails=0; keepalive 64; keepalive_requests 1000; keepalive_time 5m; keepalive_timeout 60s; }`.
- Prometheus ecommerce targets: 3/3 active and `up` (gateway-58478f87fc-nrnhl, inventory-5b7b445b59-6mvkc, payments pod) under job `monitoring/ecommerce-services`.
- Live storefront / API after restart: `/healthz` 200; `/` 200 22,402 bytes with Northstar Supply; `/api/products` 10 products, total available 264.

## 4. API end-to-end and data consistency

Script: `infra/qa/api-e2e.mjs` (56 checks). Three complete runs plus one interrupted run:

| Run | Window (+08:00) | Result | Evidence |
| --- | --- | --- | --- |
| A (pre-fix) | 22:57:22 to 22:58:16 | 56/56 PASS after fixing one QA-script assertion (`payments.failure_reason` is `''` not NULL for success) | `%TEMP%\qa-api-e2e-mxq98425.json` |
| B (interrupted) | 23:16 to 23:17 | stopped mid decline-path when the worker crashed; left 3 orders and env `fail` (see 3.2) | partial rows only |
| C (post-fix, after restart) | 05:20 to 05:22 | 56/56 PASS, including decline + restore | `%TEMP%\qa-api-e2e-mxqmwqu0.json` |

### 4.1 Catalog and happy checkout (clean pre-fix run, order `cb6395ed-59a9-49f6-83ff-8a98a5ef9993`)

- `GET /api/products`: 200, 10 products in catalog order, names/prices match `packages/contracts/src/catalog.ts`; DB `gateway_db.products` = 10, `inventory_db.stock` rows = 10; API `available`/`reserved` equal DB `stock` for all 10.
- Request: 2 x Studio Headphones + 1 x Ceramic Pour-Over Set, with client-injected `totalCents: 1`, `currency: EUR`, per-item `unitPriceCents: 1` and a fake item `name`, `customerEmail: qa+happy-mxq98425@example.com`, `idempotencyKey: qa-idem-mxq98425`.
- Response: `201`, `order.id = cb6395ed-59a9-49f6-83ff-8a98a5ef9993`, `status=paid`, `totalCents=22000` (2 x 8900 + 4200; server-side), `currency=USD`, items in cart order with catalog prices, `paymentReference=mock_cb6395ed-59a9-49f6-83ff-8a98a5ef9993`, `failureReason=null`; `idempotencyKey` not exposed.
- Stock: Studio Headphones 23 -> 21, Ceramic Pour-Over Set 29 -> 28; `reserved` back to 0 for both; API and DB agree.
- DB: `gateway_db.orders` row paid / 22000 / USD / email / payment ref / idempotency key; 2 `order_items` rows with server prices; `inventory_db.reservations` 1 row status `confirmed` with 2 matching `reservation_items`; `payments_db.payments` 1 row `succeeded` / 22000 USD / provider `mock` / provider ref = order payment ref / idempotency key = order id / empty failure reason.
- `GET /api/orders/:id`: 200, same order; items sorted by name (Ceramic Pour-Over Set before Studio Headphones).

### 4.2 Idempotent replay

- Replay same key + same body: `200`, same order id/total/status. Replay same key with a different valid body (1 x Linen Desk Mat): `200` original order, no side effects.
- Stock unchanged before/after both replays; `payments` for the order still 1 row; `orders` for the key still 1 row.

### 4.3 Validation, unknown product, unknown order

- 8 invalid payloads -> `400 VALIDATION_ERROR` with `{error,message}`: empty items, quantity 0, quantity 100, fractional quantity, invalid email, duplicate product combined quantity 101. Malformed JSON -> `400 VALIDATION_ERROR` (`Request body must be valid JSON.`).
- Unknown product UUID and non-UUID product id -> `400 PRODUCT_NOT_FOUND`; no order or payment row created for those emails.
- Unknown order UUID -> `404 ORDER_NOT_FOUND`; invalid order id -> `404 ORDER_NOT_FOUND`; `GET /api/orders` -> `404 ORDER_NOT_FOUND` (intended API is `GET /api/orders/:id` only; lead confirmed and corrected the root README during QA).
- No stock, order or payment side effects from any of these paths.

### 4.4 Insufficient stock (409)

- 99 x Noise-Cancelling Earbuds (12 available) -> `409 INSUFFICIENT_STOCK` (`Not enough stock for one or more items in your cart.`). Order `8ba3fe82-f2e1-45e8-b7f8-b9038d8f8ead`: `failed`, total `980100`, `paymentReference null`, `failureReason` starts `INSUFFICIENT_STOCK:`; `order_items` 1 row qty 99; 0 payment rows; 0 reservation rows; stock unchanged 12 available / 0 reserved (API and DB).
- Multi-item partial failure (1 x Studio Headphones + 99 x Earbuds) -> `409`; order `ff56a214-94f8-4da1-bea5-2c9a9e3fa91b` failed; 0 payment rows; Studio Headphones stock not deducted. Reserve is atomic per order.

### 4.5 Payment decline path and restore

- `kubectl -n ecommerce set env deployment/payments MOCK_PAYMENT_OUTCOME=fail`; rollout completed; pod env verified `fail`, Ready; then checkout 2 x Linen Desk Mat (5600):
  - Response `402 PAYMENT_DECLINED` (`Payment was declined. No charge was made.`).
  - Order `5a60a51f-c5e6-44ca-bcc0-34f97ce481a5`: `failed`, total `5600`, `paymentReference null`, `failureReason: PAYMENT_DECLINED: mock_payment_declined`.
  - `payments_db.payments`: 1 row `failed` / 5600 / `mock_payment_declined` / provider `mock`.
  - `inventory_db.reservations`: 1 row `released`; stock Linen Desk Mat 40 available / 0 reserved before and after (restored).
  - Replay of the declined order with the same key -> `200` with `status=failed`, 1 payment row, stock unchanged.
- Restored `MOCK_PAYMENT_OUTCOME=success`; rollout completed; pod env verified `success`, Ready. Post-restore checkout 1 x Smart Desk Lamp -> `201` paid order `f7cd93be-19cc-458c-8935-14a9504dd6f7`, payment `succeeded` 5600, reservation `confirmed`, stock 21 -> 20, reserved 0.
- The post-fix E2E run (05:20 to 05:22 +08:00) repeated the entire flow including fail/restore: 56/56 PASS; payments env left at `success` and payment pod Ready.

### 4.6 Metrics and final reconciliation

- `GET /metrics` exposes `ecommerce_http_requests_total`, histogram buckets and `ecommerce_checkout_total`. After the two complete pre-fix runs: `success=10, validation_error=14, product_not_found=4, insufficient_stock=4, payment_declined=2` (counts include replays as success).
- Inventory DB `sum(reserved)=0` at rest; API stock equals DB stock for all 10 products; no leaked reservations.
- Post-fix E2E run C (05:20 to 05:22 +08:00) orders: `ce634671-83ed-4df2-8e56-f458a2e4edb6` happy paid 22000; `2482da42-0a36-4fb9-b93a-b79a595ee10b` insufficient failed 980100; `da372d70-0f12-4585-bea1-54b2c4aeda23` multi-item insufficient failed 989000; `023ac34a-bcf9-47a6-aa3e-c86764c28fa8` declined failed 5600; `0a35a606-1503-4214-a71d-5a5acbe265d1` post-restore paid 5600. After that run: orders paid 12 / failed 14; payments succeeded 12 / failed 3; reservations confirmed 12 / released 3.

## 5. Load test and HPA: pre-fix baseline

Command: `powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -CheckoutRate 0` (default profile: ~80 VUs, 2m35s products ramp + hold; checkout disabled to preserve stock). Gateway port-forward `8080 -> svc/ecommerce-gateway-nginx:80`. HPA: gateway min 1 max 2, inventory min 1 max 3, CPU target 60%.

### 5.1 Baseline run #1 (2026-12-16 22:59:13 to 23:01:50 +08:00): FAIL, exit 99, 502 storm

- k6: exit `99`; 27,912 requests (`http_reqs`), 27,911 iterations, 80 VUs; `http_req_failed = 28.15%` (7,860 / 27,912, threshold `<10%`); `checks = 71.83%` (threshold `>90%`); p95 636 ms, p99 897 ms, max 2.89 s. No timeouts.
- HPA timeline (HPA events + 3 s samples):
  - 22:59:12 baseline 1/1 (CPU 9%/9%). k6 starts 22:59:13.
  - 22:59:58 gateway desired 2 (CPU 492%) and inventory desired 2 (CPU 281%); new pods created 22:59:54.
  - 23:00:11 gateway 2/2 Ready, inventory 2/2 Ready.
  - 23:00:59 inventory desired 3 (CPU 128%); pod created 23:00:55; 23:01:11 inventory 3/3 Ready.
  - k6 ends 23:01:50 (ramp-down done ~23:01:48). Scale-down: gateway 2 -> 1 at 23:02:56 (ready 23:03:00); inventory 3 -> 2 at 23:02:56, 2 -> 1 at 23:03:57. Gateway idle again ~66 s after k6 end, inventory ~127 s after.
- Failure evidence: all 7,860 failures were HTTP `502` from NGF in the 11 s window 23:00:45 to 23:00:56 +08:00 (15:00:45 to 15:00:56 UTC); per-second 502 counts: 288, 752, 744, 764, 761, 765, 741, 784, 728, 748, 733, 52. No request outside that window failed.
- NGF logs: 7,860 x `no live upstreams while connecting to upstream ... upstream: "http://ecommerce_gateway_80/api/products"`; 3 x `recv() failed (104: Connection reset by peer) while reading response header from upstream` at 15:00:45Z on both gateway pods (10.1.0.106 and 10.1.0.121) and at 15:01:15Z on 10.1.0.106 only (that one did not cascade).
- Gateway metrics: 0 x 5xx; ~20,369 `/api/products` requests reached gateway and returned 200. All 7,860 502s were generated by NGF before reaching the gateway.
- Pod/log state at the time: gateway pods 0 restarts, no OOM, logs clean; memory 73 to 92 MiB of 512 MiB; CPU at 15:00:45Z 387m and 343m (limit 500m), CFS throttled periods ~6.6 to 7.4 per second (~7% of periods); Node event-loop lag max 0.40 s at the 15:00:45Z sample (peak 0.56 s at 15:00:30Z). No NGF nginx reload at 15:00:45Z (control-plane config update for the new pod was logged at 15:00:09Z). Gateway pod .121 had been serving traffic since ~15:00:15Z and had handled ~2,185 requests before the storm.
- Mechanism: NGF's generated upstream block at that time had no `max_fails`/`fail_timeout` tuning and no keepalive, so nginx defaults applied (`max_fails=1`, `fail_timeout=10s`). A single reset on each peer within the same second marked both gateway endpoints unavailable; with no live upstreams NGF returned 502 immediately for ~10 s (all 80 VUs then retried at ~750 req/s) until `fail_timeout` expired. The trigger for the two simultaneous connection resets was not conclusively pinned on the gateway side (no crash/OOM/starvation observed); the new keepalive alignment plus `maxFails=0` removes both the trigger hypothesis and the 10 s black-hole amplification.

### 5.2 Baseline run #2 (2026-12-16 23:05:10 to 23:07:47 +08:00): PASS, exit 0, 2 resets without cascade

- k6: exit `0`; 20,305 requests, 20,304 iterations, 80 VUs; `http_req_failed = 0.00%`; `checks = 100.00%` (40,608/40,608); p95 723 ms, p99 1.09 s, max 2.67 s. All thresholds passed.
- HPA timeline: 23:05:59 gateway desired 2 (CPU 498%), inventory desired 2 (220%); 23:06:11 both 2/2 Ready; 23:06:56 inventory desired 3; 23:07:09 inventory 3/3 Ready; k6 ends 23:07:47. Scale-down: gateway 2 -> 1 at 23:08:56; inventory 3 -> 2 at 23:08:56, 2 -> 1 at 23:09:56 (gateway ~69 s, inventory ~129 s after k6 end).
- NGF: 0 x 502, 0 x `no live upstreams`, but 2 x `recv() failed (104: Connection reset by peer)` on the new gateway pod 10.1.0.125 at 15:06:33Z and 15:07:22Z. Each was absorbed by NGF retrying the healthy peer; no client-visible failure.
- Conclusion from baseline: the reset trigger was still present and intermittent; the cascade to 502s happened only when both peers were marked down at once. This is the defect the mitigation addresses.

## 6. Mitigation deployed by the team (verified by QA)

Implemented in tasks 29 and 30, verified live at 23:13 +08:00 and again after the host restart at 05:18 +08:00:

1. `UpstreamSettingsPolicy/gateway-upstream-settings` (namespace `ecommerce`, `gateway.nginx.org/v1alpha1`, targetRef Service `gateway`): `healthCheck.passive.maxFails: 0`; `keepAlive: {connections: 64, requests: 1000, time: 5m, timeout: 60s}`. Status: Accepted=True (reason Accepted), Programmed=True (reason Programmed); ancestor Gateway `ecommerce-gateway`.
2. NGF generated config verified with `kubectl -n ecommerce exec deploy/ecommerce-gateway-nginx -c nginx -- cat /etc/nginx/conf.d/http.conf`: before restart `server 10.1.0.127:3000 max_fails=0; keepalive 64; keepalive_requests 1000; keepalive_time 5m; keepalive_timeout 60s;`; after restart `server 10.1.0.135:3000 max_fails=0; keepalive 64; keepalive_requests 1000; keepalive_time 5m; keepalive_timeout 60s;`. No `fail_timeout` peer-ejection path remains because `max_fails=0` disables passive failure counting.
3. Gateway Deployment CPU limit raised 500m -> 1000m, request stays 100m (HPA basis); new ReplicaSet `gateway-58478f87fc`. At post-fix peak, gateway pods ran at ~0.45 to 0.49 cores each (447% to 600% of the 100m request) without hitting the limit.
4. Gateway Node HTTP server: `keepAliveTimeout=65s`, `headersTimeout=66s` (`apps/ecommerce-gateway/src/http-server.ts`, called from `src/main.ts` after `listen`), aligned above NGF's 60 s upstream `keepalive_timeout`. Idle NGF upstream keepalive connection to gateway:3000 confirmed from `/proc/net/tcp` in both pods (1 idle connection after the policy took effect).
5. Root README corrected to remove the non-existent `GET /api/orders` list row (done by lead during QA).

## 7. Load test and HPA: post-fix verification (2026-12-17)

Command: `node infra/qa/load-verify.mjs --runs 3 --checkout-rate 0` (identical k6 profile to baseline runs, `-CheckoutRate 0`). Evidence: `%TEMP%\qa-load-postfix.log` and `%TEMP%\qa-load-verify-*.json`. Baseline before run 1: HPA 1/1, pods 1/1, Prometheus targets 3/3. Stock total 260 available before and after, 0 reserved (no checkout traffic).

### 7.1 Post-fix run 1 (05:23:21 to 05:26:00 +08:00): PASS

- k6: exit `0`; `http_reqs=19,535`; `http_req_failed=0%` (0/19,535); `checks=100%`; p95 775.07 ms; max 1.67 s; 80 VUs; all thresholds passed.
- NGF logs since run start: 19,718 lines, 19,536 parsed access lines, 19,536 x HTTP 200 (19,535 `/api/products` + 1 `/healthz`), 0 x 5xx; 0 `[error]` lines; 0 `no live upstreams`; 0 `recv() failed` / `Connection reset by peer`.
- HPA events/samples: 05:23:57 gateway 1 -> 2 and inventory 1 -> 2 (CPU 498%/220% at first sample; gateway new pod ready ~05:24:10); 05:24:57 inventory 2 -> 3; inventory 3/3 Ready by 05:25:15; k6 ends 05:26:00. Scale-down: 05:26:57 inventory 3 -> 2 and gateway 2 -> 1; 05:27:57 inventory 2 -> 1; script confirmed HPA/pod baseline back at 1/1 by 05:29:01 (gateway ~57 s, inventory ~117 s after k6 end).
- Prometheus targets 3/3 up before and after; no gateway restarts/OOM during run (restart counts unchanged at 1 from the host restart); Pod CPU at 05:25:00: gateway 0.447 / 0.490 cores, inventory 0.494 / 0.021 cores (new inventory pod just started); node CPU 51.1%; 0 pending pods; 1 node.
- Dashboard capture at ~05:25:00 during peak: 20 panel headers, 0 `No data`; 125.0 req/s, 5xx 0.00%, p95 963.20 ms, gRPC 121.7 req/s, gRPC p95 522.25 ms, checkout success 100%; HPA current/desired/max panels and pod/node/CPU panels rendered live. Prometheus snapshot at 21:25:00Z: gateway `/api/products` RPS 124.15, p95 0.963 s, inventory gRPC RPS 121.71, gRPC p95 0.522 s, HPA desired 2/2 (current still 1 on the 15 s KSM sample during scale-out), gateway ready 2 / inventory ready 2, node count 1.

### 7.2 Post-fix run 2 (05:29:02 to 05:31:39 +08:00): PASS

- k6: exit `0`; `http_reqs=26,825`; `http_req_failed=0.00%` (0/26,825); `checks=100%`; p95 528.7 ms, p99 703.23 ms, max 900.28 ms; 80 VUs.
- HPA: 05:29:57 gateway desired 2 and inventory desired 2 (events, 55 s after start); samples: gateway 2/2 Ready 05:30:07, inventory 2/2 Ready 05:30:11; 05:30:57 inventory desired 3 (115 s after start); inventory 3/3 Ready 05:31:07. k6 ends 05:31:39. Scale-down events: 05:32:57 gateway 2 -> 1 and inventory 3 -> 2 (78 s after k6 end); 05:33:57 inventory 2 -> 1 (138 s after k6 end); HPA/pod baseline confirmed 05:35:03 (note: Kubernetes scales the pods first; HPA `status.currentReplicas` lags pod removal by up to ~1 min).
- NGF logs since run start: 27,014 lines; 26,826 access lines, all HTTP 200 (26,825 `/api/products` + 1 `/healthz`); 0 `[error]` lines; 0 `no live upstreams`; 0 `Connection reset by peer`; 0 non-2xx.
- Prometheus targets 3/3 up before/after; stock total 260 -> 260; gateway/inventory restarts unchanged during run.

### 7.3 Post-fix run 3 (05:35:05 to 05:37:43 +08:00): PASS

- k6: exit `0`; `http_reqs=23,988`; `http_req_failed=0.00%` (0/23,988); `checks=100%`; p95 595.61 ms, p99 726.15 ms, max 1.36 s; 80 VUs.
- HPA: 05:35:57 gateway desired 2 and inventory desired 2 (events, 52 s after start); samples: gateway 2/2 Ready 05:36:08, inventory 2/2 Ready 05:36:12; 05:36:57 inventory desired 3 (112 s after start); inventory 3/3 Ready 05:37:11. k6 ends 05:37:43. Scale-down events: 05:38:57 gateway 2 -> 1 and inventory 3 -> 2 (74 s after k6 end); 05:39:57 inventory 2 -> 1 (134 s after k6 end); HPA/pod baseline confirmed 05:41:02.
- NGF logs since run start: 24,179 lines; 23,989 access lines, all HTTP 200 (23,988 `/api/products` + 1 `/healthz`); 0 `[error]`; 0 `no live upstreams`; 0 `Connection reset by peer`; 0 non-2xx.
- Prometheus dynamic discovery during scale-out: 5 active ecommerce targets at 05:36:59 (gateway x2, inventory x2, payments x1, all `up`; inventory 3rd pod ready 05:37:11); back to 3/3 at rest.
- Prometheus targets 3/3 before/after; stock total 260 -> 260; restarts unchanged during run.

### 7.4 Script validation run with the fixed `load-verify.mjs`

Caveat on runs 1 to 3: the long-running `load-verify.mjs` process was started before the `maxBuffer` fix for large `kubectl logs` output was applied to the script, so its in-process NGF analysis returned no data (`NGF: ... undefined`) and its summary line mislabeled the three passing runs. All other run data (k6, HPA timeline/events, targets, stock) came from that run and is valid. NGF counts for runs 1 to 3 were verified separately with the same log queries (tables above: 0 errors, 0 no-live-upstreams, 0 resets in all three). The committed script now uses a 64 MB buffer, treats an NGF parse error as `ERROR` (never PASS/FAIL), reports resets separately, and bases PASS on k6 exit 0 + 0 failed requests/checks + parsed NGF with 0 no-live-upstreams/0 non-2xx/0 error lines + Prometheus 3/3 targets. It was re-run end-to-end after the fix:

Post-fix validation run (2026-12-17 05:43:59 to 05:50:04 +08:00, `--runs 1 --checkout-rate 0`, tag `mxqnr0g6`): **PASS**, script exit 0, `ALL RUNS PASS`.

- k6: exit `0`; `http_reqs=22,764`; `http_req_failed=0.00%` (0/22,764); `checks=100%`; p95 679.41 ms, p99 873.79 ms, max 1.27 s; 80 VUs.
- NGF (parsed by the fixed script): 22,765 access lines, `statuses={"200":22765}`, `/api/products` 22,764 x 200 + 1 x `/healthz`; `noLive=0`, `resets=0`, `errorLines=0`, `non2xx=0`.
- HPA: 05:44:57 gateway desired 2 and inventory desired 2 (events, 58 s after start); gateway 2/2 Ready 05:45:05, inventory 2/2 Ready 05:45:12; 05:45:57 inventory desired 3 (118 s after start); inventory 3/3 Ready 05:46:12. k6 exits 05:46:38. Scale-down events: 05:47:57 gateway 2 -> 1 and inventory 3 -> 2 (79 s after k6 end); 05:48:57 inventory 2 -> 1 (139 s after k6 end); HPA/pod baseline confirmed 05:50:04.
- Prometheus targets 3/3 before/after; stock total 255 -> 255; restarts unchanged during run.
- Script output:

```text
run 1: exit=0 failed=0% checks=100% p95=679.41ms noLive=0 resets=0 non2xx=0 access=22765 targets=3/3 -> PASS
ALL RUNS PASS
```

Post-fix aggregate (runs 1 to 4): 93,112 k6 requests, 0 failed requests/checks, 0 NGF resets, 0 `no live upstreams`, 0 NGF error lines, 4/4 exit 0. Pre-fix baseline aggregate (runs 1 to 2): 48,217 requests, 7,860 failed (16.3% overall; run 1: 28.15%), 7,860 `no live upstreams`, 5 connection resets (3 + 2).

## 8. Observability: Prometheus and Grafana

### 8.1 Prometheus

- Active ecommerce targets (`state=active`): `monitoring/ecommerce-services` scrape job, 3 pods (gateway, inventory, payments), all health `up`, 15 s scrape; `up{namespace="ecommerce"} = 1` for 3/3. Verified pre-fix, post-mitigation, and after host restart (3/3).
- Stale-target note: at 22:53 +08:00 `up{namespace="ecommerce"}` still briefly returned series for job `ecommerce/ecommerce-services` (PodMonitor remnant from before it was moved to `monitoring`); after the staleness window only `monitoring/ecommerce-services` targets remained, no duplicate scrape.
- Pre-fix metrics retained across the host restart (TSDB data under the Prometheus emptyDir survived container restart; pre-fix query at 15:00:45Z returned data). One Prometheus WARN at restart: `A lockfile from a previous execution already existed. It was replaced` (expected after container restart). No Prometheus level=error lines after restart.
- Query evidence (post-fix peak, 21:25:00Z): gateway `/api/products` RPS 124.15; gateway p95 0.963 s; inventory `GetStock` RPS 121.71; inventory gRPC p95 0.522 s; no 5xx series; 0 pending pods; 1 node; node CPU 51.1%; HPA max 2 (gateway) / 3 (inventory); deployment ready gateway 2 / inventory 2 / payments 1; checkout outcomes show earlier `success` and failure series from API tests.
- Prometheus log check after the host restart: 1 WARN (lockfile replaced on container restart) and 0 level=error lines; since 05:26 +08:00 no error/warn lines. Active targets all `up` (11/11 at the check, including the 3 ecommerce pods).
- During post-fix scale-out QA observed Prometheus discover the new pods dynamically: 5 active `up` ecommerce targets at 05:36:59 +08:00 (gateway x2, inventory x2, payments x1), back to 3/3 at rest.

### 8.2 Grafana dashboard

- API check: `GET /api/dashboards/uid/ecommerce-showcase` -> title `Ecommerce Showcase`, uid `ecommerce-showcase`, version 1, refresh `10s`, time `now-15m`; 24 panels = 4 row headers (`Service overview`, `Traffic & latency`, `Autoscaling`, `Pods & nodes`) + 20 data panels; all data panels use datasource uid `prometheus`; every required metric is referenced.
- Panel list: 6 stat tiles (Gateway request rate, Gateway 5xx error rate, Gateway p95 latency, gRPC request rate, gRPC p95 latency, Checkout success rate); 6 traffic/latency panels (Gateway API request rate by route, Gateway error rate, Gateway p95 latency by API route, gRPC request rate by method, gRPC p95 latency by service, Checkout results over time); 2 autoscaling panels (Gateway HPA replicas, Inventory HPA replicas); 6 pod/node panels (Running pods by deployment, Pending pods, Nodes, Node CPU usage, Pod CPU usage in cores, Pod CPU vs requests with 60% HPA target line).
- Playwright visual capture 1 (pre-fix, during baseline run #2 at ~23:06 +08:00): `NO_DATA_COUNT=0`, 20 panel headers rendered, live values: 169.2 req/s, 5xx 0.00%, p95 674.57 ms, gRPC 166.2 req/s, gRPC p95 55.099 ms, checkout success 100.0%; HPA/pods/CPU panels rendered. (Scratch screenshot deleted.)
- Playwright visual capture 2 (post-fix, during run 1 peak at ~05:25:00 +08:00, 1600x2300 full dashboard): `NO_DATA_COUNT=0`, 20 panel headers, live values 125.0 req/s, 5xx 0.00%, p95 963.20 ms, gRPC 121.7 req/s, gRPC p95 522.25 ms, checkout success 100.0%. Screenshot inspected: service tiles, traffic charts, gateway error-rate chart, HPA current/desired/max step lines (gateway 1->2, inventory 1->3), running pods, pending pods 0, nodes 1, node CPU, pod CPU cores and pod CPU vs 60% target all rendered with data. (Scratch screenshot `qa-grafana-peak.png` deleted at cleanup.)
- Grafana console during capture: one 404 for an optional resource (favicon/plugin asset), no page errors. Grafana logs at 05:25:14 to 05:25:15 showed context-canceled / 499 / 500 for in-flight dashboard queries caused by Playwright closing the browser mid-refresh; Prometheus itself logged no errors and targets stayed up. After that window (05:26 to 05:45 +08:00) Grafana logs had 0 level=error lines, and there were no Prometheus errors/warnings.
- **Observability gap (medium, documented as known limitation):** the 502s generated by NGF are not counted by gateway metrics, so the `Gateway 5xx error rate` panel (and the `Gateway error rate` chart) reported 0.00% during the pre-fix storm when k6 saw 28.15% failures. Only k6 client-side metrics and NGF access/error logs expose that failure mode. Recommendation: add NGF/ingress metrics or a synthetic end-to-end probe to the dashboard, or annotate the dashboard that gateway 5xx excludes NGF-generated 502s.

## 9. Storefront UI (Playwright)

Script: scratch Playwright ESM in `%TEMP%` (deleted at cleanup), using global Playwright 1.61.1 + Chromium headless, against `http://localhost:8080` through the Gateway API. Clean run 2026-12-16 23:11:38 to 23:12:40 +08:00: **38/38 checks PASS** (evidence `%TEMP%\qa-ui-mxq9rj9g.json`); this ran across the gateway rolling update to the post-mitigation ReplicaSet (both pods serve the same storefront). Screenshots inspected visually (desktop top, desktop receipt, desktop 409, mobile top, mobile drawer, mobile receipt) then deleted.

### 9.1 Desktop 1440x1000

- Load: title `Northstar Supply — Good tools for focused days`; hero `Good tools for focused days.`; 10 product cards in catalog order with prices `$89.00 ... $19.00`; stock badges matched live stock (`Only N left` for <=15, `In stock` otherwise); collection status `10 products loaded.`; no horizontal overflow (scrollWidth 1440 = innerWidth 1440).
- Accessibility basics: `lang=en`, skip link to `#top`, `main#top`, single `h1`; email input has `<label for="customer-email">` and `aria-describedby=email-hint`; cart toggle `aria-controls=cart-panel`, cart panel `aria-label="Shopping cart"`; receipt dialog `aria-labelledby=receipt-title`; all 10 add buttons have descriptive `aria-label` (`Add <product> to cart`); 0 unnamed visible buttons.
- Cart: add Studio Headphones -> count 1, toggle aria-label `Open cart, 1 item`, toast `Studio Headphones added to cart.`, total `$89.00`; add Ceramic Pour-Over Set -> 2 lines, total `$131.00`, checkout label `Checkout · $131.00`; increment Headphones to 2 -> line `$178.00`, total `$220.00`; decrement -> `$131.00`; remove Pour-Over -> `$89.00`, 2 lines -> 1; re-add Pour-Over and increment Headphones -> 2 lines, total `$220.00`.
- Email validation: `not-an-email` -> client-side error `Please enter a valid email address, or leave the field blank.`, input marked invalid, **0** `POST /api/checkout` requests sent. Valid email clears the error.
- Real checkout: order `6356b647-d8af-4c36-966a-76968981bdfe`, receipt `Paid`, total `$220.00`, email `qa+ui-desktop-mxq9rj9g@example.com`, payment ref `mock_6356b647-d8af-4c36-966a-76968981bdfe`, placed `Dec 16, 2026, 11:12 PM`, items `Studio Headphones 2 x $89.00 = $178.00` and `Ceramic Pour-Over Set 1 x $42.00 = $42.00`; receipt matches `GET /api/orders/:id` (paid, 22000, 2 items).
- Post-payment: cart cleared (localStorage `northstar.cart.v1 = []`, badge hidden, toggle aria-label `Open cart, empty`, button disabled `Your cart is empty`); silent `GET /api/products` refresh fired (resource count 1 -> 2); stock Studio Headphones 17 -> 15 and Ceramic Pour-Over Set 26 -> 25, reserved 0; DB order paid/22000, payment succeeded/22000, reservation confirmed.
- Receipt close: `Continue shopping` closes the dialog and leaves the empty cart; focus moves to the collection heading.
- 409 path (controlled over-order, no stock consumed): cart allows 11 x Noise-Cancelling Earbuds while 10 in stock (total `$1,089.00`); checkout -> `409`, UI error `Some items in your cart just ran low on stock. We've refreshed availability — please review your quantities and try again.`; receipt does not open; cart preserved and clamped to 10 with notice `We adjusted your cart to match current stock.`; Earbuds badge stays `Only 10 left`; stock unchanged 10 available / 0 reserved. DB: order `0950c72d-66f1-4cf8-b9fb-4cb569c4ce98` failed, total `108900`, qty 11, reason `INSUFFICIENT_STOCK: ... has 10 available, requested 11`, 0 payments, 0 reservations.
- Console/page errors: 0 page errors; the only console error and failed response were the intentional `409` from `/api/checkout` in the 409 test; no other failed resources.

### 9.2 Mobile 390x844

- Load: 10 products; `scrollWidth=390` equals `innerWidth=390`, body scrollWidth 390 (no horizontal overflow).
- Drawer: closed on load and `inert=true`, `aria-expanded=false`, cart toggle visible. Add Earbuds -> toggle aria-label `Open cart, 1 item`, `aria-expanded` stays false. Open -> drawer occupies 0..390 px within the 390 px viewport, `inert=false`, focus moves to `#cart-close`, no overflow. `Escape` closes -> `aria-expanded=false`, focus returns to `#cart-toggle`, panel `inert=true` again. Re-open works.
- Stepper and checkout: increment Earbuds to 2 -> total `$198.00`; email `qa+ui-mobile-mxq9rj9g@example.com`; checkout -> receipt order `99c67efa-a106-4f1e-a41d-3782b777d14c`, `Paid`, `$198.00`, `2 x $99.00 = $198.00`, payment ref `mock_99c67efa-...`, matches `GET /api/orders/:id` (19800, paid, qty 2); DB paid 19800, payment succeeded 19800, reservation confirmed.
- Post-payment: cart cleared; stock badge visually refreshed `Only 10 left` -> `Only 8 left`; API/DB stock 10 -> 8, reserved 0. Receipt close leaves clean state (`Your cart is empty`, no overflow).
- Console/page errors: 0 console errors, 0 page errors, 0 failed HTTP responses.

### 9.3 UI test data and script history

- SQL-visible UI orders from the clean run: paid `6356b647-...` ($220), `99c67efa-...` ($198); failed 409 `0950c72d-...`. Two earlier executions of the same QA script (before correcting QA-script assertions that hard-coded stock after earlier runs) also created orders `de7af44d-...`, `57dd9fd9-...`, `95fb804c-...`, `2845b165-...`, `a41c16b7-...`. These are test data in local Postgres only; nothing was deleted.
- Post-fix UI re-run on 2026-12-17 05:42 +08:00 (`qa-ui-mxqnoh2l.json`): **38/38 PASS** again. Desktop paid order `775e6ab3-3eb8-4f78-9221-507448e49615` ($220.00; Studio Headphones 11 -> 9, Ceramic Pour-Over Set 23 -> 22); 409 path with 9 x Noise-Cancelling Earbuds against 8 in stock ($891.00) -> failed order `3eaf707e-3d85-4949-a0e3-9b43594ab0d7` total 89100, no payment, no reservation, stock unchanged 8/0, cart clamped to 8 with notice; mobile paid order `9211e74f-b26c-4fa6-bb0b-e661edcacadf` ($198.00, 2 x Earbuds; stock 8 -> 6, badge `Only 8 left` -> `Only 6 left`); all layout, drawer/focus/Escape, receipt, cart-clear, stock-refresh and accessibility checks passed; no unexpected console/page errors.

## 10. Findings, observations and residual risks

| # | Severity | Status | Finding | Evidence / repro |
| --- | --- | --- | --- | --- |
| 1 | High (blocking for load acceptance) | **Fixed and re-verified post-fix** | Intermittent NGF 502 storm during k6 load: baseline run #1 returned 7,860 / 27,912 (28.15%) HTTP 502 in 11 s and k6 exit 99. Trigger: simultaneous `Connection reset by peer` on both gateway pods; amplifier: NGF upstream defaults (`max_fails=1`, `fail_timeout=10s`) marked both endpoints down -> `no live upstreams`. Baseline run #2 had 2 resets on one pod with no cascade (pass). | Repro: `infra/load/run.ps1 -CheckoutRate 0`; NGF logs at 15:00:45 to 15:00:56Z; section 5.1. Mitigation in section 6; post-fix runs in section 7. |
| 2 | Medium | Fixed | Gateway CPU limit 500m was saturated under load (492% of 100m request, ~7% CFS throttling); raised to 1000m while request stays 100m for HPA. Post-fix pods peak ~0.45 to 0.49 cores with headroom. | CPU/throttle queries at 15:00:45Z; section 5.1 and 6. |
| 3 | Medium | Open, accepted as known limitation | Observability gap: NGF-generated 502s are invisible in gateway metrics and Grafana 5xx panels (0.00% shown during a 28.15% client failure window). k6 + NGF logs are the only signal. | Section 8.2; compare baseline run #1 k6 vs gateway 5xx. Recommend NGF metrics/synthetic probe or dashboard annotation. |
| 4 | Low | Fixed in docs | Root README listed `GET /api/orders` as `Recent orders`, but the API returns `404 ORDER_NOT_FOUND` (intended: only `GET /api/orders/:id`; gateway README documented this). Lead corrected root README during QA; API verified as 404. | Section 4.3. |
| 5 | Low | Observation | `payments.failure_reason` is `''` (not NULL) for successful payments by schema (`notNull().default('')`); API exposes `null`. DB checks should expect empty string. | Pre-fix QA script assertion corrected; no product defect. |
| 6 | Low | Observation | Stale Prometheus series for the old `ecommerce/ecommerce-services` job lingered briefly after the PodMonitor move to `monitoring`; gone after staleness, active targets 3/3 under `monitoring/ecommerce-services`. | Section 8.1. |
| 7 | Low | Observation | Host/tool-worker crash at ~23:17 +08:00 led to a Docker Desktop pod restart at ~05:15 +08:00; all ecommerce containers restarted once, Postgres PVC data survived, interrupted QA state (payments env `fail`, port-forwards, Playwright) was recovered by QA. No application data loss; shows single-node local stack recovers from pod restart. | Section 3.2. |
| 8 | Info | By design | Storefront allows over-stock quantities in the cart (up to 99) so the real server 409 can be exercised; server is the source of truth and UI clamps after 409. Verified in section 9.1. | Intentional per gateway README. |
| 9 | Info | Limitation | k6 runs used `-CheckoutRate 0` for HPA testing to preserve stock; the checkout path was verified functionally (API E2E, UI, decline, idempotency) but not under sustained concurrent checkout load. Payments has no HPA (fixed 1 replica). | Scope note. |
| 10 | Info | Limitation | Local single-node Docker Desktop stack: single Postgres (no HA), Prometheus emptyDir storage (survives container restart but not pod deletion), mock payments provider default (Stripe adapter implemented but not live-tested), unauthenticated `GET /api/orders/:id` (UUID as capability, documented). | Known limitations in READMEs. |
| 11 | Info | Test data | QA left checkout orders (paid and failed) and stock decrements in local Postgres as evidence; no data deleted. Final counts: orders paid 14 / failed 15; payments succeeded 14 / failed 3; reservations confirmed 14 / released 3; stock 255 available / 0 reserved (Studio Headphones 9, Mechanical Keyboard 18, Ceramic Pour-Over Set 22, Linen Desk Mat 40, Portable SSD 15, Smart Desk Lamp 19, Insulated Travel Mug 50, Noise-Cancelling Earbuds 6, Walnut Laptop Stand 16, Braided USB-C Cable 60). | DB queries; section 11. |

### Additional residual risks

- No dedicated HPA for NGF data plane or Postgres; single NGF data-plane pod is a single point of failure for ingress during a node/pod restart (observed: brief downtime while the host restarted).
- Upstream keepalive is now enabled (64 connections); under a much larger load profile, keepalive pool sizing and `max_fails=0` (no passive ejection of a dead pod) rely on NGF/Service endpoint readiness to remove unhealthy pods. If a gateway pod hangs while still Ready, NGF will keep sending it traffic; liveness/readiness probes remain the guard.
- Grafana dashboard time range 15m and Prometheus 12h retention are demo settings.

## 11. Cleanup and final state

- Payments Deployment env restored to `MOCK_PAYMENT_OUTCOME=success`; payments pod `payments-6fb98655d7-c6jx7` Ready with 0 restarts after restore, verified at 06:18 +08:00; also verified before and after the post-fix E2E decline test.
- Final cleanup at 06:18 +08:00: all 52 remaining `%TEMP%\qa-*` files (Playwright scripts and screenshots, k6 logs, evidence JSONs, one-off analysis scripts) deleted; 0 `qa-*` files remain. The pre-existing `%TEMP%\qa-dsh` directory (created 2026-11-07, not a QA artifact) was left untouched. Transient `%TEMP%` evidence paths cited earlier in this report no longer exist; all key values are transcribed here.
- No port-forward processes remain (`kubectl` process count 0) and no listeners on 8080 / 3001 / 9090; the QA port-forwards were stopped after the runs. No background QA jobs left running.
- No scratch files added to the repo; QA-owned files are `infra/qa/api-e2e.mjs`, `infra/qa/load-verify.mjs`, `infra/qa/README.md` and `docs/qa-report.md`.
- Apps, namespace, monitoring, Postgres data and Helm releases left running; no namespaces deleted; no `down.ps1`/`up.ps1`/Helm reinstall executed by QA. No git commit made.
- Final cluster state at report time (2026-12-17 06:18 +08:00): ecommerce pods `ecommerce-gateway-nginx-7465797bd4-5ls6h` 1/1 Running (restarts 1 from the host restart), `gateway-58478f87fc-nrnhl` 1/1 Running (restarts 1), `inventory-5b7b445b59-6mvkc` 1/1 Running (restarts 1), `payments-6fb98655d7-c6jx7` 1/1 Running (restarts 0), `postgres-b7b844bb8-fpt4x` 1/1 Running (restarts 1); `migrate-gateway`, `migrate-inventory`, `migrate-payments` Jobs 0/1 Completed 1/1 (restarts 0); `gateway-hpa` `cpu: 11%/60%` 1/2 replicas, `inventory-hpa` `cpu: 10%/60%` 1/3 replicas; gateway Deployment CPU limit `1` (1000m) / request 100m, ReplicaSet `gateway-58478f87fc`; payments env `MOCK_PAYMENT_OUTCOME=success`; Gateway `ecommerce-gateway` Accepted=True + Programmed=True, HTTPRoute `ecommerce` Accepted=True + ResolvedRefs=True, UpstreamSettingsPolicy `gateway-upstream-settings` Accepted=True + Programmed=True; monitoring pods `monitoring-grafana` 3/3, `prometheus-monitoring-kube-prometheus-prometheus-0` 2/2, `monitoring-kube-prometheus-operator` 1/1, `monitoring-kube-state-metrics` 1/1, `monitoring-prometheus-node-exporter` 1/1 all Running; Prometheus ecommerce targets last checked 3/3 up at 05:50 +08:00 before the port-forwards were stopped; final DB state stock 255 available / 0 reserved, orders paid 14 / failed 15, payments succeeded 14 / failed 3, reservations confirmed 14 / released 3. Temp QA artifacts deleted; no port-forwards running; stack left running.

## Appendix: commands used

```powershell
# repo checks
cmd /c "pnpm typecheck"; cmd /c "pnpm test"; cmd /c "pnpm build"
# API E2E
node infra/qa/api-e2e.mjs
# load + HPA + NGF verification (gateway port-forward on 8080)
node infra/qa/load-verify.mjs --runs 3 --checkout-rate 0
# equivalent single k6 run
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -CheckoutRate 0
# decline toggle (performed by api-e2e.mjs and restored)
kubectl -n ecommerce set env deployment/payments MOCK_PAYMENT_OUTCOME=fail
kubectl -n ecommerce set env deployment/payments MOCK_PAYMENT_OUTCOME=success
# port-forwards used for QA
kubectl -n ecommerce port-forward svc/ecommerce-gateway-nginx 8080:80
kubectl -n monitoring port-forward svc/monitoring-grafana 3001:80
kubectl -n monitoring port-forward svc/monitoring-kube-prometheus-prometheus 9090:9090
```
