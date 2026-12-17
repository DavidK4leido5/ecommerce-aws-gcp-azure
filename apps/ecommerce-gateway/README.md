# @ecommerce/gateway

NestJS 12 HTTP gateway and self-contained storefront for the ecommerce showcase.
It serves the Northstar Supply UI at `/`, exposes the product/checkout/order API,
calls the inventory and payments services over gRPC, and persists orders in
`gateway_db` through Drizzle + `pg`.

## Runtime

| Env | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | required | Postgres connection string for `gateway_db`; startup fails fast with a clear error when missing. |
| `PORT` | `3000` | Must be an integer 1..65535. |
| `INVENTORY_GRPC_URL` | `inventory:50051` | Inventory service address. |
| `PAYMENTS_GRPC_URL` | `payments:50051` | Payments service address. |
| `PROTO_DIR` | contracts `proto/` | Optional override read by `@ecommerce/contracts` `protoPath()`. |
| `CORS_ORIGINS` | unset (no CORS) | Comma-separated browser origins allowed to call the API cross-origin, e.g. `https://davidk4leido5.github.io`. Scheme + host + optional port only (no path, wildcard, or credentials); trimmed, normalized, deduplicated. Unset/blank disables CORS entirely (same-origin only); invalid entries fail startup with a clear error. |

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
`dist/db/*.js` (container). Static assets are served from `<app>/public`, which is
`path.resolve(__dirname, '..', 'public')` from `dist/main.js`.

## HTTP API

All error responses are JSON `{ error, message }`. Successful shapes:

- `GET /healthz` -> `{ "status": "ok", "service": "gateway" }` (no DB/upstream dependency).
- `GET /metrics` -> Prometheus text exposition (`prom-client`).
- `GET /api/products` -> `{ products: [{ id, name, description, priceCents, currency, available, reserved }] }`.
  Products come from `gateway_db` in deterministic catalog order (seed `created_at`, then name, then id).
  Stock is merged from inventory `GetStock`; missing stock items become `available: 0, reserved: 0`. Inventory failure -> `502 { error: 'INVENTORY_SERVICE_ERROR', message }`.
- `POST /api/checkout` -> `201 { order }` on success, `200 { order }` on an idempotent replay.
- `GET /api/orders/:id` -> `200 { order }`; missing, blank, or invalid id -> `404 { error: 'ORDER_NOT_FOUND', message }` (`/api/orders` and `/api/orders/` also return `ORDER_NOT_FOUND`).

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

## Metrics

- `ecommerce_http_requests_total{service="gateway",method,route,status}` (counter)
- `ecommerce_http_request_duration_seconds{service="gateway",method,route,status}` (histogram, buckets `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5`)
- `ecommerce_checkout_total{service="gateway",result}` with `result` in `success, payment_declined, insufficient_stock, product_not_found, validation_error, service_error`
- Default process/event-loop metrics once per process, labelled `service="gateway"`.

Route labels use the Express route pattern (`/api/products`, `/api/checkout`, `/api/orders/:id`, `/healthz`, `/metrics`), never raw ids. Successful static GET/HEAD requests are labelled `route="static"`; unmatched requests (including 404s) use `route="unmatched"`. Malformed JSON on `POST /api/checkout` is counted as `validation_error` and tagged `/api/checkout`. Idempotent replays count as `success`. Each checkout attempt records exactly one outcome in `CheckoutService`.

## Storefront (`public/`)

