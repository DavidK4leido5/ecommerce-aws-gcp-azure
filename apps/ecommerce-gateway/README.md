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

The gateway starts even when Postgres or the gRPC services are temporarily
unreachable (`/healthz` stays green); DB and upstream failures are reported on
the affected requests as JSON errors. gRPC channels connect lazily and every
RPC has a 5s deadline.

After `app.listen`, `src/http-server.ts` sets the Node HTTP server `keepAliveTimeout = 65000` ms and `headersTimeout = 66000` ms (longer than NGF's upstream keepalive timeout) while leaving `requestTimeout` at the Node default. This keeps NGF's upstream keepalive pool from seeing idle-socket resets under load; `test/http-server.test.ts` covers the values.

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

`index.html`, `styles.css`, `app.js`: self-contained (no CDNs, external fonts, or images; inline SVG sprite and CSS art), vanilla JS, relative `/api/...` fetches.

- Brand: Northstar Supply. Hero, collection, "How it runs" pipeline, footer, toast, receipt dialog.
- Product grid from `GET /api/products` with price, stock badge (`In stock`, `Only N left` for `available <= 15`, `Out of stock`), add-to-cart disabled only when out of stock.
- Cart: desktop sticky panel, mobile/tablet slide-over drawer (focus moved in/out, inert when closed, Escape/overlay/close button, body scroll lock); quantity steppers, remove, live total, optional email, loading state, readable mapped errors (409, 402, 400, 502, 500, network).
- Cart persists in `localStorage` under `northstar.cart.v1` and reconciles with live stock on load/refresh; items removed or clamped to availability show a note. If the browser blocks storage the cart still works in memory.
- Checkout sends `idempotencyKey` via `crypto.randomUUID()` (with a `getRandomValues`/Math.random fallback for non-secure contexts) and `customerEmail` only when non-blank. A key is reused only after a network-level failure; any HTTP response rotates it so a retry after a failed attempt starts cleanly. A `200` replay of a non-`paid` order is treated as an incomplete attempt, not a success.
- On `201` paid: cart clears, receipt dialog opens with order id/status/total/items/payment reference/email/date + copy button, stock refreshes silently, focus/scroll restored on close. The receipt is read-only and no email is sent.
- Accessible labels, `role=alert` errors, `role=status` toast/collection status, skip link, focus-visible styles, reduced-motion support, responsive layout down to 320px.
- Out-of-stock and over-stock quantities are intentionally allowed in the cart (up to 99) so the real 409 reservation failure can be exercised from the UI; the server remains the source of truth.

## Tests (`test/`, Vitest, no DB/network)

- `checkout.service.test.ts`: success saga + order + metrics, server-side pricing, aggregation, insufficient stock (no payment), FAILED_PRECONDITION mapping, decline + release, pending payment, payment transport error + release, release failure best-effort, declined-message fallback, confirm failure (no release), non-confirmed status, idempotent replay (paid + failed), idempotency race, product not found, validation, inventory transport/invalid-argument/not-found/no-reservation errors, DB failures, markFailed failure, markPaid failure, payment-reference fallback, metric counts.
- `checkout.schema.test.ts`: validation, trimming/normalization, aggregation, limits, defaults, non-object bodies.
- `order.mapper.test.ts`: camelCase shape, nulls, key set, no mutation.
- `grpc-errors.test.ts`: raw ServiceError, RpcException, nested cause, status names, transport/timeout, classifiers, formatting.
- `grpc-clients.test.ts`: snake_case payloads, response mapping, error preservation, shutdown, timeout.
- `catalog.service.test.ts`: stock merge, missing stock zero, empty catalog, inventory failure -> 502, DB error passthrough, lookup dedupe.
- `metrics.test.ts`: metric names/labels/buckets, default metrics, registry isolation, route resolution, middleware timing.
- `api-exception.filter.test.ts`: JSON error normalization, malformed checkout JSON + metric, status mapping, headers-sent guard.
- `config.test.ts`: defaults, overrides, fail-fast `DATABASE_URL`, invalid `PORT`.

## Known limitations

- Confirm failure after a successful payment leaves a captured payment with a failed order; no refund/release is attempted in v1.
- A `CreatePayment` transport error after the provider charged releases stock and marks the order failed; there is no payment reconciliation/refund job.
- Single currency; no auth/admin/customer accounts; no receipt email (the receipt dialog states this).
- The storefront does not cap cart quantities at current stock (only 99/item); over-ordering surfaces the server's 409 and then clamps the cart to refreshed availability.
- `GET /api/orders/:id` is unauthenticated (order UUID is the capability); acceptable for the showcase, not for production.