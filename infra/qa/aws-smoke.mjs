#!/usr/bin/env node
// Live AWS acceptance gate. Read-only HTTP checks: public routes, HAProxy basic auth,
// the React SPA, /api/ops/* data, Prometheus readiness, CORS and GitHub Pages.
// Zero dependencies; Node 24 built-in fetch. Never prints credentials.

import {
  basicAuth,
  normalizeBaseUrl,
  parseJson,
  request,
  resolveAwsConfig,
  seconds,
  sleep,
} from './aws-common.mjs';

const HELP = [
  'Usage: node infra/qa/aws-smoke.mjs [options]',
  '',
  'Live readiness and acceptance gate for the AWS stack. Run this first after aws-up.sh;',
  'it exits 0 only when every hard check passes. It never mutates application data.',
  '',
  'Options:',
  '  --api-url <url>      API origin (default: env API_BASE_URL, then infra/aws/generated/aws-outputs.env)',
  '  --pages-url <url>    GitHub Pages storefront URL (default: env PAGES_URL or the project Pages URL)',
  '  --auth-file <path>   ops basic-auth file (default: infra/aws/generated/ops-basic-auth.txt)',
  '  --skip-pages         Skip the GitHub Pages artifact, /ops redirect and CORS checks (API only)',
  '  --wait <seconds>     Wait up to N seconds for backend, Prometheus and Pages readiness.',
  '                       Default: 480. Use 0 for a single immediate pass.',
  '  --help               Show this help',
  '',
  'Credentials: OPS_AUTH_USER / OPS_AUTH_PASSWORD env vars override the generated file.',
  'The password is never accepted as a CLI flag and never printed.',
].join('\n');

function parseArgs(argv) {
  const opts = { apiUrl: '', pagesUrl: '', authFile: '', skipPages: false, waitSeconds: 480, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(arg + ' requires a value');
      return argv[++i];
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--api-url') opts.apiUrl = value();
    else if (arg === '--pages-url') opts.pagesUrl = value();
    else if (arg === '--auth-file') opts.authFile = value();
    else if (arg === '--skip-pages') opts.skipPages = true;
    else if (arg === '--wait') {
      const raw = value();
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) throw new Error('--wait expects a number >= 0, got ' + raw);
      opts.waitSeconds = n;
    } else throw new Error('Unknown option: ' + arg);
  }
  return opts;
}

const results = { pass: 0, warn: 0, fail: 0, failures: [] };
function pass(name, detail = '') {
  results.pass++;
  console.log('[PASS] ' + name + (detail ? ' - ' + detail : ''));
}
function fail(name, detail = '') {
  results.fail++;
  results.failures.push(name + (detail ? ': ' + detail : ''));
  console.log('[FAIL] ' + name + (detail ? ' - ' + detail : ''));
}
function warn(name, detail = '') {
  results.warn++;
  console.log('[WARN] ' + name + (detail ? ' - ' + detail : ''));
}
function check(name, condition, detail = '') {
  if (condition) pass(name, detail);
  else fail(name, detail);
  return Boolean(condition);
}
function info(message) {
  console.log('[INFO] ' + message);
}
function fatal(message) {
  console.error('[ERROR] ' + message);
  process.exitCode = 2;
}

const REQUIRED_POOLS = ['control-plane', 'platform', 'gateway', 'inventory', 'payments'];
const APP_SERVICES = ['gateway', 'inventory', 'payments'];
const HPA_NAMES = ['gateway-hpa', 'inventory-hpa', 'payments-hpa'];
const SERIES_KEYS = [
  'gatewayRps',
  'gatewayErrorPct',
  'gatewayP95Ms',
  'inventoryRps',
  'inventoryErrorPct',
  'paymentsRps',
  'paymentsErrorPct',
];

function httpSummary(res) {
  if (!res) return 'no response';
  if (res.status === 0) return 'network error: ' + (res.error || 'unknown');
  return 'HTTP ' + res.status + ' (' + res.durationMs + ' ms)';
}

function summarizeReplicas(hpas) {
  return (hpas || [])
    .map((h) => (h.service || h.name) + ' ' + h.currentReplicas + '/' + h.desiredReplicas)
    .join(', ');
}

// Pending pods with no node are only legitimate above the 2-replica baseline, when
// Cluster Autoscaler is adding a second VPS for the 3rd/4th replica. At baseline desired 2
// (or current 2) every pod must be Running and Ready.
function isScaleOut(hpa) {
  return Boolean(hpa) && (hpa.desiredReplicas > 2 || hpa.currentReplicas > 2);
}

