// k6 load test for the ecommerce showcase.
//
// Primary scenario: GET /api/products at a ramping VU profile, hard enough to push the gateway
// and inventory HPAs past their 60% CPU target on Docker Desktop (gateway 1->2, inventory 1->3).
// Optional checkout scenario: a low constant-arrival-rate POST /api/checkout so the dashboard
// shows real checkout outcomes without depleting stock during HPA runs.
//
// Environment knobs (set by infra/load/run.ps1 or `k6 run -e NAME=value`):
//   BASE_URL              default http://localhost:8080 (NGX Gateway Fabric port-forward)
//   MODE                  load (default) | products | checkout | smoke
//   PEAK_VUS              peak virtual users for the products scenario (default 80)
//   THINK_TIME_MS         pause between products requests per VU in ms (default 100)
//   CHECKOUT_RATE         checkout requests/sec for MODE=load (default 0.1; 0 disables checkout)
//                         and for MODE=checkout (default 0.5)
//   CHECKOUT_DURATION     duration for MODE=checkout (default 60s)
//   CHECKOUT_PRODUCT_ID   product purchased by the checkout scenario
//   REQUEST_TIMEOUT       per-request timeout (default 10s)
//   HOLD_SECONDS          seconds to hold PEAK_VUS in the products scenario (default 75;
//                         use 360 for the AWS node-scale run so a new VPS has time to join)
//
// Run with: powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const MODE = (__ENV.MODE || 'load').toLowerCase();
const REQUEST_TIMEOUT = __ENV.REQUEST_TIMEOUT || '10s';
const THINK_TIME_MS = envNumber('THINK_TIME_MS', 100, 0);
const PEAK_VUS = envNumber('PEAK_VUS', 80, 1);
const HOLD_SECONDS = envNumber('HOLD_SECONDS', 75, 0);
const CHECKOUT_DURATION = __ENV.CHECKOUT_DURATION || '60s';
// Braided USB-C Cable (initialStock 60 in packages/contracts/src/catalog.ts): highest stock, so the
// low default checkout rate can run many times before exhausting it. Override with CHECKOUT_PRODUCT_ID.
const CHECKOUT_PRODUCT_ID =
  __ENV.CHECKOUT_PRODUCT_ID || '11111111-1111-4111-8111-111111111110';
const VALID_MODES = ['load', 'products', 'checkout', 'smoke'];

if (!VALID_MODES.includes(MODE)) {
  throw new Error(`Invalid MODE '${MODE}'. Expected one of: ${VALID_MODES.join(', ')}.`);
}

function envNumber(name, fallback, min) {
  const raw = __ENV[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    throw new Error(`Invalid ${name}='${raw}': expected a number >= ${min}.`);
  }
  return value;
}

