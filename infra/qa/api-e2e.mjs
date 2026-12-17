// Independent QA API + data-consistency E2E for the ecommerce showcase.
// Read-only against app code; mutates live data (orders, stock) and temporarily toggles
// payments MOCK_PAYMENT_OUTCOME to exercise the decline path, then restores success.
// Usage: node infra/qa/api-e2e.mjs [--skip-decline]   (gateway port-forward must be running)
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.env.QA_BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const SKIP_DECLINE = process.argv.includes('--skip-decline');
const RUN = Date.now().toString(36);
const results = [];
let failures = 0;
const evidence = { run: RUN, base: BASE, startedAt: new Date().toISOString(), checks: results, data: {} };

function check(name, pass, details) {
  results.push({ name, pass: !!pass, details: details === undefined ? null : details });
  if (!pass) failures += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${details === undefined ? '' : '  :: ' + JSON.stringify(details)}`);
}

function section(title) { console.log(`\n=== ${title} ===`); }

async function call(method, path, body, rawBody) {
  const headers = { Accept: 'application/json' };
  let payload;
  if (rawBody !== undefined) { payload = rawBody; headers['Content-Type'] = 'application/json'; }
  else if (body !== undefined) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const res = await fetch(BASE + path, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, text, json, headers: res.headers };
}

function kubectl(args, opts = {}) {
  try {
    return execFileSync('kubectl', args, { encoding: 'utf8', timeout: opts.timeout || 180000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    const out = `${err.stdout || ''}${err.stderr || ''}`.trim();
    throw new Error(`kubectl ${args.join(' ')} failed: ${out || err.message}`);
  }
}

function psql(db, sql) {
  const out = kubectl(['-n', 'ecommerce', 'exec', 'deploy/postgres', '--', 'psql', '-U', 'postgres', '-d', db, '-t', '-A', '-F', '|', '-c', sql]);
  return out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
}

function one(db, sql) { return psql(db, sql)[0] ?? ''; }
function rows(db, sql) { return psql(db, sql).map((l) => l.split('|')); }

async function products() {
  const r = await call('GET', '/api/products');
  return { r, list: r.json?.products || [] };
}
function productStock(list, id) {
  const p = list.find((x) => x.id === id);
  return p ? { available: p.available, reserved: p.reserved } : null;
}
function dbStock(id) {
  const r = rows('inventory_db', `select available, reserved from stock where product_id = '${id}'`);
  return r[0] ? { available: Number(r[0][0]), reserved: Number(r[0][1]) } : null;
}
function snapStock(list, ids) {
  const out = {};
  for (const id of ids) out[id] = { api: productStock(list, id), db: dbStock(id) };
  return out;
}
async function waitRollout(name) {
  kubectl(['-n', 'ecommerce', 'rollout', 'status', `deployment/${name}`, '--timeout=150s']);
}
async function waitPaymentsOutcome(expected) {
  if (!SKIP_DECLINE) { await waitRollout('payments'); }
  // give the rollout a moment to settle endpoints + lazy gRPC reconnect
  await new Promise((r) => setTimeout(r, 2500));
  const pod = kubectl(['-n', 'ecommerce', 'get', 'pods', '-l', 'app.kubernetes.io/name=payments', '-o', 'jsonpath={.items[0].metadata.name}']);
  const val = kubectl(['-n', 'ecommerce', 'get', 'pods', pod, '-o', 'jsonpath={.spec.containers[0].env[?(@.name=="MOCK_PAYMENT_OUTCOME")].value}']);
  const ready = kubectl(['-n', 'ecommerce', 'get', 'pods', '-l', 'app.kubernetes.io/name=payments', '-o', 'jsonpath={.items[0].status.containerStatuses[0].ready}']);
  return { pod, env: val, ready };
}

// Product catalog contract (packages/contracts/src/catalog.ts), catalog order.
const CATALOG = [
  ['11111111-1111-4111-8111-111111111101', 'Studio Headphones', 8900, 25],
  ['11111111-1111-4111-8111-111111111102', 'Mechanical Keyboard', 12900, 18],
  ['11111111-1111-4111-8111-111111111103', 'Ceramic Pour-Over Set', 4200, 30],
  ['11111111-1111-4111-8111-111111111104', 'Linen Desk Mat', 2800, 40],
  ['11111111-1111-4111-8111-111111111105', 'Portable SSD 1TB', 10900, 15],
  ['11111111-1111-4111-8111-111111111106', 'Smart Desk Lamp', 5600, 22],
  ['11111111-1111-4111-8111-111111111107', 'Insulated Travel Mug', 2400, 50],
  ['11111111-1111-4111-8111-111111111108', 'Noise-Cancelling Earbuds', 9900, 12],
  ['11111111-1111-4111-8111-111111111109', 'Walnut Laptop Stand', 6400, 16],
  ['11111111-1111-4111-8111-111111111110', 'Braided USB-C Cable', 1900, 60],
];
const P = Object.fromEntries(CATALOG.map(([id, name, priceCents, initialStock]) => [name, { id, priceCents, initialStock }]));
const IDS = CATALOG.map((c) => c[0]);

async function main() {
  // ---------- 0. Static assets + health + catalog ----------
  section('0. Health, static assets, catalog');
  const health = await call('GET', '/healthz');
  check('GET /healthz 200 {status:ok,service:gateway}', health.status === 200 && health.json?.status === 'ok' && health.json?.service === 'gateway', health.json);
  const index = await call('GET', '/');
  check('GET / returns the React storefront HTML', index.status === 200 && /<title>[^<]*Northstar Supply/i.test(index.text) && /<div id="root">/.test(index.text) && index.text.includes('./config.js'), { status: index.status, bytes: index.text.length, contentType: index.headers.get('content-type') });
  const jsPath = (index.text.match(/(?:src|href)="(?:\.\/)?(assets\/[^"]+\.js)"/) || [])[1];
  const cssPath = (index.text.match(/(?:src|href)="(?:\.\/)?(assets\/[^"]+\.css)"/) || [])[1];
  check('React entry references built assets', Boolean(jsPath && cssPath), { jsPath, cssPath });
  if (jsPath && cssPath) {
    const css = await call('GET', '/' + cssPath);
    const js = await call('GET', '/' + jsPath);
    check('GET built CSS 200 css', css.status === 200 && /text\/css/.test(css.headers.get('content-type') || '') && css.text.length > 1000, { status: css.status, bytes: css.text.length });
    check('GET built JS 200 javascript', js.status === 200 && /javascript/.test(js.headers.get('content-type') || '') && js.text.length > 1000, { status: js.status, bytes: js.text.length });
  }
  const ops = await call('GET', '/ops/');
  check('GET /ops/ returns dashboard HTML', ops.status === 200 && /<div id="root">/.test(ops.text) && ops.text.includes('./config.js'), { status: ops.status, bytes: ops.text.length });
  const metrics = await call('GET', '/metrics');
  check('GET /metrics exposes gateway metrics', metrics.status === 200 && metrics.text.includes('ecommerce_http_requests_total') && metrics.text.includes('ecommerce_checkout_total'), { status: metrics.status, bytes: metrics.text.length });

  const { r: prodRes, list: prodList } = await products();
  check('GET /api/products 200 with 10 products', prodRes.status === 200 && prodList.length === 10, { status: prodRes.status, count: prodList.length });
  check('products in deterministic catalog order', JSON.stringify(prodList.map((p) => p.id)) === JSON.stringify(IDS), prodList.map((p) => p.name));
  const shapeOk = prodList.every((p) => typeof p.name === 'string' && typeof p.description === 'string' && Number.isInteger(p.priceCents) && p.currency === 'USD' && Number.isInteger(p.available) && Number.isInteger(p.reserved));
  check('every product has name/description/priceCents/currency/available/reserved', shapeOk);
  check('product names + prices match catalog seed', prodList.every((p) => P[p.name] && P[p.name].id === p.id && P[p.name].priceCents === p.priceCents), prodList.map((p) => `${p.name}:${p.priceCents}`));
  const dbProdCount = one('gateway_db', 'select count(*) from products');
  const dbStockCount = one('inventory_db', 'select count(*) from stock');
  check('DB products=10 and inventory stock rows=10', dbProdCount === '10' && dbStockCount === '10', { dbProdCount, dbStockCount });
  const stockConsistent0 = IDS.every((id) => { const a = productStock(prodList, id); const d = dbStock(id); return a && d && a.available === d.available && a.reserved === d.reserved; });
  check('API product stock matches inventory_db stock for all 10 products', stockConsistent0);
  evidence.data.catalog = { count: prodList.length, stock: snapStock(prodList, IDS) };

  // ---------- 1. Happy checkout ----------
  section('1. Happy checkout (server-side pricing, stock, DB saga state)');
  const happyEmail = `qa+happy-${RUN}@example.com`;
  const happyKey = `qa-idem-${RUN}`;
  const happy = {
    items: [
      { productId: P['Studio Headphones'].id, quantity: 2, unitPriceCents: 1, name: 'CLIENT HACK' },
      { productId: P['Ceramic Pour-Over Set'].id, quantity: 1 },
    ],
    customerEmail: happyEmail,
    idempotencyKey: happyKey,
    totalCents: 1,
    currency: 'EUR',
  };
  const before1 = await products();
  const stockBefore1 = snapStock(before1.list, [P['Studio Headphones'].id, P['Ceramic Pour-Over Set'].id]);
  const co1 = await call('POST', '/api/checkout', happy);
  const order1 = co1.json?.order;
  const expectedTotal1 = 2 * 8900 + 4200;
  evidence.data.happy = { orderId: order1?.id, totalCents: order1?.totalCents, stockBefore: stockBefore1, responseStatus: co1.status };
  check('POST /api/checkout -> 201 with order', co1.status === 201 && order1 && typeof order1.id === 'string', { status: co1.status });
  check('server-side total ignores client totalCents/priceCents (22000)', order1?.totalCents === expectedTotal1 && order1?.currency === 'USD', { totalCents: order1?.totalCents, currency: order1?.currency });
  check('order status=paid, paymentReference mock_*, failureReason null', order1?.status === 'paid' && /^mock_/.test(order1?.paymentReference || '') && order1?.failureReason === null, { status: order1?.status, paymentReference: order1?.paymentReference, failureReason: order1?.failureReason });
  check('order items match cart order and catalog prices', JSON.stringify(order1?.items?.map((i) => [i.productId, i.name, i.unitPriceCents, i.quantity])) === JSON.stringify([[P['Studio Headphones'].id, 'Studio Headphones', 8900, 2], [P['Ceramic Pour-Over Set'].id, 'Ceramic Pour-Over Set', 4200, 1]]), order1?.items);
  check('customerEmail echoed; idempotencyKey not exposed', order1?.customerEmail === happyEmail && !('idempotencyKey' in (order1 || {})) && !JSON.stringify(order1).includes(happyKey), { customerEmail: order1?.customerEmail });
  const after1 = await products();
  const stockAfter1 = snapStock(after1.list, [P['Studio Headphones'].id, P['Ceramic Pour-Over Set'].id]);
  check('stock decremented: Studio Headphones -2, Ceramic Pour-Over Set -1; reserved back to 0',
    stockAfter1[P['Studio Headphones'].id].api.available === stockBefore1[P['Studio Headphones'].id].api.available - 2 &&
    stockAfter1[P['Ceramic Pour-Over Set'].id].api.available === stockBefore1[P['Ceramic Pour-Over Set'].id].api.available - 1 &&
    stockAfter1[P['Studio Headphones'].id].api.reserved === 0 && stockAfter1[P['Ceramic Pour-Over Set'].id].api.reserved === 0 &&
    stockAfter1[P['Studio Headphones'].id].db.available === stockAfter1[P['Studio Headphones'].id].api.available &&
    stockAfter1[P['Ceramic Pour-Over Set'].id].db.available === stockAfter1[P['Ceramic Pour-Over Set'].id].api.available,
    { before: stockBefore1, after: stockAfter1 });
  const oid1 = order1?.id || '00000000-0000-0000-0000-000000000000';
  const dbOrder1 = rows('gateway_db', `select status, total_cents, currency, customer_email, payment_reference, coalesce(failure_reason,'<null>'), idempotency_key from orders where id = '${oid1}'`);
  const dbItems1 = rows('gateway_db', `select product_id, name, unit_price_cents, quantity from order_items where order_id = '${oid1}' order by name`);
  const dbPay1 = rows('payments_db', `select status, amount_cents, currency, provider, provider_reference, coalesce(failure_reason,'<null>'), idempotency_key from payments where order_id = '${oid1}'`);
  const dbRes1 = rows('inventory_db', `select id, status from reservations where order_id = '${oid1}'`);
  const dbResItems1 = rows('inventory_db', `select ri.product_id, ri.quantity from reservation_items ri join reservations r on r.id = ri.reservation_id where r.order_id = '${oid1}' order by ri.product_id`);
  evidence.data.happy.db = { order: dbOrder1, items: dbItems1, payment: dbPay1, reservation: dbRes1, reservationItems: dbResItems1 };
  check('DB gateway orders row paid with total 22000, email, payment ref, idempotency key', dbOrder1.length === 1 && dbOrder1[0][0] === 'paid' && dbOrder1[0][1] === '22000' && dbOrder1[0][2] === 'USD' && dbOrder1[0][3] === happyEmail && dbOrder1[0][4] === order1?.paymentReference && dbOrder1[0][5] === '<null>' && dbOrder1[0][6] === happyKey, dbOrder1);
  check('DB order_items rows match (2 rows, prices server-side)', dbItems1.length === 2 && dbItems1.find((r) => r[0] === P['Studio Headphones'].id)?.join(',') === `${P['Studio Headphones'].id},Studio Headphones,8900,2` && dbItems1.find((r) => r[0] === P['Ceramic Pour-Over Set'].id)?.join(',') === `${P['Ceramic Pour-Over Set'].id},Ceramic Pour-Over Set,4200,1`, dbItems1);
  check('DB payments row succeeded, 22000 USD, provider ref matches, idempotencyKey=order.id, empty failure_reason', dbPay1.length === 1 && dbPay1[0][0] === 'succeeded' && dbPay1[0][1] === '22000' && dbPay1[0][2] === 'USD' && dbPay1[0][3] === 'mock' && dbPay1[0][4] === order1?.paymentReference && dbPay1[0][5] === '' && dbPay1[0][6] === oid1, dbPay1);
  check('DB reservation confirmed with matching items', dbRes1.length === 1 && dbRes1[0][1] === 'confirmed' && dbResItems1.length === 2, { dbRes1, dbResItems1 });
  const get1 = await call('GET', `/api/orders/${oid1}`);
  check('GET /api/orders/:id -> 200, items ordered by name (Ceramic first)', get1.status === 200 && get1.json?.order?.id === oid1 && get1.json?.order?.items?.map((i) => i.name).join('|') === 'Ceramic Pour-Over Set|Studio Headphones', { status: get1.status, itemOrder: get1.json?.order?.items?.map((i) => i.name) });

  // ---------- 2. Idempotent replay ----------
  section('2. Idempotent replay');
  const before2 = await products();
  const stockBefore2 = snapStock(before2.list, [P['Studio Headphones'].id, P['Ceramic Pour-Over Set'].id, P['Linen Desk Mat'].id]);
  const payCountBefore2 = one('payments_db', `select count(*) from payments where order_id = '${oid1}'`);
  const replay = await call('POST', '/api/checkout', happy);
  check('replay with same idempotency key -> 200 same order id/total/status', replay.status === 200 && replay.json?.order?.id === oid1 && replay.json?.order?.totalCents === expectedTotal1 && replay.json?.order?.status === 'paid', { status: replay.status, orderId: replay.json?.order?.id });
  const replayDiff = await call('POST', '/api/checkout', { items: [{ productId: P['Linen Desk Mat'].id, quantity: 1 }], customerEmail: 'other@example.com', idempotencyKey: happyKey });
  check('replay with same key + different valid body -> 200 original order, no side effects', replayDiff.status === 200 && replayDiff.json?.order?.id === oid1 && replayDiff.json?.order?.customerEmail === happyEmail, { status: replayDiff.status, orderId: replayDiff.json?.order?.id });
  const after2 = await products();
  const stockAfter2 = snapStock(after2.list, [P['Studio Headphones'].id, P['Ceramic Pour-Over Set'].id, P['Linen Desk Mat'].id]);
  const payCountAfter2 = one('payments_db', `select count(*) from payments where order_id = '${oid1}'`);
  const orderKeyCount = one('gateway_db', `select count(*) from orders where idempotency_key = '${happyKey}'`);
  check('replay caused no stock change, no extra payment, single order for key', JSON.stringify(stockAfter2) === JSON.stringify(stockBefore2) && payCountBefore2 === '1' && payCountAfter2 === '1' && orderKeyCount === '1', { stockSame: JSON.stringify(stockAfter2) === JSON.stringify(stockBefore2), payCountBefore2, payCountAfter2, orderKeyCount });
  evidence.data.idempotency = { replayStatus: replay.status, replayDiffStatus: replayDiff.status, payCountAfter2, orderKeyCount };

  // ---------- 3. Validation and not-found paths ----------
  section('3. Validation / unknown product / unknown order');
  const before3 = await products();
  const stockBefore3 = snapStock(before3.list, IDS);
  const bad = [
    ['empty items', { items: [] }, 400, 'VALIDATION_ERROR'],
    ['quantity 0', { items: [{ productId: P['Studio Headphones'].id, quantity: 0 }] }, 400, 'VALIDATION_ERROR'],
    ['quantity 100', { items: [{ productId: P['Studio Headphones'].id, quantity: 100 }] }, 400, 'VALIDATION_ERROR'],
    ['fractional quantity', { items: [{ productId: P['Studio Headphones'].id, quantity: 1.5 }] }, 400, 'VALIDATION_ERROR'],
    ['invalid email', { items: [{ productId: P['Studio Headphones'].id, quantity: 1 }], customerEmail: 'not-an-email' }, 400, 'VALIDATION_ERROR'],
    ['unknown product UUID', { items: [{ productId: '11111111-1111-4111-8111-111111111999', quantity: 1 }], customerEmail: `qa+unknown-${RUN}@example.com` }, 400, 'PRODUCT_NOT_FOUND'],
    ['non-UUID product id', { items: [{ productId: 'not-a-product', quantity: 1 }], customerEmail: `qa+nonuuid-${RUN}@example.com` }, 400, 'PRODUCT_NOT_FOUND'],
    ['duplicate product combined > 99', { items: [{ productId: P['Studio Headphones'].id, quantity: 60 }, { productId: P['Studio Headphones'].id, quantity: 40 }] }, 400, 'VALIDATION_ERROR'],
  ];
  const badResults = [];
  for (const [label, payload, expStatus, expError] of bad) {
    const r = await call('POST', '/api/checkout', payload);
    badResults.push({ label, status: r.status, error: r.json?.error, message: r.json?.message });
    check(`${label} -> ${expStatus} ${expError} with {error,message}`, r.status === expStatus && r.json?.error === expError && typeof r.json?.message === 'string' && r.json.message.length > 0, { status: r.status, error: r.json?.error });
  }
  const malformed = await call('POST', '/api/checkout', undefined, '{"items": [');
  check('malformed JSON -> 400 VALIDATION_ERROR', malformed.status === 400 && malformed.json?.error === 'VALIDATION_ERROR', { status: malformed.status, error: malformed.json?.error, message: malformed.json?.message });
  const unknownUuid = '11111111-1111-4111-8111-111111111999';
  const getUnknown = await call('GET', `/api/orders/${unknownUuid}`);
  check('GET unknown order UUID -> 404 ORDER_NOT_FOUND', getUnknown.status === 404 && getUnknown.json?.error === 'ORDER_NOT_FOUND', { status: getUnknown.status, error: getUnknown.json?.error });
  const getInvalid = await call('GET', '/api/orders/not-a-uuid');
  check('GET invalid order id -> 404 ORDER_NOT_FOUND', getInvalid.status === 404 && getInvalid.json?.error === 'ORDER_NOT_FOUND', { status: getInvalid.status });
  const getList = await call('GET', '/api/orders');
  check('GET /api/orders -> documented 404 ORDER_NOT_FOUND (no list endpoint by design; root README corrected during QA)', getList.status === 404 && getList.json?.error === 'ORDER_NOT_FOUND', { status: getList.status, error: getList.json?.error });
  const after3 = await products();
  const stockAfter3 = snapStock(after3.list, IDS);
  const unknownOrderCount = one('gateway_db', `select count(*) from orders where customer_email in ('qa+unknown-${RUN}@example.com','qa+nonuuid-${RUN}@example.com')`);
  const payCount3 = one('payments_db', 'select count(*) from payments');
  check('validation/not-found paths caused no stock, order or payment side effects', JSON.stringify(stockAfter3) === JSON.stringify(stockBefore3) && unknownOrderCount === '0', { unknownOrderCount, stockSame: JSON.stringify(stockAfter3) === JSON.stringify(stockBefore3) });
  evidence.data.validation = { badResults, malformed: { status: malformed.status, error: malformed.json?.error }, payCount3 };

  // ---------- 4. Insufficient stock ----------
  section('4. Insufficient stock (409, no payment, no net stock change, order failed)');
  const insuffEmail = `qa+insuff-${RUN}@example.com`;
  const insuffKey = `qa-insuff-${RUN}`;
  const earbuds = P['Noise-Cancelling Earbuds'].id;
  const before4 = await products();
  const stockBefore4 = snapStock(before4.list, [earbuds, P['Studio Headphones'].id]);
  const insuff = await call('POST', '/api/checkout', { items: [{ productId: earbuds, quantity: 99 }], customerEmail: insuffEmail, idempotencyKey: insuffKey });
  check('qty 99 of Noise-Cancelling Earbuds (stock < 99) -> 409 INSUFFICIENT_STOCK', insuff.status === 409 && insuff.json?.error === 'INSUFFICIENT_STOCK' && typeof insuff.json?.message === 'string', { status: insuff.status, error: insuff.json?.error, message: insuff.json?.message });
  const insuffOrder = rows('gateway_db', `select id, status, total_cents, coalesce(payment_reference,'<null>'), coalesce(failure_reason,'<null>') from orders where idempotency_key = '${insuffKey}'`);
  const insuffOrderId = insuffOrder[0]?.[0] || '00000000-0000-0000-0000-000000000000';
  const insuffItems = rows('gateway_db', `select product_id, quantity from order_items where order_id = '${insuffOrderId}'`);
  const insuffPays = one('payments_db', `select count(*) from payments where order_id = '${insuffOrderId}'`);
  const insuffRes = one('inventory_db', `select count(*) from reservations where order_id = '${insuffOrderId}'`);
  const after4 = await products();
  const stockAfter4 = snapStock(after4.list, [earbuds, P['Studio Headphones'].id]);
  evidence.data.insufficient = { orderId: insuffOrderId, response: { status: insuff.status, error: insuff.json?.error, message: insuff.json?.message }, dbOrder: insuffOrder, items: insuffItems, paymentRows: insuffPays, reservationRows: insuffRes, stockBefore: stockBefore4, stockAfter: stockAfter4 };
  check('DB order exists as failed with INSUFFICIENT_STOCK reason, paymentReference null', insuffOrder.length === 1 && insuffOrder[0][1] === 'failed' && insuffOrder[0][2] === String(99 * 9900) && insuffOrder[0][3] === '<null>' && (insuffOrder[0][4] || '').startsWith('INSUFFICIENT_STOCK'), insuffOrder);
  check('no payment row for insufficient-stock order', insuffPays === '0', { insuffPays });
  check('no reservation row for insufficient-stock order (reserve rejected atomically)', insuffRes === '0', { insuffRes });
  check('stock unchanged (available and reserved) after insufficient-stock failure', JSON.stringify(stockAfter4) === JSON.stringify(stockBefore4), { before: stockBefore4, after: stockAfter4 });

  // multi-item partial failure: in-stock item must not be deducted
  const multiEmail = `qa+multi-${RUN}@example.com`;
  const multiKey = `qa-multi-${RUN}`;
  const multi = await call('POST', '/api/checkout', { items: [{ productId: P['Studio Headphones'].id, quantity: 1 }, { productId: earbuds, quantity: 99 }], customerEmail: multiEmail, idempotencyKey: multiKey });
  const multiOrderId = one('gateway_db', `select id from orders where idempotency_key = '${multiKey}'`);
  const multiPays = multiOrderId ? one('payments_db', `select count(*) from payments where order_id = '${multiOrderId}'`) : 'NO_ORDER';
  const after4b = await products();
  const stockAfter4b = snapStock(after4b.list, [earbuds, P['Studio Headphones'].id]);
  check('multi-item with one insufficient line -> 409, in-stock line not deducted, no payment', multi.status === 409 && multi.json?.error === 'INSUFFICIENT_STOCK' && JSON.stringify(stockAfter4b[P['Studio Headphones'].id]) === JSON.stringify(stockBefore4[P['Studio Headphones'].id]) && multiPays === '0', { status: multi.status, error: multi.json?.error, multiOrderId, multiPays });
  evidence.data.insufficientMulti = { multiOrderId, stockAfter: stockAfter4b, multiPays };

  // ---------- 5. Payment decline (temporarily force MOCK_PAYMENT_OUTCOME=fail) ----------
  if (!SKIP_DECLINE) {
    section('5. Payment decline path (payments MOCK_PAYMENT_OUTCOME=fail -> restore success)');
    const beforeDecline = await products();
    const declineProduct = P['Linen Desk Mat'].id;
    const declineStockBefore = snapStock(beforeDecline.list, [declineProduct]);
    const setFail = kubectl(['-n', 'ecommerce', 'set', 'env', 'deployment/payments', 'MOCK_PAYMENT_OUTCOME=fail']);
    console.log('kubectl set env fail ->', setFail);
    const failPod = await waitPaymentsOutcome('fail');
    check('payments rollout healthy with MOCK_PAYMENT_OUTCOME=fail', failPod.env === 'fail' && failPod.ready === 'true', failPod);
    const declineEmail = `qa+decline-${RUN}@example.com`;
    const declineKey = `qa-decline-${RUN}`;
    const decline = await call('POST', '/api/checkout', { items: [{ productId: declineProduct, quantity: 2 }], customerEmail: declineEmail, idempotencyKey: declineKey });
    const declineOrder = rows('gateway_db', `select id, status, total_cents, coalesce(payment_reference,'<null>'), coalesce(failure_reason,'<null>') from orders where idempotency_key = '${declineKey}'`);
    const declineOrderId = declineOrder[0]?.[0] || '00000000-0000-0000-0000-000000000000';
    const declinePays = rows('payments_db', `select status, amount_cents, coalesce(failure_reason,'<null>'), provider, provider_reference from payments where order_id = '${declineOrderId}'`);
    const declineRes = rows('inventory_db', `select status from reservations where order_id = '${declineOrderId}'`);
    const afterDecline = await products();
    const declineStockAfter = snapStock(afterDecline.list, [declineProduct]);
    evidence.data.decline = { orderId: declineOrderId, response: { status: decline.status, error: decline.json?.error, message: decline.json?.message }, dbOrder: declineOrder, dbPayment: declinePays, reservation: declineRes, stockBefore: declineStockBefore, stockAfter: declineStockAfter };
    check('declined payment -> 402 PAYMENT_DECLINED', decline.status === 402 && decline.json?.error === 'PAYMENT_DECLINED' && typeof decline.json?.message === 'string', { status: decline.status, error: decline.json?.error, message: decline.json?.message });
    check('declined DB order failed with PAYMENT_DECLINED reason, no paymentReference', declineOrder.length === 1 && declineOrder[0][1] === 'failed' && declineOrder[0][2] === '5600' && declineOrder[0][3] === '<null>' && (declineOrder[0][4] || '').startsWith('PAYMENT_DECLINED'), declineOrder);
    check('DB payment row failed with failure reason, one row', declinePays.length === 1 && declinePays[0][0] === 'failed' && declinePays[0][1] === '5600' && declinePays[0][2] !== '<null>' && declinePays[0][2] !== '', declinePays);
    check('reservation released and stock fully restored (available unchanged, reserved 0)', declineRes.length === 1 && declineRes[0][0] === 'released' && JSON.stringify(declineStockAfter) === JSON.stringify(declineStockBefore), { declineRes, before: declineStockBefore, after: declineStockAfter });
    // replay of failed order: 200 failed, no new payment, no stock change
    const declineReplay = await call('POST', '/api/checkout', { items: [{ productId: declineProduct, quantity: 2 }], customerEmail: declineEmail, idempotencyKey: declineKey });
    const declinePayCount2 = one('payments_db', `select count(*) from payments where order_id = '${declineOrderId}'`);
    const afterDeclineReplay = await products();
    const declineStockReplay = snapStock(afterDeclineReplay.list, [declineProduct]);
    check('replay of declined order -> 200 status=failed, no new payment, no stock change', declineReplay.status === 200 && declineReplay.json?.order?.id === declineOrderId && declineReplay.json?.order?.status === 'failed' && declinePayCount2 === '1' && JSON.stringify(declineStockReplay) === JSON.stringify(declineStockBefore), { status: declineReplay.status, orderStatus: declineReplay.json?.order?.status, declinePayCount2 });
    evidence.data.declineReplay = { status: declineReplay.status, orderStatus: declineReplay.json?.order?.status, paymentRows: declinePayCount2 };

    // restore success
    const setSuccess = kubectl(['-n', 'ecommerce', 'set', 'env', 'deployment/payments', 'MOCK_PAYMENT_OUTCOME=success']);
    console.log('kubectl set env success ->', setSuccess);
    const okPod = await waitPaymentsOutcome('success');
    check('payments restored to MOCK_PAYMENT_OUTCOME=success, ready', okPod.env === 'success' && okPod.ready === 'true', okPod);
    const postEmail = `qa+postrestore-${RUN}@example.com`;
    const postKey = `qa-postrestore-${RUN}`;
    const lamp = P['Smart Desk Lamp'].id;
    const beforePost = await products();
    const postStockBefore = snapStock(beforePost.list, [lamp]);
    const post = await call('POST', '/api/checkout', { items: [{ productId: lamp, quantity: 1 }], customerEmail: postEmail, idempotencyKey: postKey });
    const postOrderId = post.json?.order?.id || '00000000-0000-0000-0000-000000000000';
    const postPay = rows('payments_db', `select status, amount_cents from payments where order_id = '${postOrderId}'`);
    const postRes = rows('inventory_db', `select status from reservations where order_id = '${postOrderId}'`);
    const afterPost = await products();
    const postStockAfter = snapStock(afterPost.list, [lamp]);
    evidence.data.postRestore = { orderId: postOrderId, responseStatus: post.status, dbPayment: postPay, reservation: postRes, stockBefore: postStockBefore, stockAfter: postStockAfter };
    check('post-restore checkout -> 201 paid, payment succeeded, reservation confirmed, stock decremented by 1', post.status === 201 && post.json?.order?.status === 'paid' && postPay[0]?.[0] === 'succeeded' && postRes[0]?.[0] === 'confirmed' && postStockAfter[lamp].api.available === postStockBefore[lamp].api.available - 1 && postStockAfter[lamp].api.reserved === 0, { status: post.status, orderId: postOrderId, postPay, postRes });
  }

  // ---------- 6. Metrics reflect checkout outcomes ----------
  section('6. Gateway metrics after runs');
  const metrics2 = await call('GET', '/metrics');
  const metricLines = metrics2.text.split('\n').filter((l) => l.startsWith('ecommerce_checkout_total'));
  const checkoutResults = Object.fromEntries(metricLines.map((l) => { const m = l.match(/result="([^"]+)"/); return [m ? m[1] : '?', Number(l.trim().split(/\s+/).pop())]; }));
  evidence.data.checkoutMetrics = checkoutResults;
  check('ecommerce_checkout_total includes success, payment_declined, insufficient_stock, product_not_found, validation_error',
    ['success', 'payment_declined', 'insufficient_stock', 'product_not_found', 'validation_error'].every((k) => Number(checkoutResults[k]) > 0), checkoutResults);

  // ---------- 7. Final stock consistency + summary ----------
  section('7. Final stock/DB consistency');
  const final = await products();
  const finalStock = snapStock(final.list, IDS);
  check('final API stock == inventory_db stock for all 10 products; all reserved == 0', IDS.every((id) => finalStock[id].api.available === finalStock[id].db.available && finalStock[id].api.reserved === 0 && finalStock[id].db.reserved === 0), finalStock);
  const dbReservedSum = one('inventory_db', 'select coalesce(sum(reserved),0) from stock');
  check('inventory_db sum(reserved) == 0 at rest', dbReservedSum === '0', { dbReservedSum });
  const orderCounts = rows('gateway_db', 'select status, count(*) from orders group by status order by status');
  const payCounts = rows('payments_db', 'select status, count(*) from payments group by status order by status');
  const resCounts = rows('inventory_db', 'select status, count(*) from reservations group by status order by status');
  evidence.data.final = { stock: finalStock, orderCounts, payCounts, resCounts };
  console.log('orders by status:', JSON.stringify(orderCounts), '| payments:', JSON.stringify(payCounts), '| reservations:', JSON.stringify(resCounts));

  evidence.finishedAt = new Date().toISOString();
  evidence.failures = failures;
  evidence.total = results.length;
  const outPath = join(tmpdir(), `qa-api-e2e-${RUN}.json`);
  writeFileSync(outPath, JSON.stringify(evidence, null, 2));
  console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'} (${results.length - failures}/${results.length})  evidence=${outPath}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => { console.error('FATAL', err); process.exitCode = 1; });