async function probeBackend(apiUrl, authHeaders) {
  const health = await request(apiUrl + '/healthz', { timeoutMs: 12000 });
  if (health.status !== 200) return { ok: false, reason: '/healthz ' + httpSummary(health) };
  const healthJson = parseJson(health.text);
  if (!healthJson || healthJson.status !== 'ok' || healthJson.service !== 'gateway') {
    return { ok: false, reason: '/healthz returned an unexpected body' };
  }
  const overviewRes = await request(apiUrl + '/api/ops/overview', { headers: authHeaders, timeoutMs: 15000 });
  if (overviewRes.status === 401) return { ok: false, reason: '/api/ops/overview returned 401: credentials rejected (check ops-basic-auth.txt)' };
  if (overviewRes.status !== 200) return { ok: false, reason: '/api/ops/overview ' + httpSummary(overviewRes) };
  const overview = parseJson(overviewRes.text);
  if (!overview || !Array.isArray(overview.nodes) || !Array.isArray(overview.pods)) {
    return { ok: false, reason: '/api/ops/overview returned an unexpected shape' };
  }
  const nodeNames = new Set(overview.nodes.map((n) => n.name));
  const missingPools = REQUIRED_POOLS.filter((pool) => !overview.nodes.some((n) => n.pool === pool && n.ready));
  if (missingPools.length) return { ok: false, reason: 'waiting for Ready nodes in pools: ' + missingPools.join(', ') };
  const hpas = Array.isArray(overview.hpas) ? overview.hpas : [];
  const hpasByName = new Map(hpas.map((h) => [h.name, h]));
  const missingHpas = HPA_NAMES.filter((name) => !hpasByName.has(name));
  if (missingHpas.length) return { ok: false, reason: 'waiting for HPAs: ' + missingHpas.join(', ') };
  const baselineHpas = HPA_NAMES.filter((name) => {
    const hpa = hpasByName.get(name);
    return hpa.minReplicas !== 2 || !Number.isFinite(hpa.currentReplicas) || hpa.currentReplicas < 2 || !Number.isFinite(hpa.desiredReplicas) || hpa.desiredReplicas < 2;
  });
  if (baselineHpas.length) return { ok: false, reason: 'waiting for the 2-replica HPA baseline: ' + baselineHpas.join(', ') };
  const readyPods = overview.pods.filter((p) => APP_SERVICES.includes(p.service) && p.phase === 'Running' && p.ready === true && nodeNames.has(p.node));
  const missingPods = APP_SERVICES.filter((service) => {
    const hpa = hpasByName.get(service + '-hpa');
    // Baseline needs both replicas Running and Ready. During a real scale-out, one Ready
    // running pod per service is enough (the 3rd/4th pod may be Pending on the new VPS).
    return readyPods.filter((p) => p.service === service).length < (isScaleOut(hpa) ? 1 : 2);
  });
  if (missingPods.length) return { ok: false, reason: 'waiting for Running app pods (2-replica baseline): ' + missingPods.join(', ') };
  return { ok: true, health, overviewRes, overview };
}