function checkoutRateForMode() {
  const fallback = MODE === 'checkout' ? 0.2 : 0.1;
  const raw = __ENV.CHECKOUT_RATE;
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid CHECKOUT_RATE='${raw}': expected a number >= 0.`);
  }
  return value;
}

const CHECKOUT_RATE = checkoutRateForMode();
const CHECKOUT_ACTIVE =
  CHECKOUT_RATE > 0 && (MODE === 'load' || MODE === 'checkout');
// k6's constant-arrival-rate executor takes an integer rate, so express the per-second rate per minute.
const CHECKOUT_RATE_PER_MINUTE = Math.max(1, Math.round(CHECKOUT_RATE * 60));

function productsStages() {
  const stages = [
    { duration: '15s', target: Math.max(1, Math.round(PEAK_VUS * 0.15)) },
    { duration: '25s', target: Math.max(2, Math.round(PEAK_VUS * 0.5)) },
    { duration: '20s', target: PEAK_VUS },
  ];
  if (HOLD_SECONDS > 0) stages.push({ duration: `${HOLD_SECONDS}s`, target: PEAK_VUS });
  stages.push({ duration: '20s', target: 0 });
  return stages;
}

function buildScenarios() {
  if (MODE === 'smoke') {
    return {
      smoke: {
        executor: 'shared-iterations',
        vus: 1,
        iterations: 1,
        maxDuration: '60s',
        exec: 'smoke',
      },
    };
  }

  const scenarios = {};
  if (MODE === 'load' || MODE === 'products') {
    scenarios.products = {
      executor: 'ramping-vus',
      exec: 'products',
      startVUs: 0,
      stages: productsStages(),
      gracefulRampDown: '15s',
      tags: { scenario: 'products' },
    };
  }
  if (CHECKOUT_ACTIVE) {
    scenarios.checkout = {
      executor: 'constant-arrival-rate',
      exec: 'checkout',
      startTime: MODE === 'checkout' ? '0s' : '25s',
      // In load mode checkout traffic covers the ramp and the hold, ending 5s before ramp-down.
      duration: MODE === 'checkout' ? CHECKOUT_DURATION : `${HOLD_SECONDS + 30}s`,
      rate: CHECKOUT_RATE_PER_MINUTE,
      timeUnit: '1m',
      preAllocatedVUs: 2,
      maxVUs: 10,
      gracefulStop: '15s',
      tags: { scenario: 'checkout' },
    };
  }
  return scenarios;
}

const isSmoke = MODE === 'smoke';

export const options = {
  scenarios: buildScenarios(),
  thresholds: isSmoke
    ? {
        http_req_failed: ['rate<0.01'],
        checks: ['rate>0.99'],
      }
    : {
        // Tolerate a few transient errors while the HPAs scale out, but fail on real breakage.
        http_req_failed: ['rate<0.10'],
        checks: ['rate>0.90'],
      },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

function requestParams(name) {
  return {
    timeout: REQUEST_TIMEOUT,
    tags: { name },
    headers: { Accept: 'application/json' },
  };
}

function getProducts() {
  return http.get(`${BASE_URL}/api/products`, requestParams('GET /api/products'));
}

function postCheckout(idempotencyKey) {
  const payload = JSON.stringify({
    items: [{ productId: CHECKOUT_PRODUCT_ID, quantity: 1 }],
    customerEmail: 'k6-loadtest@example.com',
    idempotencyKey,
  });
  return http.post(`${BASE_URL}/api/checkout`, payload, {
    timeout: REQUEST_TIMEOUT,
    tags: { name: 'POST /api/checkout' },
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  });
}

function uniqueIdempotencyKey(prefix) {
  const suffix = Math.random().toString(36).slice(2, 8);
  // Well under the gateway's 100-character idempotencyKey limit.
  return `${prefix}-${__VU}-${__ITER}-${Date.now().toString(36)}-${suffix}`;
}

function checkProductsResponse(response) {
  check(response, {
    'GET /api/products status is 200': (r) => r.status === 200,
    'GET /api/products returns a products list': (r) =>
      typeof r.body === 'string' && r.body.includes('"products"'),
  });
}

function checkCheckoutResponse(response) {
  check(response, {
    'POST /api/checkout creates an order (200/201)': (r) => r.status === 200 || r.status === 201,
  });
}

export function setup() {
  console.log(
    `k6 config: baseUrl=${BASE_URL} mode=${MODE} peakVus=${PEAK_VUS} thinkTimeMs=${THINK_TIME_MS} holdSeconds=${HOLD_SECONDS} ` +
      `checkoutRate=${CHECKOUT_ACTIVE ? CHECKOUT_RATE + '/s (' + CHECKOUT_RATE_PER_MINUTE + '/min)' : 'off'} ` +
      `checkoutProduct=${CHECKOUT_PRODUCT_ID}`,
  );
  const health = http.get(`${BASE_URL}/healthz`, {
    timeout: '10s',
    tags: { name: 'GET /healthz' },
  });
  if (health.status !== 200) {
    throw new Error(
      `Gateway health check failed at ${BASE_URL}/healthz (status ${health.status}). ` +
        'Deploy the stack and start the port-forward first: ' +
        'kubectl -n ecommerce port-forward svc/ecommerce-gateway-nginx 8080:80',
    );
  }
  return { baseUrl: BASE_URL, mode: MODE };
}

// Primary load: one GET /api/products per iteration plus a short think time.
export function products() {
  checkProductsResponse(getProducts());
  sleep(THINK_TIME_MS / 1000);
}

// Low-rate checkout traffic: one fixed in-stock product, unique idempotency key per iteration.
export function checkout() {
  checkCheckoutResponse(postCheckout(uniqueIdempotencyKey('k6-checkout')));
}

// Smoke: health check, one product list request and one checkout with a unique idempotency key.
export function smoke() {
  const health = http.get(`${BASE_URL}/healthz`, {
    timeout: '10s',
    tags: { name: 'GET /healthz' },
  });
  check(health, { 'GET /healthz status is 200': (r) => r.status === 200 });
  checkProductsResponse(getProducts());
  checkCheckoutResponse(postCheckout(uniqueIdempotencyKey('k6-smoke')));
}
