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

## AWS live QA (prepared, not yet run live)

These scripts target the AWS deployment and read the generated outputs/credentials written by `aws-up.sh`. They never call the AWS CLI, never need SSH and never print the ops password. Run them from Git Bash or PowerShell at the repo root. No AWS calls were made while preparing them; they were validated against a local mock API and Pages server.

- `powershell -NoProfile -ExecutionPolicy Bypass -File infra/qa/aws-live-run.ps1`: one-command live sequence (smoke gate -> browser acceptance -> watcher + k6 node-scale -> scale-in wait). Aborts before load on a failed check, writes `smoke.log`, `browser.log`, `watch.log`, `watch.json`, `k6.log` under `infra/aws/generated/live-test-<timestamp>/`, and leaves teardown to you. Flags: `-SkipSmoke`, `-SkipBrowser`, `-SkipLoad`, `-PeakVus`, `-ThinkTimeMs`, `-HoldSeconds`, `-WatchSeconds`, `-PagesWaitSeconds`, `-OutDir`.
- `node infra/qa/aws-smoke.mjs [--wait 480] [--skip-pages]`: read-only acceptance gate (about 40+ checks, including the Pages artifact and /ops redirect). Verifies public routes, HAProxy 401/200 behavior on `/ops*` and `/api/ops*`, the React SPA assets on the gateway, `/api/ops/overview` (pools, t3.micro/t3.small types, metrics-server usage, up to 2 app pods per VPS with each pod in its service pool, NGF ingress pod, HPAs at max 4 / 60% CPU, deployments), `/api/ops/metrics` (7 fixed series, Prometheus availability, first real samples), live pod logs for all three services, CORS for the Pages origin, the Pages React bundle/config and the Pages `/ops/` redirect. Reads `infra/aws/generated/aws-outputs.env` and `ops-basic-auth.txt` by default; use `--api-url`, `--pages-url`, `--auth-file` or `OPS_AUTH_USER`/`OPS_AUTH_PASSWORD` overrides. Exits 0 only if every hard check passes.
- `node infra/qa/aws-watch.mjs [--duration 720] [--interval 2] [--stop-on-baseline] [--out <path>]`: live topology/autoscaling timeline recorder. `--stop-on-baseline` ends it once a seen scale-out returns to baseline (3 baseline polls); `--stop-file <path>` stops gracefully when a file appears (both still write evidence, used by the orchestrator). Polls `/api/ops/overview`, prints only changes (VPS node add/remove, app pod counts/placement, HPA replicas, Kubernetes scaling events, Prometheus state) and writes JSON evidence to `infra/aws/generated/qa-watch-<timestamp>.json`. Start it before k6 and leave it running through scale-in; Ctrl+C still writes the evidence file.
- `node infra/qa/aws-browser-check.mjs`: Playwright browser acceptance for the live Pages storefront (products, add to cart, one real checkout with a paid mock receipt, Ops link) and the gateway `/ops/` dashboard behind HAProxy basic auth (Live status, topology, VPS cards, HPAs, charts, logs, auth boundary). See `--help` for flags.

The full pre-planned live sequence, timings, pass criteria and open decisions are in [docs/aws-test-plan.md](../../docs/aws-test-plan.md). Use the k6 hold knob for the node-scale run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -BaseUrl $API -Mode products -PeakVus 160 -ThinkTimeMs 50 -HoldSeconds 360 -CheckoutRate 0
```

The local QA scripts above remain for the Docker Desktop stack; the AWS scripts do not replace `api-e2e.mjs`/`load-verify.mjs`.