async function run() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    fatal(error.message);
    console.error('Run with --help for usage.');
    return;
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }

  const cfg = resolveAwsConfig({ apiUrl: opts.apiUrl, pagesUrl: opts.pagesUrl, authFile: opts.authFile });
  if (!cfg.apiUrl) {
    fatal('No API URL. Pass --api-url https://<API_HOSTNAME> or set API_BASE_URL (or run aws-up.sh so infra/aws/generated/aws-outputs.env exists).');
    return;
  }
  if (!/^https?:\/\//i.test(cfg.apiUrl)) {
    fatal('API URL must start with http:// or https://, got: ' + cfg.apiUrl);
    return;
  }
  if (!cfg.user || !cfg.password) {
    fatal(
      'Ops basic-auth credentials are missing. Run aws-up.sh (it saves infra/aws/generated/ops-basic-auth.txt), ' +
        'or pass --auth-file, or set OPS_AUTH_USER and OPS_AUTH_PASSWORD. On the manager: sudo cat /etc/haproxy/ops-basic-auth.env',
    );
    return;
  }

  info('API: ' + cfg.apiUrl);
  info('Pages: ' + (opts.skipPages ? 'skipped (--skip-pages)' : cfg.pagesUrl));
  info('Auth: user=' + cfg.user + ' (source: ' + cfg.authSource + ')');
  info('Wait: ' + opts.waitSeconds + 's');
  const authHeaders = { Authorization: basicAuth(cfg.user, cfg.password) };

  // ---------- Phase 1: wait for the backend to be ready ----------
  const backendDeadline = Date.now() + opts.waitSeconds * 1000;
  const backendStarted = Date.now();
  let ready = null;
  let lastReason = '';
  let lastLogAt = 0;
  for (;;) {
    const probe = await probeBackend(cfg.apiUrl, authHeaders);
    if (probe.ok) {
      ready = probe;
      if (opts.waitSeconds > 0) info('Backend ready after ' + seconds((Date.now() - backendStarted) / 1000));
      break;
    }
    const now = Date.now();
    if (opts.waitSeconds > 0 && (probe.reason !== lastReason || now - lastLogAt >= 15000)) {
      console.log('[WAIT] ' + probe.reason);
      lastReason = probe.reason;
      lastLogAt = now;
    }
    if (opts.waitSeconds === 0 || now >= backendDeadline) {
      fail('Backend readiness', probe.reason + (opts.waitSeconds > 0 ? ' (timed out after ' + opts.waitSeconds + 's)' : ''));
      break;
    }
    await sleep(2500);
  }

  if (!ready) {
    console.log('');
    console.log('Summary: ' + results.pass + ' passed, ' + results.warn + ' warnings, ' + results.fail + ' failed.');
    if (results.failures.length) console.log('Failures:\n  - ' + results.failures.join('\n  - '));
    process.exitCode = 1;
    return;
  }

  // ---------- Phase 2: public routes and auth boundary ----------
  const health = await request(cfg.apiUrl + '/healthz');
  const healthJson = parseJson(health.text);
  check(
    'GET /healthz stays public and returns {status:ok, service:gateway}',
    health.status === 200 && healthJson && healthJson.status === 'ok' && healthJson.service === 'gateway',
    httpSummary(health),
  );

  const rootRes = await request(cfg.apiUrl + '/');
  const rootHtml = rootRes.text || '';
  check(
    'GET / stays public and serves the React storefront shell',
    rootRes.status === 200 &&
      /text\/html/i.test(rootRes.headers.get('content-type') || '') &&
      rootHtml.includes('id="root"') &&
      rootHtml.includes('./config.js') &&
      rootHtml.includes('./assets/'),
    httpSummary(rootRes) + ', ' + rootHtml.length + ' bytes',
  );

  const productsRes = await request(cfg.apiUrl + '/api/products');
  const productsJson = parseJson(productsRes.text);
  const products = Array.isArray(productsJson && productsJson.products) ? productsJson.products : [];
  check('GET /api/products stays public and returns 10 products', productsRes.status === 200 && products.length === 10, httpSummary(productsRes) + ', products=' + products.length);
  check(
    'products carry name, description, priceCents, currency, available and reserved',
    products.length > 0 &&
      products.every(
        (p) =>
          typeof p.name === 'string' &&
          typeof p.description === 'string' &&
          Number.isFinite(p.priceCents) &&
          p.currency === 'USD' &&
          Number.isFinite(p.available) &&
          Number.isFinite(p.reserved),
      ),
  );

  const missingRes = await request(cfg.apiUrl + '/api/nope');
  check('GET /api/nope is a normal 404, not an ops auth prompt', missingRes.status === 404, httpSummary(missingRes));

  const metricsText = await request(cfg.apiUrl + '/metrics');
  check(
    'GET /metrics stays public and exposes gateway Prometheus metrics',
    metricsText.status === 200 && /text\/plain/i.test(metricsText.headers.get('content-type') || '') && metricsText.text.includes('ecommerce_'),
    httpSummary(metricsText) + ', ' + metricsText.text.length + ' bytes',
  );

  const opsNoAuth = await request(cfg.apiUrl + '/ops/');
  const challenge = opsNoAuth.headers.get('www-authenticate') || '';
  check(
    'GET /ops/ without credentials returns 401 with a Basic realm challenge',
    opsNoAuth.status === 401 && /basic/i.test(challenge) && /northstar ops/i.test(challenge),
    httpSummary(opsNoAuth) + ', WWW-Authenticate=' + (challenge || '<missing>'),
  );
  const apiNoAuth = await request(cfg.apiUrl + '/api/ops/overview');
  check(
    'GET /api/ops/overview without credentials returns 401',
    apiNoAuth.status === 401 && /basic/i.test(apiNoAuth.headers.get('www-authenticate') || ''),
    httpSummary(apiNoAuth),
  );
  const logsNoAuth = await request(cfg.apiUrl + '/api/ops/logs?service=gateway&lines=5');
  check('GET /api/ops/logs without credentials returns 401', logsNoAuth.status === 401, httpSummary(logsNoAuth));

  const wrongRes = await request(cfg.apiUrl + '/ops/', {
    headers: { Authorization: basicAuth(cfg.user, cfg.password + '-wrong') },
  });
  check('GET /ops/ with a wrong password returns 401', wrongRes.status === 401, httpSummary(wrongRes));

  // ---------- Phase 3: authenticated React SPA behind HAProxy ----------
  const opsRes = await request(cfg.apiUrl + '/ops/', { headers: authHeaders });
  const opsHtml = opsRes.text || '';
  check(
    'GET /ops/ with credentials returns the React dashboard shell',
    opsRes.status === 200 &&
      /text\/html/i.test(opsRes.headers.get('content-type') || '') &&
      opsHtml.includes('id="root"') &&
      opsHtml.includes('./config.js') &&
      opsHtml.includes('./assets/'),
    httpSummary(opsRes) + ', ' + opsHtml.length + ' bytes',
  );

  const assetRefs = [...opsHtml.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => u.startsWith('./assets/'));
  const jsRef = assetRefs.find((u) => u.endsWith('.js'));
  const cssRef = assetRefs.find((u) => u.endsWith('.css'));
  check('ops shell references built JS and CSS assets', Boolean(jsRef && cssRef), 'refs=' + assetRefs.join(', '));
  if (jsRef) {
    const jsRes = await request(new URL(jsRef.replace(/^\.\//, ''), cfg.apiUrl + '/ops/').href, { headers: authHeaders });
    check('GET /ops/assets/*.js with credentials returns the JS bundle', jsRes.status === 200 && /javascript/i.test(jsRes.headers.get('content-type') || '') && jsRes.text.length > 50000, httpSummary(jsRes) + ', ' + jsRes.text.length + ' bytes');
  }
  if (cssRef) {
    const cssRes = await request(new URL(cssRef.replace(/^\.\//, ''), cfg.apiUrl + '/ops/').href, { headers: authHeaders });
    check('GET /ops/assets/*.css with credentials returns the CSS bundle', cssRes.status === 200 && /text\/css/i.test(cssRes.headers.get('content-type') || '') && cssRes.text.length > 10000, httpSummary(cssRes) + ', ' + cssRes.text.length + ' bytes');
  }
  const opsConfigRes = await request(cfg.apiUrl + '/ops/config.js', { headers: authHeaders });
  check(
    'GET /ops/config.js with credentials returns the runtime config script',
    opsConfigRes.status === 200 && /javascript/i.test(opsConfigRes.headers.get('content-type') || '') && opsConfigRes.text.includes('__NORTHSTAR_CONFIG__'),
    httpSummary(opsConfigRes),
  );

  // ---------- Phase 4: ops API data ----------
  const ovRes = await request(cfg.apiUrl + '/api/ops/overview', { headers: authHeaders, timeoutMs: 15000 });
  const ov = parseJson(ovRes.text);
  check('GET /api/ops/overview with credentials returns 200 JSON', ovRes.status === 200 && Boolean(ov), httpSummary(ovRes));
  const nodes = Array.isArray(ov && ov.nodes) ? ov.nodes : [];
  const pods = Array.isArray(ov && ov.pods) ? ov.pods : [];
  const hpas = Array.isArray(ov && ov.hpas) ? ov.hpas : [];
  const deployments = Array.isArray(ov && ov.deployments) ? ov.deployments : [];
  const events = Array.isArray(ov && ov.events) ? ov.events : [];
  const nodeByName = new Map(nodes.map((n) => [n.name, n]));
  if (ov) {
    check('overview: namespace is ecommerce', ov.namespace === 'ecommerce', 'namespace=' + ov.namespace);
    check(
      'overview: Prometheus is configured and reachable',
      ov.prometheus && ov.prometheus.configured === true && ov.prometheus.reachable === true,
      'configured=' + Boolean(ov.prometheus && ov.prometheus.configured) + ', reachable=' + Boolean(ov.prometheus && ov.prometheus.reachable),
    );
    const poolsPresent = REQUIRED_POOLS.filter((pool) => nodes.some((n) => n.pool === pool));
    check('overview: control-plane, platform and three service pools are live', poolsPresent.length === REQUIRED_POOLS.length, 'pools=' + [...new Set(nodes.map((n) => n.pool))].join(', '));
    const poolsReady = REQUIRED_POOLS.filter((pool) => nodes.some((n) => n.pool === pool && n.ready === true));
    check('overview: every required pool has a Ready VPS', poolsReady.length === REQUIRED_POOLS.length, 'ready=' + poolsReady.join(', ') + '; nodes=' + nodes.length);
    const badTypes = nodes.filter((n) => {
      if (n.pool === 'gateway' || n.pool === 'inventory' || n.pool === 'payments') return n.instanceType !== 't3.micro';
      if (n.pool === 'platform' || n.pool === 'control-plane') return n.instanceType !== 't3.small';
      return false;
    });
    check(
      'overview: instance types match service t3.micro and platform/control-plane t3.small',
      nodes.length > 0 && badTypes.length === 0,
      nodes.map((n) => n.pool + '=' + n.instanceType).join(', '),
    );
    const missingUsage = nodes.filter((n) => !n.usage || !Number.isFinite(n.usage.cpuMilli) || !Number.isFinite(n.usage.memoryMi));
    check('overview: metrics-server CPU/memory present for every node', nodes.length > 0 && missingUsage.length === 0, missingUsage.length ? 'missing for ' + missingUsage.map((n) => n.name).join(', ') : nodes.length + ' nodes');

    const appPods = pods.filter((p) => APP_SERVICES.includes(p.service));
    const podsPerNode = new Map();
    for (const p of appPods) {
      if (p.node) podsPerNode.set(p.node, (podsPerNode.get(p.node) || 0) + 1);
    }
    const crowdedNodes = [...podsPerNode].filter(([, count]) => count > 2);
    const hpaByService = new Map(hpas.map((h) => [h.service, h]));
    const serviceReports = [];
    let podsOk = true;
    for (const service of APP_SERVICES) {
      const list = appPods.filter((p) => p.service === service);
      const hpa = hpaByService.get(service);
      // A Pending pod with no node is legitimate only while the HPA is above the
      // 2-replica baseline: two pods fill the first VPS and Cluster Autoscaler is adding
      // a second. At baseline desired 2 (or current 2) a Pending pod is not a scale-out.
      const scaleOutInProgress = isScaleOut(hpa);
      const pendingScaleOut = (p) => scaleOutInProgress && p.phase === 'Pending' && !p.node;
      const running = list.some((p) => p.phase === 'Running' && p.ready === true) &&
        list.every((p) => (p.phase === 'Running' && p.ready === true) || pendingScaleOut(p));
      const placed = list.every((p) => {
        if (pendingScaleOut(p)) return true;
        const node = nodeByName.get(p.node);
        return Boolean(node) && node.pool === service;
      });
      const pendingCount = list.filter(pendingScaleOut).length;
      serviceReports.push(
        service + '=' + list.length + 'pod/' + new Set(list.filter((p) => p.node).map((p) => p.node)).size + 'vps' +
        (pendingCount ? ' (' + pendingCount + ' Pending scale-out)' : ''),
      );
      if (!running || !placed) podsOk = false;
    }
    check('overview: gateway, inventory and payments each have Running Ready pods', appPods.length >= 3 && podsOk, serviceReports.join(', '));
    check(
      'overview: up to 2 app pods per VPS and each pod sits in its service pool',
      appPods.length >= 3 && podsOk && crowdedNodes.length === 0,
      serviceReports.join(', ') + (crowdedNodes.length ? '; >2 app pods on ' + crowdedNodes.map(([node, count]) => node + '=' + count).join(', ') : ''),
    );
    const ingressPods = pods.filter((p) => p.service === 'ingress');
    const ingressReady = ingressPods.filter((p) => p.phase === 'Running' && p.ready === true);
    const ingressPlatform = ingressReady.every((p) => nodeByName.get(p.node) && nodeByName.get(p.node).pool === 'platform');
    check('overview: NGF ingress pod is Running/Ready on the platform pool', ingressReady.length >= 1 && ingressPlatform, 'ingress pods=' + ingressPods.length + ', ready=' + ingressReady.length);

    const hpaIssues = [];
    for (const name of HPA_NAMES) {
      const hpa = hpas.find((h) => h.name === name);
      if (!hpa) {
        hpaIssues.push(name + ' missing');
        continue;
      }
      if (hpa.minReplicas !== 2) hpaIssues.push(name + ' min=' + hpa.minReplicas + ' (expected 2)');
      if (hpa.maxReplicas !== 4) hpaIssues.push(name + ' max=' + hpa.maxReplicas + ' (expected 4)');
      if (hpa.targetCpuUtilization !== 60) hpaIssues.push(name + ' target=' + hpa.targetCpuUtilization + ' (expected 60)');
      if (!Number.isFinite(hpa.currentReplicas) || !Number.isFinite(hpa.desiredReplicas) || hpa.currentReplicas < 2 || hpa.desiredReplicas < 2) {
        hpaIssues.push(name + ' replicas=' + hpa.currentReplicas + '/' + hpa.desiredReplicas + ' (expected at least 2/2)');
      }
    }
    check('overview: all three HPAs exist with min 2, max 4 and 60% CPU target', hpas.length === 3 && hpaIssues.length === 0, hpaIssues.length ? hpaIssues.join('; ') : summarizeReplicas(hpas));

    const depIssues = APP_SERVICES.filter((service) => {
      const dep = deployments.find((d) => d.service === service || d.name === service);
      return !dep || dep.ready < 1 || dep.available < 1;
    });
    check('overview: gateway, inventory and payments deployments are available', depIssues.length === 0, depIssues.length ? 'not ready: ' + depIssues.join(', ') : deployments.filter((d) => APP_SERVICES.includes(d.service)).map((d) => d.name + ' ' + d.ready + '/' + d.desired + ' ready').join(', '));
    info('overview: ' + nodes.length + ' nodes, ' + pods.length + ' pods, ' + hpas.length + ' HPAs, ' + events.length + ' events; replicas ' + summarizeReplicas(hpas));
    const nullCpu = hpas.filter((h) => h.currentCpuUtilization === null || h.currentCpuUtilization === undefined);
    if (nullCpu.length) warn('overview: HPA current CPU is null for ' + nullCpu.map((h) => h.name).join(', '), 'metrics-server may still be warming up; check kubectl top hpa later');
  }

  // ---------- Phase 5: Prometheus metrics (wait for availability, then for a first sample) ----------
  const metricsWaitDeadline = Date.now() + opts.waitSeconds * 1000;
  let metricRes = null;
  let metricData = null;
  let metricReason = '';
  for (;;) {
    metricRes = await request(cfg.apiUrl + '/api/ops/metrics?window=5', { headers: authHeaders, timeoutMs: 15000 });
    metricData = parseJson(metricRes.text);
    if (metricRes.status === 200 && metricData && metricData.available === true) break;
    metricReason = metricRes.status !== 200 ? 'HTTP ' + metricRes.status : 'available=false' + (metricData && metricData.reason ? ': ' + metricData.reason : '');
    if (opts.waitSeconds === 0 || Date.now() >= metricsWaitDeadline) break;
    console.log('[WAIT] /api/ops/metrics not ready yet: ' + metricReason);
    await sleep(3000);
  }
  const metricsAvailable = metricRes && metricRes.status === 200 && metricData && metricData.available === true;
  check('GET /api/ops/metrics?window=5 with credentials returns available Prometheus data', metricsAvailable, metricsAvailable ? httpSummary(metricRes) : httpSummary(metricRes) + ', ' + metricReason);
  if (metricsAvailable) {
    check('metrics: windowMinutes=5 and stepSeconds=15 are echoed', metricData.windowMinutes === 5 && metricData.stepSeconds === 15, 'window=' + metricData.windowMinutes + ', step=' + metricData.stepSeconds);
    const series = Array.isArray(metricData.series) ? metricData.series : [];
    const byKey = new Map(series.map((s) => [s.key, s]));
    const missingKeys = SERIES_KEYS.filter((key) => !byKey.has(key));
    check('metrics: all 7 fixed series are present', missingKeys.length === 0, missingKeys.length ? 'missing=' + missingKeys.join(', ') : 'series=' + series.length);
    const badPoints = series.filter((s) => !Array.isArray(s.points) || s.points.some((p) => !Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !(p[1] === null || Number.isFinite(p[1]))));
    check('metrics: series points are [epochMs, number|null]', series.length > 0 && badPoints.length === 0, badPoints.length ? 'bad series=' + badPoints.map((s) => s.key).join(', ') : 'ok');

    const countSamples = () => {
      let total = 0;
      const nonNullKeys = [];
      for (const s of series) {
        const n = (s.points || []).filter((p) => p[1] !== null && p[1] !== undefined).length;
        total += n;
        if (n > 0) nonNullKeys.push(s.key);
      }
      return { total, nonNullKeys };
    };
    let sampleInfo = countSamples();
    if (sampleInfo.total === 0 && opts.waitSeconds > 0) {
      info('metrics: no samples yet; generating a little read-only traffic and waiting for the first scrape...');
      for (let i = 0; i < 4; i++) await request(cfg.apiUrl + '/api/products');
      const sampleDeadline = Date.now() + Math.min(30000, opts.waitSeconds * 1000);
      while (sampleInfo.total === 0 && Date.now() < sampleDeadline) {
        await sleep(3000);
        metricRes = await request(cfg.apiUrl + '/api/ops/metrics?window=5', { headers: authHeaders, timeoutMs: 15000 });
        const refreshed = parseJson(metricRes.text);
        if (metricRes.status === 200 && refreshed && refreshed.available === true) {
          metricData = refreshed;
          series.splice(0, series.length, ...(Array.isArray(refreshed.series) ? refreshed.series : []));
          sampleInfo = countSamples();
        }
      }
    }
    if (sampleInfo.total === 0) {
      warn('metrics: Prometheus is available but no app samples yet', 'expected before traffic and a 15s scrape; run k6 -Mode smoke or re-run after load');
    } else {
      pass('metrics: Prometheus has app samples', sampleInfo.total + ' non-null points across ' + sampleInfo.nonNullKeys.length + '/7 series (' + sampleInfo.nonNullKeys.join(', ') + ')');
    }
  }

  // ---------- Phase 6: live logs ----------
  for (const service of ['gateway', 'inventory', 'payments']) {
    const logRes = await request(cfg.apiUrl + '/api/ops/logs?service=' + service + '&lines=20', { headers: authHeaders, timeoutMs: 15000 });
    const logData = parseJson(logRes.text);
    const logPods = Array.isArray(logData && logData.pods) ? logData.pods : [];
    const lines = Array.isArray(logData && logData.lines) ? logData.lines : [];
    const shapeOk =
      logRes.status === 200 &&
      logData &&
      logData.service === service &&
      Array.isArray(logData.pods) &&
      Array.isArray(logData.lines) &&
      logPods.length > 0 &&
      lines.every((l) => l && typeof l.pod === 'string' && typeof l.timestamp === 'string' && typeof l.line === 'string');
    check('GET /api/ops/logs?service=' + service + ' returns pod logs', shapeOk, httpSummary(logRes) + ', pods=' + logPods.length + ', lines=' + lines.length);
    if (shapeOk && lines.length === 0) warn('logs ' + service + ': pod list is live but no log lines returned yet', 'pods=' + logPods.join(', '));
  }
  const badLogRes = await request(cfg.apiUrl + '/api/ops/logs?service=bogus', { headers: authHeaders });
  check('GET /api/ops/logs?service=bogus is rejected with 400', badLogRes.status === 400, httpSummary(badLogRes));

  // ---------- Phase 7: CORS and GitHub Pages deployment ----------
  if (!opts.skipPages) {
    const pagesOrigin = new URL(cfg.pagesUrl).origin;
    const preflight = await request(cfg.apiUrl + '/api/products', {
      method: 'OPTIONS',
      headers: { Origin: pagesOrigin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'content-type' },
    });
    check(
      'CORS preflight from the Pages origin is allowed',
      (preflight.status === 204 || preflight.status === 200) && preflight.headers.get('access-control-allow-origin') === pagesOrigin,
      httpSummary(preflight) + ', ACAO=' + (preflight.headers.get('access-control-allow-origin') || '<missing>'),
    );
    const corsGet = await request(cfg.apiUrl + '/api/products', { headers: { Origin: pagesOrigin } });
    check(
      'CORS actual GET allows the Pages origin',
      corsGet.status === 200 && corsGet.headers.get('access-control-allow-origin') === pagesOrigin,
      httpSummary(corsGet) + ', ACAO=' + (corsGet.headers.get('access-control-allow-origin') || '<missing>'),
    );

    const pagesBase = new URL(cfg.pagesUrl).pathname.replace(/\/+$/, '');
    const expectedBasename = pagesBase === '' ? '' : pagesBase;
    const pagesDeadline = Date.now() + opts.waitSeconds * 1000;
    let pagesRes = null;
    let pagesConfig = null;
    let pagesReason = '';
    let pagesLastLog = '';
    let pagesLastLogAt = 0;
    for (;;) {
      const bust = '?qa=' + Date.now();
      pagesRes = await request(cfg.pagesUrl + bust, { headers: { 'Cache-Control': 'no-cache' }, timeoutMs: 15000 });
      let candidate = null;
      if (pagesRes.status === 200) {
        const cfgUrl = new URL('config.js' + bust, cfg.pagesUrl).href;
        const cfgRes = await request(cfgUrl, { headers: { 'Cache-Control': 'no-cache' }, timeoutMs: 15000 });
        if (cfgRes.status === 200) {
          const match = cfgRes.text.match(/window\.__NORTHSTAR_CONFIG__\s*=\s*(\{[^\n]*\})/);
          if (match) {
            try {
              candidate = JSON.parse(match[1]);
            } catch {
              candidate = null;
            }
          }
        }
        if (candidate && normalizeBaseUrl(candidate.apiBaseUrl) === cfg.apiUrl && normalizeBaseUrl(candidate.basename || '') === normalizeBaseUrl(expectedBasename)) {
          pagesConfig = candidate;
          break;
        }
        pagesReason = 'Pages config not updated yet: apiBaseUrl=' + (candidate ? JSON.stringify(candidate.apiBaseUrl) : '<unreadable>') + ', expected ' + cfg.apiUrl + ' (basename expected ' + (expectedBasename || '/') + ')';
      } else {
        pagesReason = 'Pages ' + httpSummary(pagesRes);
      }
      if (opts.waitSeconds === 0 || Date.now() >= pagesDeadline) break;
      const now = Date.now();
      if (pagesReason !== pagesLastLog || now - pagesLastLogAt >= 15000) {
        console.log('[WAIT] ' + pagesReason);
        pagesLastLog = pagesReason;
        pagesLastLogAt = now;
      }
      await sleep(3000);
    }
    const pagesHtml = pagesRes && pagesRes.status === 200 ? pagesRes.text : '';
    check('GitHub Pages serves the React storefront shell', pagesRes && pagesRes.status === 200 && /Northstar Supply/i.test(pagesHtml) && pagesHtml.includes('id="root"') && pagesHtml.includes('./assets/'), pagesRes ? httpSummary(pagesRes) + ', ' + pagesHtml.length + ' bytes' : 'no response');
    check('GitHub Pages runtime config points at ' + cfg.apiUrl, Boolean(pagesConfig), pagesConfig ? JSON.stringify(pagesConfig) : pagesReason);
    if (pagesConfig) {
      const refs = [...pagesHtml.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => u.startsWith('./assets/'));
      const jsRef = refs.find((u) => u.endsWith('.js'));
      const cssRef = refs.find((u) => u.endsWith('.css'));
      if (jsRef) {
        const jsRes = await request(new URL(jsRef, cfg.pagesUrl).href, { timeoutMs: 15000 });
        check('Pages JS bundle is served', jsRes.status === 200 && /javascript/i.test(jsRes.headers.get('content-type') || '') && jsRes.text.length > 50000, httpSummary(jsRes) + ', ' + jsRes.text.length + ' bytes');
      } else fail('Pages HTML references a built JS bundle', 'no ./assets/*.js ref found');
      if (cssRef) {
        const cssRes = await request(new URL(cssRef, cfg.pagesUrl).href, { timeoutMs: 15000 });
        check('Pages CSS bundle is served', cssRes.status === 200 && /text\/css/i.test(cssRes.headers.get('content-type') || '') && cssRes.text.length > 10000, httpSummary(cssRes) + ', ' + cssRes.text.length + ' bytes');
      } else fail('Pages HTML references a built CSS bundle', 'no ./assets/*.css ref found');

      const opsRedirect = await request(new URL('ops/', cfg.pagesUrl).href, { redirect: 'manual', headers: { 'Cache-Control': 'no-cache' }, timeoutMs: 15000 });
      const redirectBody = opsRedirect.text || '';
      const inlineConfigOk = redirectBody.includes('"apiBaseUrl":"' + cfg.apiUrl + '"');
      const redirectScriptOk = redirectBody.includes("config.apiBaseUrl + '/ops/'");
      const locationOk = /^(301|302|307|308)$/.test(String(opsRedirect.status)) && (opsRedirect.headers.get('location') || '').includes('/ops');
      check(
        'GitHub Pages /ops/ redirects to the API-origin dashboard (no public dashboard on Pages)',
        (opsRedirect.status === 404 && inlineConfigOk && redirectScriptOk) || locationOk,
        httpSummary(opsRedirect) + ', target config=' + (inlineConfigOk ? 'yes' : 'no') + ', redirect script=' + (redirectScriptOk ? 'yes' : 'no'),
      );
    }
  }

  // ---------- Summary ----------
  console.log('');
  console.log('Summary: ' + results.pass + ' passed, ' + results.warn + ' warnings, ' + results.fail + ' failed.');
  if (results.fail > 0) {
    console.log('Failures:\n  - ' + results.failures.join('\n  - '));
    process.exitCode = 1;
  } else {
    console.log('AWS live smoke checks passed.');
    process.exitCode = 0;
  }
}

run().catch((error) => {
  console.error('[ERROR] Unexpected failure: ' + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