`index.html`, `styles.css`, `config.js`, `app.js`: self-contained (no CDNs, external fonts, or images; inline SVG sprite and CSS art), vanilla JS. All asset references are relative (`styles.css`, `config.js`, `app.js`), and API URLs are built from `window.__NORTHSTAR_CONFIG__.apiBaseUrl` (empty by default, meaning same-origin relative `/api/...` fetches). See [Static deployment (GitHub Pages)](#static-deployment-github-pages).

- Brand: Northstar Supply. Hero, collection, "How it runs" pipeline, footer, toast, receipt dialog.
- Product grid from `GET /api/products` with price, stock badge (`In stock`, `Only N left` for `available <= 15`, `Out of stock`), add-to-cart disabled only when out of stock.
- Cart: desktop sticky panel, mobile/tablet slide-over drawer (focus moved in/out, inert when closed, Escape/overlay/close button, body scroll lock); quantity steppers, remove, live total, optional email, loading state, readable mapped errors (409, 402, 400, 502, 500, network).
- Cart persists in `localStorage` under `northstar.cart.v1` and reconciles with live stock on load/refresh; items removed or clamped to availability show a note. If the browser blocks storage the cart still works in memory.
- Checkout sends `idempotencyKey` via `crypto.randomUUID()` (with a `getRandomValues`/Math.random fallback for non-secure contexts) and `customerEmail` only when non-blank. A key is reused only after a network-level failure; any HTTP response rotates it so a retry after a failed attempt starts cleanly. A `200` replay of a non-`paid` order is treated as an incomplete attempt, not a success.
- On `201` paid: cart clears, receipt dialog opens with order id/status/total/items/payment reference/email/date + copy button, stock refreshes silently, focus/scroll restored on close. The receipt is read-only and no email is sent.
- Accessible labels, `role=alert` errors, `role=status` toast/collection status, skip link, focus-visible styles, reduced-motion support, responsive layout down to 320px.
- Out-of-stock and over-stock quantities are intentionally allowed in the cart (up to 99) so the real 409 reservation failure can be exercised from the UI; the server remains the source of truth.

## Static deployment (GitHub Pages)

The same `public/` files work in two modes:

1. **Same-origin behind the gateway (default).** The gateway serves `public/` at `/`; `index.html` loads `styles.css`, `config.js`, and `app.js` via relative URLs, and the checked-in `config.js` sets `window.__NORTHSTAR_CONFIG__ = { apiBaseUrl: '' }`, so the storefront calls relative `/api/products` and `/api/checkout` on the gateway origin. No CORS is involved and no build step is needed.
2. **Static GitHub Pages site.** The site is published under the repo subpath, e.g. `https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/`. Because every asset reference is relative, `styles.css`, `config.js`, and `app.js` load from that subpath with no path rewriting. The Pages build must overwrite `public/config.js` so the storefront calls the public HTTPS gateway/API origin for `/api/...`.

### How the Pages build generates `config.js`

`public/config.js` is pure runtime data and must load before `app.js`. The checked-in file stays same-origin (`{ apiBaseUrl: '' }`) so gateway deployments work untouched; the Pages build writes a deployment-specific copy of `config.js` into the Pages artifact only.

In this repo that build is owned by the lead: `scripts/build-pages.mjs` (invoked by `.github/workflows/frontend-pages.yml`) copies `apps/ecommerce-gateway/public/` to `_site/`, fails if `index.html` contains any root-relative `href="/..."` or `src="/..."`, and overwrites `_site/config.js` from the `API_BASE_URL` repository variable (the AWS Terraform output `api_base_url`, e.g. `https://api.49-148-35-181.sslip.io`). The generated file is plain JavaScript:

```js
// _site/config.js generated by scripts/build-pages.mjs
window.__NORTHSTAR_CONFIG__ = {"apiBaseUrl":"https://api.49-148-35-181.sslip.io"};
```

Reproduce locally from the repo root:

```bash
API_BASE_URL=https://api.49-148-35-181.sslip.io node scripts/build-pages.mjs --out _site
cat _site/config.js
```

- Set repository variable `API_BASE_URL` to the public HTTPS gateway origin (AWS `api_base_url` from `infra/aws/generated/aws-outputs.env`, which is `https://<api_hostname>`; use `https://` for a Pages site, since mixed content is blocked). `build-pages.mjs` trims trailing slashes; `app.js` also trims surrounding whitespace and trailing `/`, so `https://host/` and `https://host/base/` both work.
- If `API_BASE_URL` is empty, `build-pages.mjs` warns and writes `{"apiBaseUrl":""}`; the Pages site would then call `/api/...` on the Pages host, which has no API. Set the variable before relying on the deployed Pages site.
- The checked-in `public/config.js` stays `{ apiBaseUrl: '' }`; the Pages workflow overwrites only the `_site/config.js` artifact copy, so same-origin gateway hosting never needs a build step.
- `app.js` accepts any valid JS assignment for `window.__NORTHSTAR_CONFIG__` (the workflow uses `JSON.stringify`, i.e. double quotes); only `apiBaseUrl` is read, and a missing or empty value falls back to same-origin.
- `app.js` builds API calls with `apiUrl(path)`: `apiBaseUrl` + `/api/products` and `apiBaseUrl` + `/api/checkout` (empty base keeps relative `/api/...`). No other origins are hard-coded in the storefront.
- The site is a single page with no client-side routing, so no `404.html` or SPA fallback is required; fragment links (`#collection`, `#how`, `#top`) stay on the same Pages URL.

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
- `storefront-pages.test.ts`: config.js default, relative asset references and script order in index.html, CSS with no root-relative URLs, and app.js API-base resolution in a DOM-less VM (empty/same-origin, generated Pages config, trailing-slash trimming, URL joining, and both fetch call sites using `apiUrl`).

## Known limitations

- Confirm failure after a successful payment leaves a captured payment with a failed order; no refund/release is attempted in v1.
- A `CreatePayment` transport error after the provider charged releases stock and marks the order failed; there is no payment reconciliation/refund job.
- Single currency; no auth/admin/customer accounts; no receipt email (the receipt dialog states this).
- The storefront does not cap cart quantities at current stock (only 99/item); over-ordering surfaces the server's 409 and then clamps the cart to refreshed availability.
- `GET /api/orders/:id` is unauthenticated (order UUID is the capability); acceptable for the showcase, not for production.
- GitHub Pages hosting requires a publicly reachable HTTPS API origin and the Pages origin in `CORS_ORIGINS`; a local-only gateway cannot be called from Pages. The checked-in `config.js` intentionally defaults to same-origin, so Pages only works after the workflow overwrites it.
