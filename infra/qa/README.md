# infra/qa

Independent QA scripts for the ecommerce showcase. They only read cluster state and logs, drive live HTTP/k6 traffic, and (in `api-e2e.mjs` only) temporarily toggle `payments` `MOCK_PAYMENT_OUTCOME` to `fail` and restore it to `success`. They never delete namespaces or run `down.ps1`/`up.ps1`.

Prerequisites (PowerShell 5.1, repo root, kube context `docker-desktop`):

```powershell
kubectl -n ecommerce port-forward svc/ecommerce-gateway-nginx 8080:80
kubectl -n monitoring port-forward svc/monitoring-kube-prometheus-prometheus 9090:9090   # optional, for target checks
```

## Scripts

- `node infra/qa/api-e2e.mjs [--skip-decline]`: 56-check API + DB consistency suite. Verifies catalog/stock merge, server-side pricing, happy checkout, idempotent replay (same and different body), validation/product/order errors, insufficient stock (409, no payment, no net stock change), payment decline (402 via env toggle, stock released, payment failed, order failed, replay of failed order), restore to `success`, post-restore checkout, gateway checkout metrics, and final API/DB stock equality. Exits 0 only if every check passes; evidence JSON is written to `%TEMP%\qa-api-e2e-<run>.json`.
- `node infra/qa/load-verify.mjs [--runs 3] [--checkout-rate 0]`: runs the same k6 load as `infra/load/run.ps1 -CheckoutRate 0`, samples HPA/deployment/pod state every 3 s, records HPA/ReplicaSet events and milestones (scale-up ready, scale-down), checks Prometheus `up{namespace="ecommerce"}` (3/3 at rest), parses k6 summary and NGF access/error logs since run start. PASS requires k6 exit 0 with 0 failed requests/checks, parsed NGF logs with 0 `no live upstreams`, 0 non-2xx and 0 `[error]` lines, and 3/3 Prometheus targets; `Connection reset by peer` counts are reported separately (a single reset absorbed by NGF retry is acceptable if no client failures). An NGF parse failure is reported as `ERROR`, not silently PASS/FAIL. Evidence JSON: `%TEMP%\qa-load-verify-<tag>.json`.

Full results and before/after load evidence are in `docs/qa-report.md`.
