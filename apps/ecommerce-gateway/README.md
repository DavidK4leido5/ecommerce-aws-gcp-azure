# @ecommerce/gateway

NestJS 12 HTTP gateway for the ecommerce showcase.
It serves the React Northstar Supply storefront and the `/ops` operations dashboard
from the built `apps/ecommerce-web` bundle at `/` and `/ops/`, exposes the
product/checkout/order API plus the read-only `/api/ops/*` dashboard API, calls the
inventory and payments services over gRPC, and persists orders in `gateway_db`
through Drizzle + `pg`.

## Runtime

| Env | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | required | Postgres connection string for `gateway_db`; startup fails fast with a clear error when missing. |
| `DB_POOL_MAX` | `5` | Maximum connections in this process's `pg` Pool. Positive integer only; unset/blank uses 5 and an invalid value fails startup. Tune with the RDS connection budget below. |
| `PORT` | `3000` | Must be an integer 1..65535. |
| `INVENTORY_GRPC_URL` | `inventory:50051` | Inventory service address. |
| `PAYMENTS_GRPC_URL` | `payments:50051` | Payments service address. |
| `PROTO_DIR` | contracts `proto/` | Optional override read by `@ecommerce/contracts` `protoPath()`. |
| `CORS_ORIGINS` | unset (no CORS) | Comma-separated browser origins allowed to call the API cross-origin, e.g. `https://davidk4leido5.github.io`. Scheme + host + optional port only (no path, wildcard, or credentials); trimmed, normalized, deduplicated. Unset/blank disables CORS entirely (same-origin only); invalid entries fail startup with a clear error. |
| `PROMETHEUS_URL` | unset (metrics unavailable) | Optional base URL of the workload-cluster Prometheus, e.g. `http://prometheus.observability.svc.cluster.local:9090` (set by the AWS overlay). Unset/blank makes `/api/ops/metrics` return `{ available: false, ... }`; topology and logs still work. Normalized by trimming trailing slashes. |
| `WEB_DIST_DIR` | `<repo>/apps/ecommerce-web/dist` | Optional override for the built React SPA directory served at `/` and `/ops/` (tests use it; Docker and local tsx resolve the default relative to the repo). |

The gateway starts even when Postgres or the gRPC services are temporarily
unreachable (`/healthz` stays green); DB and upstream failures are reported on
the affected requests as JSON errors. gRPC channels connect lazily and every
RPC has a 5s deadline.

After `app.listen`, `src/http-server.ts` sets the Node HTTP server `keepAliveTimeout = 65000` ms and `headersTimeout = 66000` ms (longer than NGF's upstream keepalive timeout) while leaving `requestTimeout` at the Node default. This keeps NGF's upstream keepalive pool from seeing idle-socket resets under load; `test/http-server.test.ts` covers the values.

Cross-origin browser access is opt-in through `CORS_ORIGINS` (`src/cors.ts`). When it is unset or blank the gateway does not call `enableCors` at all, so the storefront served from `/` and local tooling stay same-origin only. When origins are listed, Nest enables CORS for `GET`, `POST`, and `OPTIONS` with `Content-Type` and `Accept` allowed and credentials disabled; unlisted origins receive no `Access-Control-Allow-Origin` header. See [Static deployment (GitHub Pages)](#static-deployment-github-pages).

```powershell
# from the repo root
pnpm --filter @ecommerce/gateway db:generate   # regenerate drizzle/ from src/db/schema.ts
pnpm --filter @ecommerce/gateway db:migrate    # tsx src/db/migrate.ts
pnpm --filter @ecommerce/gateway db:seed       # tsx src/db/seed.ts (catalogSeed, onConflictDoNothing)
pnpm --filter @ecommerce/gateway build
pnpm --filter @ecommerce/gateway typecheck
pnpm --filter @ecommerce/gateway test
```

Compiled scripts: `node dist/db/migrate.js` and `node dist/db/seed.js` resolve the
migrations folder as `<app>/drizzle` from both `src/db/*.ts` (tsx) and
`dist/db/*.js` (container). Static assets are served from the built React app at
`apps/ecommerce-web/dist` (resolved from `dist/main.js` as `../../ecommerce-web/dist`;
`src/static-assets.ts` holds the resolver, `/ops` asset rewrite and SPA fallback).
Build the SPA before starting the gateway locally: `pnpm --filter @ecommerce/web build`.
The gateway image builds it automatically for `SERVICE=ecommerce-gateway`.

## HTTP API

All error responses are JSON `{ error, message }`. Successful shapes:

- `GET /healthz` -> `{ "status": "ok", "service": "gateway" }` (no DB/upstream dependency).
- `GET /metrics` -> Prometheus text exposition (`prom-client`).
- `GET /api/products` -> `{ products: [{ id, name, description, priceCents, currency, available, reserved }] }`.
  Products come from `gateway_db` in deterministic catalog order (seed `created_at`, then name, then id).
  Catalog rows and their static JSON fields are cached in memory per gateway process; products are seed-only and immutable, so restart gateway pods after changing the catalog or re-seeding. An empty catalog is not cached. Every request still calls inventory `GetStock`, and stock is never cached. Verified live in the 08:43 run on 2026-12-18: 160 VUs, 442,898 requests, 1,005.8 req/s average, about 1.3k peak, aggregate HTTP p95 182.14 ms, steady plateau p95 below 50 ms after scale-out, 6 failed requests. The 20:23 run on 2026-12-17 before the cache sent 368,279 requests at 836.4 req/s average (1,188 req/s peak).
  Stock is merged from inventory `GetStock`; missing stock items become `available: 0, reserved: 0`. Inventory failure -> `502 { error: 'INVENTORY_SERVICE_ERROR', message }`.
- `POST /api/checkout` -> `201 { order }` on success, `200 { order }` on an idempotent replay.
- `GET /api/orders/:id` -> `200 { order }`; missing, blank, or invalid id -> `404 { error: 'ORDER_NOT_FOUND', message }` (`/api/orders` and `/api/orders/` also return `ORDER_NOT_FOUND`).
- `GET /api/ops/overview` -> live cluster snapshot: nodes/VPS pools, pods, HPAs, deployments, recent events (Kubernetes API + metrics-server). Returns 503 JSON when the Kubernetes API is unavailable.
- `GET /api/ops/metrics?window=15` -> fixed Prometheus series for gateway RPS/5xx/p95 and inventory/payments gRPC RPS/error rates. `window` is clamped to 5..60 minutes. Returns `200 { available: false, reason, series: [] }` when Prometheus is unset or a query fails.
- `GET /api/ops/logs?service=gateway&lines=120` -> recent pod logs for `gateway`, `inventory` or `payments` (invalid service -> 400), merged from the current pods and capped to 20..200 lines.

Full shapes and security rules are in [docs/ops-api-contract.md](../../docs/ops-api-contract.md). On AWS, HAProxy requires HTTP Basic Auth for `/ops*` and `/api/ops*`; locally the endpoints are unauthenticated like the rest of the API.

Order shape:

```json
{ "order": {
  "id": "uuid", "status": "paid|failed|pending_payment", "customerEmail": "...",
  "totalCents": 20600, "currency": "USD",
  "items": [{ "productId": "uuid", "name": "...", "unitPriceCents": 8900, "quantity": 2 }],
  "paymentReference": "mock_...", "failureReason": null, "createdAt": "2026-...Z"
} }
```

`GET /api/orders/:id` returns items ordered by name (stable); the checkout response returns items in cart order. `paymentReference` and `failureReason` are `null` when unset. `idempotencyKey` is never exposed.

### Checkout request validation (`src/orders/checkout.schema.ts`)

- Body: `{ items: [{ productId, quantity }], customerEmail?, idempotencyKey? }`.
- `items`: 1..50 entries; `productId` non-empty string (trimmed + lowercased); `quantity` integer 1..99.
- Duplicate `productId`s are aggregated in first-seen order; a combined quantity above 99 is rejected.
- `idempotencyKey`: optional string up to 100 chars; omitted/null/blank -> absent.
- `customerEmail`: omitted/null/blank -> `guest@example.com`; otherwise a valid email (max 254 chars).
- Unknown fields (including client prices/totals) are stripped; prices and totals always come from the catalog.
- Invalid -> `400 { error: 'VALIDATION_ERROR', message }`. A malformed JSON body never reaches the controller; the exception filter maps it to the same `VALIDATION_ERROR` shape and counts `validation_error`.

## Checkout saga (`src/orders/checkout.service.ts`)

1. Validate, aggregate, and replay: if `idempotencyKey` matches an existing order, return it as `200 { order }` with no side effects and no downstream calls. Replay applies to any status (a failed order replays as `200` with `status: 'failed'`); the storefront treats a non-`paid` replay as an incomplete attempt.
2. Load products; any missing/non-UUID id -> `400 PRODUCT_NOT_FOUND`, no order created.
3. Compute totals server-side and insert `pending_payment` order + items in one transaction. A unique-key race on `(idempotency_key)` re-fetches and returns the winner as `200`.
4. `inventory.ReserveStock({ order_id, items })`.
5. `payments.CreatePayment({ order_id, amount_cents, currency, idempotency_key: order.id })`.
6. `payment.status === 'succeeded'` -> `inventory.ConfirmStock({ reservation_id })`, then mark paid and store `paymentReference` (`provider_reference`, falling back to the payment id); return `201`.
7. Insufficient stock: gRPC `FAILED_PRECONDITION` or a message containing `INSUFFICIENT_STOCK` -> mark failed, `409 INSUFFICIENT_STOCK`; payments is never called.
8. Declined payment: a resolved `Payment` with `status !== 'succeeded'` -> best-effort `inventory.ReleaseStock`, mark failed, `402 PAYMENT_DECLINED`. A `CreatePayment` gRPC rejection also releases and marks failed; `502 PAYMENT_SERVICE_ERROR` is returned unless the error message explicitly contains `DECLINED` (then `402`). A release failure is logged and never changes the HTTP outcome.
9. Inventory reserve errors: `NOT_FOUND` / `PRODUCT_NOT_FOUND` -> `400 PRODUCT_NOT_FOUND` (order failed); `INVALID_ARGUMENT` and transport/unknown errors -> `502 INVENTORY_SERVICE_ERROR` (order failed); a missing reservation id is treated as a reserve failure.
10. Confirm failure after a successful payment -> log, mark failed, `502 INVENTORY_CONFIRM_ERROR`. There is no release or refund in v1 (documented limitation).

Other decisions:

- DB errors while looking up products/orders/creating an order -> `500 INTERNAL_ERROR` (details only in logs).
- `markPaid` failure after confirm -> `500 INTERNAL_ERROR`; `markFailed` is attempted and the failure is logged.
- Failure reasons are stored as `<CODE>: <detail>` truncated to 500 chars (e.g. `INSUFFICIENT_STOCK: FAILED_PRECONDITION: ...`).
- `markFailed` is best-effort: if it throws, the original checkout error is still returned.
- The catalog is single-currency (USD); the first product's currency is used for the order.
- Logs include order id, payment reference, and upstream error details; response bodies stay generic and never leak internals.

## gRPC clients

`GrpcModule` registers `ClientsModule.registerAsync` with `Transport.GRPC` for inventory and payments using `@ecommerce/contracts` (`INVENTORY_PACKAGE`, `protoPath()`, `GRPC_LOADER_OPTIONS`). `InventoryClient` and `PaymentsClient` wrap `getService('Inventory' | 'Payments')` with `firstValueFrom(...pipe(timeout(5000)))`, cache the service proxy, and expose Promise methods over contract snake_case request/response types. They close the underlying channels on module destroy.

Nest 12 passes the raw `@grpc/grpc-js` `ServiceError` through the client, so `code` is preserved in practice (verified against a local gRPC server and the live cluster). `src/grpc/grpc-errors.ts` still handles `RpcException.getError()`, nested `cause`, string status names, and message-only fallbacks for `INSUFFICIENT_STOCK` / `PRODUCT_NOT_FOUND` / `DECLINED`.

Inventory contract in use: insufficient stock (including unknown product) = `FAILED_PRECONDITION` + `INSUFFICIENT_STOCK`; invalid reserve input = `INVALID_ARGUMENT`; `ConfirmStock` returns status `confirmed` (idempotent when already confirmed); `ReleaseStock` is idempotent on released reservations. Payments contract in use: provider decline is a normal `Payment` with `status: 'failed'` and `failure_reason` (e.g. `mock_payment_declined`); gRPC rejections are validation/idempotency/transport errors. A payment gRPC rejection after reservation releases stock and returns `502 PAYMENT_SERVICE_ERROR`; if the provider actually charged before the transport error, v1 has no reconciliation or refund (known limitation).

## Database (`gateway_db`)

`src/db/schema.ts` defines `products`, `orders` (unique nullable `idempotency_key`), and `order_items` (`order_id` FK cascade, index on `order_id`). Migration `drizzle/0000_easy_gravity.sql` is generated with `drizzle-kit generate`. `seed.ts` inserts `catalogSeed` in order using `onConflictDoNothing({ target: products.id })` and deterministic `created_at` timestamps so product order is stable. `inventory`/`payments` own their own databases; gateway never touches them.

### Connection budget and `DB_POOL_MAX` (AWS RDS)

`DB_POOL_MAX` sets the `pg` Pool `max` for this process: default `5`, positive integer only. Unset or blank uses 5; an invalid value fails startup with `DB_POOL_MAX must be a positive integer`. On AWS the RDS `db.t4g.micro` instance allows `max_connections=79` with `superuser_reserved_connections=3` (about 76 usable). At the HPA maximum of 12 app pods across gateway, inventory and payments, default 5 gives at most 60 runtime connections; the 8 loaded gateway/inventory pods in a products-load run use at most 40. The 19:05 run on 2026-12-17 used the old default of 10: 8 loaded pods x 10 = 80, CloudWatch `DatabaseConnections` peaked at 80, and the gateway returned 1,719 HTTP 502s on `/api/products` (0.43%) from RDS connection exhaustion. Keep `active app pods x DB_POOL_MAX <= 60`; add PgBouncer only if you scale beyond this budget. Migration/seed Jobs are transient and outside steady load. The cap is verified live: the 20:23 run on 2026-12-17 measured `DatabaseConnections` max 40, RDS CPU 37.6%, 5 failed requests (0.0014%), gateway 5xx 0 and inventory gRPC errors 0, so the earlier 502 signature did not recur.

### AWS scaling and cold start

The AWS overlay sets `minReplicas: 2` for `gateway-hpa` (and the inventory/payments HPAs), with `maxReplicas: 4` and the 60% CPU target unchanged. Baseline is two gateway pods packed on the first gateway `t3.micro` VPS (2 x 750m = 1500m of 1750m usable), so it uses the same one VPS and adds no EC2 cost. A 3rd replica stays Pending and triggers Cluster Autoscaler to raise `gateway-md` 1 -> 2; the HPA may jump from 2 to 4, and max 4 = 2 VPS. The 08:43 run on 2026-12-18 (before this change) showed cold-start delays from the gateway image pull and HPA sequencing: gateway HPA 1->2 at 08:44:44 (Ready 08:44:55), 2->3 at 08:44:58, `TriggeredScaleUp` 08:45:22, `NODE +` at 08:45:50, pods scheduled 08:46:17, image pull 08:46:28 to 08:48:08 (1m40s including waiting; actual 810ms), 4/4 Ready at 08:48:16/18. Gateway, inventory and payments KubeadmConfigTemplates now add a non-blocking `preKubeadmCommands` `systemd-run` job that runs `/usr/local/bin/ctr -n k8s.io images pull ghcr.io/davidk4leido5/ecommerce-gateway:latest` with retries while kubeadm joins; a failed pull is harmless, it applies only to new workers after the CAPI template update, and no warm spare is used. The HPA min 2 baseline and pre-pull are implemented but not yet live-tested. Apply steps are in [docs/aws-deployment.md](../../docs/aws-deployment.md).

## Metrics

- `ecommerce_http_requests_total{service="gateway",method,route,status}` (counter)
- `ecommerce_http_request_duration_seconds{service="gateway",method,route,status}` (histogram, buckets `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5`)
- `ecommerce_checkout_total{service="gateway",result}` with `result` in `success, payment_declined, insufficient_stock, product_not_found, validation_error, service_error`
- Default process/event-loop metrics once per process, labelled `service="gateway"`.

Route labels use the Express route pattern (`/api/products`, `/api/checkout`, `/api/orders/:id`, `/healthz`, `/metrics`), never raw ids. Successful static GET/HEAD requests are labelled `route="static"`; unmatched requests (including 404s) use `route="unmatched"`. Malformed JSON on `POST /api/checkout` is counted as `validation_error` and tagged `/api/checkout`. Idempotent replays count as `success`. Each checkout attempt records exactly one outcome in `CheckoutService`.

## React frontend (`apps/ecommerce-web`) and ops dashboard

The Northstar Supply storefront was rewritten from vanilla HTML/JS into a single React 19 + Vite 8 + TypeScript SPA in [`apps/ecommerce-web`](../../apps/ecommerce-web). It contains two routes:

- `/`: the storefront (catalog, stock badges, cart drawer with persistence, checkout idempotency, receipt dialog, order lookup, toasts, accessibility and reduced-motion behavior preserved from the original implementation). Logic lives in `src/storefront/logic.ts` with Vitest coverage; UI is `src/storefront/StorefrontPage.tsx` plus components.
- `/ops` and `/ops/*`: the live operations dashboard (Northstar Ops) that polls `/api/ops/overview`, `/api/ops/metrics` and `/api/ops/logs` to show the infrastructure as live cards, VPS/pod/HPA counts, metrics charts, autoscaling events and logs. See `src/ops/`.

Runtime config comes from `./config.js` (loaded before the app module): `window.__NORTHSTAR_CONFIG__ = { apiBaseUrl, basename }`. `apps/ecommerce-web/public/config.js` defaults to `{ apiBaseUrl: "", basename: "" }` (same-origin gateway). The built bundle uses relative asset URLs (`vite base: './'`) and works at the gateway root, under `/ops/`, and under the GitHub Pages project subpath.

### Serving, API and auth

- **Gateway (same origin):** `src/static-assets.ts` serves the React dist at `/` and rewrites `/ops/config.js`, `/ops/assets/*` and deep `/ops/...` asset requests to the same files; `GET /ops`, `/ops/` and extensionless `/ops/*` return `index.html` (SPA fallback). `/api/`, `/healthz` and `/metrics` are never rewritten. The ops dashboard calls relative `/api/ops/...` URLs. On AWS, HAProxy basic auth protects `/ops*` and `/api/ops*`; the browser prompts once and sends the credentials with XHR/fetch.
- **Ops API module:** `src/ops/` contains the controller, service, pure mappers, in-cluster `node:https` Kubernetes client (projected ServiceAccount token + CA; no kubeconfig), Prometheus `query_range` client (fixed queries only) and the Nest middleware for sampled access logs registered through `OpsModule`. `PROMETHEUS_URL` is optional; the AWS overlay sets it to `http://prometheus.observability.svc.cluster.local:9090` and `ops-rbac.yaml` grants the `ecommerce/default` ServiceAccount read-only access (no secrets, no writes). On AWS, `/api/ops/logs` reads pod logs through the Kubernetes API; no Loki is involved.
- **Access logs:** the middleware writes `[access] METHOD route status durationMs` to stdout, sampled to about max 5 lines/second plus every 5xx; it skips `/metrics`, static assets and `/api/ops*` and never logs bodies, query strings, tokens or ids. Unmatched non-5xx requests are skipped.

### GitHub Pages deployment

The public storefront is still hosted on GitHub Pages at `https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/`; the ops dashboard is not deployed on Pages (Pages cannot enforce server-side auth). The storefront's Ops link points at `API_BASE_URL + /ops/`, and visiting `/ops` on Pages redirects there via the generated `404.html`.

`scripts/build-pages.mjs` (invoked by `.github/workflows/frontend-pages.yml`) copies the built `apps/ecommerce-web/dist` to `_site`, refuses a missing/unbuilt dist, writes `_site/config.js` from the `API_BASE_URL` repository variable plus `basename: "/ecommerce-aws-gcp-azure"`, validates relative references, and emits `404.html` (ops/unknown paths redirect to the API origin / project root). The workflow runs `pnpm install --frozen-lockfile`, `pnpm --filter @ecommerce/web build`, then `node scripts/build-pages.mjs --out _site`. Locally: `pnpm frontend:build` (builds web + writes `dist/pages`) or `pnpm --filter @ecommerce/web build && API_BASE_URL=https://api.example.sslip.io node scripts/build-pages.mjs --out _site`.

### CORS for the Pages origin

When the storefront runs on GitHub Pages it calls the API cross-origin, so the gateway must allow the Pages origin:

```bash
CORS_ORIGINS=https://davidk4leido5.github.io
```

- The value is the exact browser origin: scheme + host + optional port, with **no** repository path. For `https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/`, use `https://davidk4leido5.github.io`. The AWS Kustomize overlay sets this for the AWS environment; multiple origins can be comma-separated (`https://davidk4leido5.github.io,http://localhost:3000`).
- On allow: `Access-Control-Allow-Origin` echoes the request origin, `Vary: Origin` is set, `Access-Control-Allow-Methods: GET,POST,OPTIONS`, `Access-Control-Allow-Headers: Content-Type,Accept`, and `Access-Control-Allow-Credentials` is never sent (the storefront keeps state in `localStorage`, not cookies). `Content-Type: application/json` makes the checkout `POST` a preflighted request; the gateway answers `OPTIONS /api/checkout` with `204` and the headers above. `GET /api/products` is a simple request and needs no preflight.
- Unset/blank `CORS_ORIGINS` means no `enableCors` call at all: no CORS headers are emitted and cross-origin browser calls fail, while same-origin gateway hosting keeps working. Origins not in the list get no `Access-Control-Allow-Origin` header (the handler still runs for non-browser clients). Invalid entries (wildcards, paths, credentials, non-http(s) schemes, malformed URLs) fail startup with a `CORS_ORIGINS` error instead of silently misconfiguring CORS.
- The Pages site and the API base both need HTTPS; a `http://` API base would be blocked as mixed content by the browser.

Quick checks after deploy:

```bash
# allowed Pages origin (expect access-control-allow-origin: https://davidk4leido5.github.io)
curl -sI -H 'Origin: https://davidk4leido5.github.io' https://<api-hostname>/api/products
# checkout preflight (expect 204, allow-methods GET,POST,OPTIONS and allow-headers Content-Type,Accept)
curl -si -X OPTIONS -H 'Origin: https://davidk4leido5.github.io' \
  -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type,accept' \
  https://<api-hostname>/api/checkout
# unlisted origin (expect no access-control-allow-origin header)
curl -sI -H 'Origin: https://evil.example' https://<api-hostname>/api/products
```

## Tests (`test/`, Vitest, no DB; one loopback CORS test)

- `checkout.service.test.ts`: success saga + order + metrics, server-side pricing, aggregation, insufficient stock (no payment), FAILED_PRECONDITION mapping, decline + release, pending payment, payment transport error + release, release failure best-effort, declined-message fallback, confirm failure (no release), non-confirmed status, idempotent replay (paid + failed), idempotency race, product not found, validation, inventory transport/invalid-argument/not-found/no-reservation errors, DB failures, markFailed failure, markPaid failure, payment-reference fallback, metric counts.
- `checkout.schema.test.ts`: validation, trimming/normalization, aggregation, limits, defaults, non-object bodies.
- `order.mapper.test.ts`: camelCase shape, nulls, key set, no mutation.
- `grpc-errors.test.ts`: raw ServiceError, RpcException, nested cause, status names, transport/timeout, classifiers, formatting.
- `grpc-clients.test.ts`: snake_case payloads, response mapping, error preservation, shutdown, timeout.
- `catalog.service.test.ts`: stock merge, missing stock zero, empty catalog, inventory failure -> 502, DB error passthrough, lookup dedupe.
- `metrics.test.ts`: metric names/labels/buckets, default metrics, registry isolation, route resolution, middleware timing.
- `api-exception.filter.test.ts`: JSON error normalization, malformed checkout JSON + metric, status mapping, headers-sent guard.
- `config.test.ts`: defaults, overrides, CORS_ORIGINS parsing/fail-fast, fail-fast `DATABASE_URL`, invalid `PORT`.
- `cors.test.ts`: CORS_ORIGINS parsing/normalization/rejection, options shape (GET/POST/OPTIONS, Content-Type/Accept, no credentials), and real Nest `enableCors` behavior on an ephemeral loopback server (allowed origin headers, checkout preflight, disallowed origin, same-origin requests, empty-origins no-CORS mode).
- `storefront-pages.test.ts`: rewritten for the React Pages pipeline (runs the real CLI against temp fixtures; checks `config.js`, `basename`, dist copy, `404.html`, relative references and error cases).
- `static-assets.test.ts`: gateway dist resolution and the `/ops` asset rewrite / SPA fallback behavior.
- `ops.mappers.test.ts`, `ops.service.test.ts`, `ops.access-log.test.ts`, `ops.kube-client.test.ts`: 79 tests for quantity parsing, classification, HPA/event/time mapping, Prometheus range parsing, HPA/overview/logs behavior with mocked Kubernetes + fetch, log merging, access-log sampling/leak prevention, and in-cluster credential/base-URL handling.
- The React app has its own Vitest suites (`apps/ecommerce-web/src/config.test.ts`, `src/storefront/logic.test.ts`): 40 tests.

## Known limitations

- Confirm failure after a successful payment leaves a captured payment with a failed order; no refund/release is attempted in v1.
- A `CreatePayment` transport error after the provider charged releases stock and marks the order failed; there is no payment reconciliation/refund job.
- Single currency; no auth/admin/customer accounts; no receipt email (the receipt dialog states this).
- The storefront does not cap cart quantities at current stock (only 99/item); over-ordering surfaces the server's 409 and then clamps the cart to refreshed availability.
- The ops dashboard and `/api/ops/*` expose internal topology and logs. On AWS they are protected by HAProxy basic auth (generated at bootstrap), and the API is read-only; the dashboard is not hosted on GitHub Pages (Pages `/ops` redirects to the API origin). Do not expose the workload NodePort or API origin without preserving that auth.
- The ops API reads the Kubernetes API with the `ecommerce/default` ServiceAccount under a read-only ClusterRole. It does not return secrets, tokens or env, but logs can contain customer emails/order details. The gateway access log is sampled; live logs have no historical storage.
- `GET /api/orders/:id` is unauthenticated (order UUID is the capability); acceptable for the showcase, not for production.
- GitHub Pages hosting requires a publicly reachable HTTPS API origin and the Pages origin in `CORS_ORIGINS`; a local-only gateway cannot be called from Pages. The checked-in `config.js` intentionally defaults to same-origin, so Pages only works after the workflow overwrites it.
