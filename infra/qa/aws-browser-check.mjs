#!/usr/bin/env node
// Live browser acceptance for the AWS ecommerce stack: the GitHub Pages storefront with one
// real checkout, then the HAProxy-protected ops dashboard. Read-only except for the single
// order placed by the storefront flow. Never prints credentials. Zero repo dependencies:
// Playwright resolves from the repo, PLAYWRIGHT_MODULE, or the global npm install.

import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_AUTH_FILE,
  DEFAULT_PAGES_URL,
  basicAuth,
  parseJson,
  request,
  resolveAwsConfig,
  sleep,
} from './aws-common.mjs';

const GLOBAL_PLAYWRIGHT = join(process.env.APPDATA || 'C:/Users/Dev/AppData/Roaming', 'npm', 'node_modules', 'playwright');
const RUN_STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const RUN_STARTED = Date.now();
const counts = { PASS: 0, FAIL: 0, WARN: 0 };
let options = null;
let chromium = null;
let activePage = null;

const HELP = [
  'Usage: node infra/qa/aws-browser-check.mjs [options]',
  '',
  'Live browser acceptance for the AWS stack. It checks the GitHub Pages storefront (catalog,',
  'Ops link, one real checkout with a paid mock receipt) and the gateway /ops/ dashboard',
  'behind HAProxy basic auth (Live status, topology, VPS cards, HPA targets, 7 metric',
  'panels, autoscaling activity, gateway logs and the 401 boundary).',
  '',
  'Options:',
  '  --api-url <url>       API origin (default: API_BASE_URL env, then infra/aws/generated/aws-outputs.env)',
  '  --pages-url <url>     Pages storefront URL (default: PAGES_URL env, then ' + DEFAULT_PAGES_URL + ')',
  '  --auth-file <path>    ops basic-auth file (default: infra/aws/generated/ops-basic-auth.txt)',
  '  --skip-pages          Skip the storefront and checkout checks',
  '  --skip-ops            Skip the ops dashboard and auth boundary checks',
  '  --skip-checkout       Catalog and Ops-link checks only; place no order',
  '  --headed              Run Chromium headed instead of headless',
  '  --wait <seconds>      Readiness budget for API /healthz and Pages config.js (default: 180)',
  '  --timeout <ms>        Per-action Playwright timeout in milliseconds (default: 15000)',
  '  --screenshots <dir>   Save key-state and failure screenshots there (default: none)',
  '  --help, -h            Show this help and exit',
  '',
  'Credentials: OPS_AUTH_USER / OPS_AUTH_PASSWORD override the values from --auth-file. Passwords',
  'are never accepted as CLI flags and never printed.',
  'Exit codes: 0 pass, 1 failed check, 2 usage/setup error (including missing Playwright).',
].join('\n');

function fmtDuration(ms) {
  return ms < 1000 ? Math.max(0, Math.round(ms)) + 'ms' : (ms / 1000).toFixed(1) + 's';
}
function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}
function shortErrorMessage(error) {
  const raw = error && error.message ? error.message : error;
  const text = oneLine(raw);
  return text.length > 900 ? text.slice(0, 897) + '...' : text || 'unknown error';
}
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
function emit(tag, name, startedAt, detail) {
  counts[tag] += 1;
  const suffix = detail ? ' :: ' + oneLine(detail).slice(0, 1400) : '';
  console.log('[' + tag + '] ' + name + ' (' + fmtDuration(Date.now() - startedAt) + ')' + suffix);
}
function pass(name, startedAt, detail) { emit('PASS', name, startedAt, detail); }
function fail(name, startedAt, detail) { emit('FAIL', name, startedAt, detail); }
function warn(name, startedAt, detail) { emit('WARN', name, startedAt, detail); }
function info(message) { console.log('[INFO] ' + message); }

function parseArgs(argv) {
  const opts = {
    apiUrl: '', pagesUrl: '', authFile: '', skipPages: false, skipOps: false, skipCheckout: false,
    headed: false, waitSeconds: 180, timeoutMs: 15000, screenshots: '', help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i];
    let inline = null;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) { inline = arg.slice(eq + 1); arg = arg.slice(0, eq); }
    }
    const flagValue = () => {
      if (inline !== null) { if (inline === '') throw new Error(arg + ' requires a non-empty value'); return inline; }
      if (i + 1 >= argv.length) throw new Error(arg + ' requires a value');
      const next = argv[i + 1];
      if (next.startsWith('--')) throw new Error(arg + ' requires a value');
      i += 1;
      return next;
    };
    const noValue = () => { if (inline !== null) throw new Error(arg + ' does not take a value'); };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--skip-pages') { noValue(); opts.skipPages = true; }
    else if (arg === '--skip-ops') { noValue(); opts.skipOps = true; }
    else if (arg === '--skip-checkout') { noValue(); opts.skipCheckout = true; }
    else if (arg === '--headed') { noValue(); opts.headed = true; }
    else if (arg === '--api-url') opts.apiUrl = flagValue();
    else if (arg === '--pages-url') opts.pagesUrl = flagValue();
    else if (arg === '--auth-file') opts.authFile = flagValue();
    else if (arg === '--screenshots') opts.screenshots = flagValue();
    else if (arg === '--wait') {
      const raw = flagValue();
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 86400) throw new Error('--wait expects seconds between 0 and 86400, got ' + JSON.stringify(raw));
      opts.waitSeconds = n;
    } else if (arg === '--timeout') {
      const raw = flagValue();
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 100 || n > 600000) throw new Error('--timeout expects milliseconds between 100 and 600000, got ' + JSON.stringify(raw));
      opts.timeoutMs = Math.round(n);
    } else if (/password/i.test(arg)) {
      throw new Error('Passwords are not accepted on the command line. Use --auth-file, or OPS_AUTH_USER and OPS_AUTH_PASSWORD.');
    } else if (arg.startsWith('-')) {
      throw new Error('Unknown option: ' + arg);
    } else {
      throw new Error('Unexpected argument: ' + arg);
    }
  }
  return opts;
}

function toHttpUrl(raw, label) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch { throw new Error(label + ' is not a valid http(s) URL.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(label + ' must use http:// or https://.');
  if (url.username || url.password) throw new Error(label + ' must not embed credentials; use --auth-file or OPS_AUTH_USER/OPS_AUTH_PASSWORD for ops auth.');
  if (url.search || url.hash) throw new Error(label + ' must not include a query string or hash.');
  return url;
}
function normalizeApiBaseUrl(raw) {
  const url = toHttpUrl(raw, 'API URL');
  return url.href.replace(/\/+$/, '');
}
function normalizePagesUrl(raw) {
  const url = toHttpUrl(raw, 'Pages URL');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

function buildOptions(raw) {
  const resolved = resolveAwsConfig({ apiUrl: raw.apiUrl, pagesUrl: raw.pagesUrl, authFile: raw.authFile });
  if (!resolved.apiUrl) throw new Error('No API URL. Pass --api-url, set API_BASE_URL, or provide API_BASE_URL in infra/aws/generated/aws-outputs.env.');
  const apiUrl = normalizeApiBaseUrl(resolved.apiUrl);
  const pagesUrl = normalizePagesUrl(resolved.pagesUrl);
  const o = {
    apiUrl: apiUrl,
    apiOrigin: new URL(apiUrl).origin,
    pagesUrl: pagesUrl,
    skipPages: raw.skipPages,
    skipOps: raw.skipOps,
    skipCheckout: raw.skipCheckout,
    headed: raw.headed,
    waitSeconds: raw.waitSeconds,
    waitMs: Math.round(raw.waitSeconds * 1000),
    timeoutMs: raw.timeoutMs,
    screenshots: raw.screenshots ? resolve(process.cwd(), raw.screenshots) : null,
    user: resolved.user,
    password: resolved.password,
    authSource: resolved.authSource,
    authFile: resolved.authFile,
  };
  if (!o.skipOps) {
    if (raw.authFile && !existsSync(resolved.authFile)) throw new Error('Auth file not found: ' + resolved.authFile);
    if (!resolved.user || !resolved.password) {
      throw new Error('Ops credentials not found. Set OPS_AUTH_USER and OPS_AUTH_PASSWORD, or provide OPS_AUTH_USER= and OPS_AUTH_PASSWORD= in ' + (resolved.authFile || DEFAULT_AUTH_FILE) + ' (or pass --auth-file).');
    }
  }
  return o;
}

function authSourceLabel() {
  let source = options.authSource || '(none)';
  if (source !== 'environment' && (process.env.OPS_AUTH_USER || process.env.OPS_AUTH_PASSWORD)) source += ' with environment override';
  return source;
}
function printConfig() {
  info('API URL: ' + options.apiUrl);
  info('Pages URL: ' + (options.skipPages ? 'skipped (--skip-pages)' : options.pagesUrl));
  info('Ops dashboard: ' + (options.skipOps ? 'skipped (--skip-ops)' : 'basic auth from ' + authSourceLabel()));
  info('Checkout: ' + (options.skipPages ? 'not applicable' : options.skipCheckout ? 'skipped (--skip-checkout)' : 'one real order per run'));
  info('Mode: ' + (options.headed ? 'headed' : 'headless') + ' Chromium; readiness wait ' + options.waitSeconds + 's; action timeout ' + options.timeoutMs + 'ms');
  if (options.screenshots) info('Screenshots directory: ' + options.screenshots);
}

function readPagesConfig(source) {
  const text = String(source || '').replace(/\r/g, '');
  const pattern = /^[ \t]*window\.__NORTHSTAR_CONFIG__\s*=\s*(\{.*\})\s*;?[ \t]*$/gm;
  let body = null;
  let match;
  while ((match = pattern.exec(text)) !== null) body = match[1];
  if (!body) throw new Error('config.js has no window.__NORTHSTAR_CONFIG__ = { ... } assignment');
  const field = /\bapiBaseUrl["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/.exec(body);
  if (!field) throw new Error('config.js __NORTHSTAR_CONFIG__ has no apiBaseUrl field');
  let value;
  if (field[1].charAt(0) === '"') {
    try { value = JSON.parse(field[1]); } catch { value = field[1].slice(1, -1); }
  } else {
    value = field[1].slice(1, -1).replace(/\\(['"\\])/g, '$1');
  }
  return typeof value === 'string' ? value : '';
}

async function waitForReadiness(o) {
  console.log('');
  console.log('== Readiness ==');
  const started = Date.now();
  const deadline = started + o.waitMs;
  const configUrl = new URL('config.js', o.pagesUrl);
  let apiReady = false;
  let pagesReady = o.skipPages;
  let apiDetail = 'not checked';
  let pagesDetail = o.skipPages ? 'skipped' : 'not checked';
  let attempts = 0;
  let lastProgress = 0;
  if (o.skipPages) info('Pages config readiness skipped (--skip-pages); only API /healthz is checked.');
  for (;;) {
    attempts += 1;
    if (!apiReady) {
      const res = await request(o.apiUrl + '/healthz', { headers: { Accept: 'application/json' }, timeoutMs: 8000 });
      if (res.status === 200) {
        apiReady = true;
        const body = parseJson(res.text);
        apiDetail = 'HTTP 200' + (body && body.status === 'ok' ? ', status=ok' : '');
        pass('API ready: GET /healthz returned 200', started, 'attempt ' + attempts + ', ' + apiDetail + '; ' + res.durationMs + 'ms request');
      } else {
        apiDetail = res.status === 0 ? 'network error: ' + res.error : 'HTTP ' + res.status;
      }
    }
    if (!pagesReady) {
      configUrl.searchParams.set('qa', String(Date.now()));
      const res = await request(configUrl.href, { headers: { Accept: 'application/javascript, text/javascript, */*' }, timeoutMs: 8000 });
      if (res.status !== 200) {
        pagesDetail = res.status === 0 ? 'network error: ' + res.error : 'HTTP ' + res.status;
      } else {
        try {
          const configured = readPagesConfig(res.text);
          if (!configured) {
            pagesDetail = 'config.js apiBaseUrl is empty (still the same-origin default); expected ' + o.apiUrl + '. Redeploy GitHub Pages with API_BASE_URL=' + o.apiUrl;
          } else {
            let canonical = '';
            try { canonical = normalizeApiBaseUrl(configured); } catch { canonical = ''; }
            if (canonical && canonical === o.apiUrl) {
              pagesReady = true;
              pagesDetail = 'apiBaseUrl=' + configured;
              pass('Pages config ready: config.js apiBaseUrl matches the API origin', started, 'attempt ' + attempts + ', ' + pagesDetail + '; ' + res.durationMs + 'ms request');
            } else {
              pagesDetail = 'config.js apiBaseUrl is ' + JSON.stringify(configured) + ', expected ' + JSON.stringify(o.apiUrl) + '. Redeploy GitHub Pages with API_BASE_URL=' + o.apiUrl;
            }
          }
        } catch (error) {
          pagesDetail = 'config.js could not be parsed: ' + shortErrorMessage(error);
        }
      }
    }
    if (apiReady && pagesReady) break;
    const now = Date.now();
    if (now >= deadline) break;
    if (attempts === 1 || now - lastProgress >= 5000) {
      lastProgress = now;
      console.log('[WAIT] attempt ' + attempts + ': API ' + (apiReady ? 'ready' : apiDetail) + '; Pages config ' + (o.skipPages ? 'skipped' : pagesReady ? 'ready' : pagesDetail) + '; ' + Math.ceil(Math.max(0, deadline - now) / 1000) + 's left');
    }
    await sleep(Math.min(2000, Math.max(0, deadline - Date.now())));
  }
  if (!apiReady) fail('API ready: GET /healthz returned 200', started, 'not ready after ' + o.waitSeconds + 's (attempts ' + attempts + '); last: ' + apiDetail + '; URL ' + o.apiUrl + '/healthz');
  if (!o.skipPages && !pagesReady) fail('Pages config ready: config.js apiBaseUrl matches the API origin', started, 'not ready after ' + o.waitSeconds + 's (attempts ' + attempts + '); last: ' + pagesDetail);
  return apiReady && pagesReady;
}

function playwrightFromModule(mod) {
  if (mod && mod.chromium) return mod.chromium;
  if (mod && mod.default && mod.default.chromium) return mod.default.chromium;
  return null;
}
async function loadPlaywright() {
  const req = createRequire(import.meta.url);
  const notes = [];
  const overrideRaw = (process.env.PLAYWRIGHT_MODULE || '').trim();
  if (overrideRaw) {
    const override = overrideRaw.startsWith('.') ? resolve(process.cwd(), overrideRaw) : overrideRaw;
    try {
      const candidate = playwrightFromModule(await import(isAbsolute(override) ? pathToFileURL(override).href : override));
      if (candidate) return candidate;
      notes.push('import: no chromium export');
    } catch (error) { notes.push('import: ' + oneLine(error && error.message ? error.message : error).slice(0, 160)); }
    try {
      const candidate = playwrightFromModule(req(override));
      if (candidate) return candidate;
      notes.push('require: no chromium export');
    } catch (error) { notes.push('require: ' + oneLine(error && error.message ? error.message : error).slice(0, 160)); }
    throw new Error('Could not load Playwright from PLAYWRIGHT_MODULE=' + override + ' (' + notes.join('; ') + ').');
  }
  try {
    const candidate = playwrightFromModule(await import('playwright'));
    if (candidate) return candidate;
    notes.push("import('playwright'): no chromium export");
  } catch (error) {
    notes.push("import('playwright'): " + oneLine(error && error.message ? error.message : error).slice(0, 120));
  }
  try {
    const candidate = playwrightFromModule(req(GLOBAL_PLAYWRIGHT));
    if (candidate) return candidate;
    notes.push('global path: no chromium export');
  } catch (error) {
    notes.push('global path: ' + oneLine(error && error.message ? error.message : error).slice(0, 120));
  }
  throw new Error("Playwright module not found. Tried import('playwright') and " + GLOBAL_PLAYWRIGHT + '. Set PLAYWRIGHT_MODULE to a Playwright install path and run again. ' + notes.join(' | ').slice(0, 400));
}

function watchPage(page, apiOrigin, ignoreAuthChallenges) {
  const monitor = { pageErrors: [], apiFailures: [] };
  page.on('pageerror', (error) => monitor.pageErrors.push(shortErrorMessage(error)));
  page.on('crash', () => monitor.pageErrors.push('page crashed'));
  const parse = (rawUrl) => { try { return new URL(rawUrl); } catch { return null; } };
  page.on('requestfailed', (req) => {
    const url = parse(req.url());
    if (!url || url.origin !== apiOrigin || !url.pathname.startsWith('/api/')) return;
    monitor.apiFailures.push(req.method() + ' ' + url.pathname + ' failed: ' + (req.failure() ? req.failure().errorText : 'unknown'));
  });
  page.on('response', (res) => {
    const url = parse(res.url());
    if (!url || url.origin !== apiOrigin || !url.pathname.startsWith('/api/')) return;
    if (ignoreAuthChallenges && res.status() === 401) return;
    if (res.status() >= 400) monitor.apiFailures.push(res.request().method() + ' ' + url.pathname + ' -> HTTP ' + res.status());
  });
  return monitor;
}

function slug(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) || 'shot';
}
async function saveShot(page, label) {
  if (!options.screenshots || !page || page.isClosed()) return;
  const started = Date.now();
  try {
    mkdirSync(options.screenshots, { recursive: true });
    const file = join(options.screenshots, RUN_STAMP + '-' + slug(label) + '.png');
    await page.screenshot({ path: file, fullPage: false, timeout: Math.min(options.timeoutMs, 15000) });
    info('Screenshot: ' + file);
  } catch (error) {
    warn('Screenshot ' + label, started, shortErrorMessage(error));
  }
}
async function describeFailure(error, page) {
  let text = shortErrorMessage(error);
  if (page) {
    let url = '';
    try { url = page.url(); } catch { /* ignore */ }
    let title = '';
    try { title = await withTimeout(page.title(), 1200); } catch { title = ''; }
    text += ' | page: ' + (url || '(unknown)') + ' | title: ' + (oneLine(title) || '(empty)');
  }
  return text.slice(0, 1500);
}
async function check(name, fn, page, shotLabel) {
  const target = page || activePage;
  const started = Date.now();
  try {
    const detail = await fn();
    pass(name, started, typeof detail === 'string' ? detail : '');
    return true;
  } catch (error) {
    fail(name, started, await describeFailure(error, target));
    if (target && options.screenshots) await saveShot(target, 'fail-' + (shotLabel || name));
    return false;
  }
}
async function waitForText(locator, pattern, timeoutMs, what) {
  const started = Date.now();
  let last = '';
  let lastError = '';
  while (Date.now() - started < timeoutMs) {
    try {
      last = ((await locator.textContent({ timeout: Math.min(1000, timeoutMs) })) || '').trim();
      if (pattern.test(last)) return last;
    } catch (error) {
      lastError = shortErrorMessage(error);
    }
    await sleep(120);
  }
  throw new Error(what + ' did not match ' + String(pattern) + ' within ' + timeoutMs + 'ms (last text: ' + JSON.stringify(last.slice(0, 160)) + (lastError ? '; last error: ' + lastError.slice(0, 140) : '') + ')');
}
async function waitForCount(locator, expected, timeoutMs, what) {
  const started = Date.now();
  let last = -1;
  while (Date.now() - started < timeoutMs) {
    try { last = await locator.count(); } catch { last = -1; }
    if (last === expected) return last;
    await sleep(150);
  }
  throw new Error(what + ': expected ' + expected + ' elements, saw ' + last + ' within ' + timeoutMs + 'ms');
}
async function waitForTitle(page, expected, timeoutMs) {
  const started = Date.now();
  let last = '';
  while (Date.now() - started < timeoutMs) {
    try { last = await withTimeout(page.title(), 1000); } catch { last = ''; }
    if (last === expected) return last;
    await sleep(120);
  }
  throw new Error('document title did not become ' + JSON.stringify(expected) + ' (last: ' + JSON.stringify(last) + ')');
}

async function runStorefront(browser) {
  console.log('');
  console.log('== Storefront on GitHub Pages ==');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  context.setDefaultTimeout(options.timeoutMs);
  const page = await context.newPage();
  activePage = page;
  page.setDefaultNavigationTimeout(options.timeoutMs);
  const monitor = watchPage(page, options.apiOrigin, false);
  const email = 'qa+aws-browser-' + Date.now() + '@example.com';
  let selected = null;
  try {
    const loaded = await check('Storefront loads 10 product cards including known catalog names', async () => {
      let response;
      try { response = await page.goto(options.pagesUrl, { waitUntil: 'domcontentloaded' }); }
      catch (error) { throw new Error('navigation to ' + options.pagesUrl + ' failed: ' + shortErrorMessage(error)); }
      if (response && !response.ok()) throw new Error('navigation to ' + options.pagesUrl + ' returned HTTP ' + response.status());
      await page.locator('#collection-title').waitFor({ state: 'visible', timeout: options.timeoutMs });
      const cards = page.locator('article.product-card[data-product-id]');
      try {
        await waitForCount(cards, 10, options.timeoutMs, 'product cards');
      } catch (error) {
        const gridError = await page.locator('#grid-error:not([hidden])').innerText({ timeout: 500 }).catch(() => '');
        throw new Error(shortErrorMessage(error) + (gridError ? '; storefront error: ' + oneLine(gridError).slice(0, 250) : ''));
      }
      const names = (await cards.locator('.product-name').allInnerTexts()).map((n) => n.trim());
      const missing = ['Studio Headphones', 'Braided USB-C Cable'].filter((n) => !names.includes(n));
      if (missing.length) throw new Error('known product names missing: ' + missing.join(', ') + '; saw: ' + names.join(', '));
      return names.length + ' product cards; known names present: Studio Headphones, Braided USB-C Cable';
    });
    if (!loaded) { info('Storefront checks skipped: the catalog did not load.'); return; }
    await saveShot(page, 'storefront-catalog');
    await check('Ops link targets the API origin /ops/', async () => {
      const nav = page.locator('nav.topnav');
      if ((await nav.count()) !== 1) throw new Error('primary nav was not found (nav.topnav)');
      const link = nav.getByRole('link', { name: 'Ops', exact: true });
      if ((await link.count()) !== 1) throw new Error('expected one Ops link in the primary nav, found ' + (await link.count()));
      const href = await link.getAttribute('href');
      if (!href) throw new Error('Ops link has no href');
      const expected = new URL(options.apiUrl + '/ops/');
      let actual;
      try { actual = new URL(href, options.pagesUrl); } catch { throw new Error('Ops link href is not a valid URL: ' + JSON.stringify(href)); }
      if (actual.origin !== expected.origin || actual.pathname !== expected.pathname) {
        throw new Error('Ops link href is ' + JSON.stringify(href) + ', expected ' + options.apiUrl + '/ops/ (redeploy Pages with API_BASE_URL=' + options.apiUrl + ')');
      }
      const footer = page.getByRole('link', { name: 'Operations dashboard', exact: true });
      if ((await footer.count()) > 0) {
        const footerHref = await footer.first().getAttribute('href');
        let footerUrl = null;
        try { footerUrl = footerHref ? new URL(footerHref, options.pagesUrl) : null; } catch { footerUrl = null; }
        if (!footerUrl || footerUrl.origin !== expected.origin || footerUrl.pathname !== expected.pathname) {
          throw new Error('footer Operations dashboard href is ' + JSON.stringify(footerHref) + ', expected ' + options.apiUrl + '/ops/');
        }
      }
      return 'href=' + href;
    });
    if (options.skipCheckout) {
      info('Checkout skipped (--skip-checkout); no order was placed.');
    } else {
      const added = await check('Add an in-stock product to cart', async () => {
        const cards = page.locator('article.product-card[data-product-id]');
        const count = await cards.count();
        const choices = [];
        for (let i = 0; i < count; i += 1) {
          const card = cards.nth(i);
          const button = card.locator('button[data-action="add"]');
          if (!(await button.isEnabled().catch(() => false))) continue;
          const name = (await card.locator('.product-name').innerText()).trim();
          const badge = (await card.locator('.stock-badge').innerText().catch(() => '')).trim();
          const low = /Only (\d+) left/i.exec(badge);
          choices.push({ name: name, badge: badge, low: low ? Number(low[1]) : null, button: button });
        }
        if (choices.length === 0) throw new Error('no in-stock product: every Add to cart button is disabled');
        const pick = choices.find((c) => c.badge === 'In stock') || choices.find((c) => (c.low || 0) >= 2) || choices[0];
        selected = pick;
        await pick.button.click();
        await waitForText(page.locator('#cart-count'), /^1$/, options.timeoutMs, 'cart count after add');
        return 'added ' + pick.name + ' (' + (pick.badge || 'stock badge missing') + '); cart count 1';
      });
      let cartOpen = false;
      if (added) {
        cartOpen = await check('Open cart with the selected line item', async () => {
          const toggle = page.getByRole('button', { name: /^Open cart, 1 item$/ });
          await toggle.click();
          await page.getByRole('heading', { name: 'Order summary', exact: true }).waitFor({ state: 'visible', timeout: options.timeoutMs });
          const item = page.locator('.cart-item').filter({ hasText: selected.name }).first();
          if ((await item.count()) !== 1) throw new Error('cart has no line item for ' + selected.name);
          const text = oneLine(await item.innerText());
          if (!text.includes(selected.name)) throw new Error('cart line item does not name ' + selected.name);
          return 'opened cart; line item: ' + selected.name;
        });
      }
      if (cartOpen && (selected.badge === 'In stock' || (selected.low || 0) >= 2)) {
        await check('Increment cart quantity', async () => {
          const item = page.locator('.cart-item').filter({ hasText: selected.name }).first();
          const inc = item.locator('button[data-action="increment"]');
          if (!(await inc.isEnabled())) throw new Error('increment button is disabled for ' + selected.name);
          await inc.click();
          await waitForText(item.locator('.stepper-qty'), /^2$/, options.timeoutMs, 'cart line quantity after increment');
          await waitForText(page.locator('#cart-count'), /^2$/, options.timeoutMs, 'cart count after increment');
          return 'quantity 2 for ' + selected.name;
        });
      } else if (cartOpen) {
        info('Quantity increment skipped: ' + selected.name + ' has "' + selected.badge + '", so one unit is ordered.');
      }
      if (cartOpen) {
        const emailOk = await check('Enter a valid checkout email', async () => {
          const input = page.getByLabel(/Email address/i);
          if ((await input.count()) !== 1) throw new Error('email input not found by label "Email address"');
          await input.fill(email);
          const value = await input.inputValue();
          if (value !== email) throw new Error('email input value did not stick');
          return 'email=' + email;
        });
        if (emailOk) {
          const receiptShown = await check('Submit checkout and wait for the receipt dialog', async () => {
            const button = page.locator('#checkout-button');
            await button.waitFor({ state: 'visible', timeout: options.timeoutMs });
            if (!(await button.isEnabled())) throw new Error('checkout button is disabled (label: ' + oneLine(await button.innerText()) + ')');
            await button.click();
            const dialog = page.locator('#receipt-dialog');
            const errorBox = page.locator('#checkout-error');
            const started = Date.now();
            let checkoutError = '';
            while (Date.now() - started < options.timeoutMs) {
              if (await dialog.isVisible().catch(() => false)) break;
              if (await errorBox.isVisible().catch(() => false)) {
                checkoutError = oneLine(await errorBox.innerText().catch(() => ''));
                if (checkoutError) break;
              }
              await sleep(150);
            }
            if (!(await dialog.isVisible().catch(() => false))) {
              throw new Error(checkoutError ? 'checkout showed an error instead of a receipt: ' + checkoutError.slice(0, 300) : 'no receipt dialog and no checkout error after ' + options.timeoutMs + 'ms');
            }
            const orderId = await waitForText(page.locator('#receipt-id'), /\S+/, options.timeoutMs, 'receipt order id');
            return 'receipt dialog open; order id ' + orderId;
          });
          if (receiptShown) {
            await check('Receipt reports Paid, order id and mock_ payment reference', async () => {
              const status = oneLine(await page.locator('#receipt-status').innerText());
              const orderId = oneLine(await page.locator('#receipt-id').innerText());
              const reference = oneLine(await page.locator('#receipt-payment-ref').innerText());
              const receiptEmail = oneLine(await page.locator('#receipt-email').innerText()).toLowerCase();
              const problems = [];
              if (status.toLowerCase() !== 'paid') problems.push('status is ' + JSON.stringify(status) + ', expected Paid');
              if (!orderId || orderId.length < 6) problems.push('order id is missing or too short: ' + JSON.stringify(orderId));
              if (!reference.startsWith('mock_')) problems.push('payment reference ' + JSON.stringify(reference) + ' does not start with mock_');
              if (receiptEmail !== email.toLowerCase()) problems.push('receipt email is ' + JSON.stringify(receiptEmail) + ', expected ' + email);
              const dialogText = await page.locator('#receipt-dialog').innerText();
              if (!dialogText.includes(selected.name)) problems.push('receipt does not list ' + selected.name);
              if (problems.length) throw new Error(problems.join('; '));
              return 'status=' + status + ', orderId=' + orderId + ', paymentReference=' + reference + ', email=' + email;
            });
            await saveShot(page, 'storefront-receipt');
            await check('Continue shopping closes the receipt and empties the cart', async () => {
              await page.getByRole('button', { name: 'Continue shopping', exact: true }).click();
              await page.locator('#receipt-dialog').waitFor({ state: 'hidden', timeout: options.timeoutMs });
              const emptyTitle = page.locator('.cart-empty-title');
              await emptyTitle.waitFor({ state: 'visible', timeout: options.timeoutMs });
              const emptyText = oneLine(await emptyTitle.innerText());
              if (!/quiet/i.test(emptyText)) throw new Error('unexpected empty-cart text: ' + JSON.stringify(emptyText));
              if (!(await page.locator('#cart-count').evaluate((el) => el.hidden).catch(() => true))) throw new Error('cart count badge is still visible after checkout');
              return 'dialog closed; cart empty ("' + emptyText + '")';
            });
          }
        }
      }
    }
  } catch (error) {
    fail('Storefront test error', Date.now(), await describeFailure(error, page));
  } finally {
    await check('No storefront page errors', async () => {
      const unique = [...new Set(monitor.pageErrors)];
      if (unique.length) throw new Error(unique.slice(0, 5).join(' | '));
      return '0 page errors';
    }, page, 'storefront-page-errors');
    await check('No failed storefront /api requests', async () => {
      const unique = [...new Set(monitor.apiFailures)];
      if (unique.length) throw new Error(unique.slice(0, 6).join(' | '));
      return '0 failed /api requests';
    }, page, 'storefront-api-requests');
    await context.close().catch(() => undefined);
    activePage = null;
  }
}

async function runAuthBoundary() {
  const url = options.apiUrl + '/api/ops/overview';
  let unauth = null;
  await check('Auth boundary: unauthenticated /api/ops/overview returns 401', async () => {
    const res = await request(url, { headers: { Accept: 'application/json' }, timeoutMs: 15000 });
    if (res.status === 0) throw new Error('request to ' + url + ' failed: ' + res.error);
    unauth = res;
    if (res.status !== 401) throw new Error('GET ' + url + ' without credentials returned HTTP ' + res.status + ', expected 401');
    return 'no credentials -> HTTP 401';
  });
  if (unauth && unauth.status === 401) {
    await check('Auth boundary: 401 response advertises Basic realm "Northstar Ops"', async () => {
      const header = unauth.headers.get('www-authenticate') || '';
      if (!/^Basic\b/i.test(header)) throw new Error('WWW-Authenticate is ' + JSON.stringify(header) + ', expected a Basic challenge');
      if (!/Northstar Ops/i.test(header)) throw new Error('WWW-Authenticate does not name realm "Northstar Ops": ' + JSON.stringify(header));
      return 'WWW-Authenticate: ' + header;
    });
  }
  let withCredsOk = false;
  await check('Auth boundary: authenticated /api/ops/overview returns 200', async () => {
    const res = await request(url, { headers: { Accept: 'application/json', Authorization: basicAuth(options.user, options.password) }, timeoutMs: 20000 });
    if (res.status === 0) throw new Error('request to ' + url + ' failed: ' + res.error);
    if (res.status === 401) throw new Error('GET /api/ops/overview with credentials returned HTTP 401; credentials were rejected (check --auth-file or OPS_AUTH_USER/OPS_AUTH_PASSWORD)');
    if (res.status !== 200) throw new Error('GET /api/ops/overview with credentials returned HTTP ' + res.status + ', expected 200');
    const body = parseJson(res.text);
    if (!body || typeof body !== 'object') throw new Error('authenticated /api/ops/overview returned HTTP 200 but the body is not JSON');
    withCredsOk = true;
    return 'credentials accepted -> HTTP 200, JSON overview';
  });
  return withCredsOk;
}

async function runOps(browser) {
  console.log('');
  console.log('== Ops auth boundary ==');
  const credentialsWork = await runAuthBoundary();
  if (!credentialsWork) {
    info('Ops dashboard checks skipped: the authenticated /api/ops/overview probe did not return 200.');
    return;
  }
  console.log('');
  console.log('== Ops dashboard ==');
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    httpCredentials: { username: options.user, password: options.password, origin: options.apiOrigin },
  });
  context.setDefaultTimeout(options.timeoutMs);
  const page = await context.newPage();
  activePage = page;
  page.setDefaultNavigationTimeout(options.timeoutMs);
  const monitor = watchPage(page, options.apiOrigin, true);
  const opsUrl = options.apiUrl + '/ops/';
  const visible = {};
  try {
    const loaded = await check('Ops dashboard loads with document title and h1 Northstar Ops', async () => {
      let response;
      try { response = await page.goto(opsUrl, { waitUntil: 'domcontentloaded' }); }
      catch (error) { throw new Error('navigation to ' + opsUrl + ' failed: ' + shortErrorMessage(error)); }
      try {
        await page.getByRole('heading', { level: 1, name: 'Northstar Ops', exact: true }).waitFor({ state: 'visible', timeout: options.timeoutMs });
        await waitForTitle(page, 'Northstar Ops', options.timeoutMs);
      } catch (error) {
        const status = response ? response.status() : null;
        if (status === 401 || status === 403) throw new Error('Ops dashboard returned HTTP ' + status + '; HAProxy rejected the ops credentials. Check --auth-file or OPS_AUTH_USER/OPS_AUTH_PASSWORD.');
        const bodyText = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '');
        throw new Error(shortErrorMessage(error) + ' (HTTP ' + (status == null ? 'n/a' : status) + '; body: ' + (oneLine(bodyText).slice(0, 200) || '(empty)') + ')');
      }
      const title = await page.title();
      const h1 = oneLine(await page.locator('h1#ops-title').innerText());
      if (title !== 'Northstar Ops') throw new Error('document title is ' + JSON.stringify(title) + ', expected "Northstar Ops"');
      if (h1 !== 'Northstar Ops') throw new Error('main h1 is ' + JSON.stringify(h1) + ', expected "Northstar Ops"');
      if (!(await page.locator('main#ops-main').isVisible())) throw new Error('main#ops-main is not visible');
      return 'title="Northstar Ops", h1="Northstar Ops", main visible';
    });
    if (!loaded) { info('Remaining ops checks skipped: the dashboard did not load.'); return; }
    const liveOk = await check('Header status reaches Live', async () => {
      const label = page.locator('.ops-topbar .ops-status-label');
      const started = Date.now();
      let last = '';
      while (Date.now() - started < options.timeoutMs) {
        last = oneLine(await label.textContent({ timeout: 1000 }).catch(() => ''));
        if (last === 'Live') {
          const updated = oneLine(await page.locator('.ops-topbar .ops-status-time').textContent({ timeout: 1000 }).catch(() => ''));
          visible.live = 'Live, ' + updated;
          return 'Live (' + updated + ')';
        }
        if (last === 'Sign in required') break;
        await sleep(200);
      }
      const banners = (await page.locator('.ops-banner').allInnerTexts().catch(() => [])).map((t) => oneLine(t)).filter(Boolean).join(' | ');
      throw new Error('header status did not reach Live within ' + options.timeoutMs + 'ms (last: ' + JSON.stringify(last) + (banners ? '; banner: ' + banners.slice(0, 320) : '') + ')');
    });
    if (!liveOk) { info('Remaining ops checks skipped: the dashboard did not reach Live.'); return; }
    await check('KPI cards are present', async () => {
      const cards = page.locator('.ops-kpis .ops-kpi');
      const count = await cards.count();
      const labels = (await cards.locator('.ops-kpi-label').allTextContents()).map((t) => oneLine(t));
      const expected = ['Gateway RPS', 'Gateway 5xx', 'Gateway p95 latency', 'Service VPS', 'Running app pods', 'Replicas vs HPA desired'];
      const missing = expected.filter((label) => !labels.includes(label));
      if (count !== 6 || missing.length) throw new Error('expected 6 KPI cards including [' + expected.join(', ') + ']; found ' + count + ': [' + labels.join(', ') + ']');
      visible.kpis = labels.length;
      return '6 KPI cards: ' + labels.join(', ');
    });
    await check('Topology shows Workload cluster, node pools and service pool headings', async () => {
      const cluster = page.locator('.ops-cluster');
      await cluster.waitFor({ state: 'visible', timeout: options.timeoutMs });
      const clusterText = oneLine(await cluster.innerText());
      if (!clusterText.includes('Workload cluster')) throw new Error('"Workload cluster" heading is missing from the topology');
      const controlText = await page.locator('.ops-syscard--control-plane').innerText().catch(() => '');
      const platformText = await page.locator('.ops-syscard--platform').innerText().catch(() => '');
      if (!/Control-plane node/i.test(controlText)) throw new Error('control-plane node pool card is missing or lacks "Control-plane node" text');
      if (!/Platform node/i.test(platformText)) throw new Error('platform node pool card is missing or lacks "Platform node" text');
      const pools = (await page.locator('.ops-pool h4').allInnerTexts()).map((t) => oneLine(t));
      for (const service of ['gateway', 'inventory', 'payments']) {
        if (!pools.includes(service)) throw new Error('service pool heading "' + service + '" is missing (found: ' + (pools.join(', ') || 'none') + ')');
      }
      visible.pools = pools;
      return 'Workload cluster; control-plane and platform node pools; service pools: ' + pools.join(', ');
    });
    await check('Topology shows HPA target 60% and at least one Ready VPS node with CPU', async () => {
      const pools = page.locator('.ops-pool');
      const poolCount = await pools.count();
      const targetPools = [];
      for (let i = 0; i < poolCount; i += 1) {
        const pool = pools.nth(i);
        const text = await pool.innerText();
        if (/target\s+60%/.test(text)) targetPools.push(oneLine(await pool.locator('h4').innerText().catch(() => 'pool ' + i)));
      }
      if (targetPools.length === 0) {
        const hpaTexts = (await page.locator('.ops-hpa').allInnerTexts().catch(() => [])).join(' ');
        const targets = [...new Set(hpaTexts.match(/target\s+\d+%/g) || [])];
        throw new Error('no service pool shows HPA "target 60%" (targets seen: ' + (targets.join(', ') || 'none') + ')');
      }
      const nodes = page.locator('.ops-node, .ops-sysnode');
      const nodeCount = await nodes.count();
      const readyNodes = [];
      for (let i = 0; i < nodeCount; i += 1) {
        const card = nodes.nth(i);
        const text = await card.innerText();
        if (text.includes('VPS') && text.includes('Ready') && text.includes('CPU')) {
          const name = oneLine(await card.locator('.ops-node-name').first().innerText().catch(() => 'node ' + i));
          readyNodes.push(name);
        }
      }
      visible.vps = readyNodes.length;
      visible.hpaTarget60 = targetPools.length;
      if (readyNodes.length === 0) throw new Error('no VPS node card shows VPS, Ready and CPU (inspected ' + nodeCount + ' node cards)');
      return 'HPA target 60% on ' + targetPools.join(', ') + '; ' + readyNodes.length + ' Ready VPS node card(s) with CPU (' + readyNodes.slice(0, 4).join(', ') + ')';
    });
    await check('Topology shows the HPA min 2 / max 4 baseline', async () => {
      const pools = page.locator('.ops-pool');
      const poolCount = await pools.count();
      if (poolCount === 0) throw new Error('no service pools found');
      const checked = [];
      for (let i = 0; i < poolCount; i += 1) {
        const pool = pools.nth(i);
        if ((await pool.locator('.ops-hpa:not(.ops-hpa--empty)').count()) === 0) continue;
        const service = oneLine(await pool.locator('h4').innerText().catch(() => 'pool ' + i));
        const cells = (await pool.locator('.ops-hpa-cell-sub').allInnerTexts().catch(() => [])).map((text) => oneLine(text));
        const replicas = cells.find((text) => /current\s*→\s*desired/i.test(text)) || cells[0] || '';
        if (!/min\s+2\b/i.test(replicas) || !/max\s+4\b/i.test(replicas)) {
          throw new Error(service + ' HPA replica readout does not show min 2 / max 4: ' + JSON.stringify(replicas));
        }
        checked.push(service);
      }
      if (checked.length === 0) throw new Error('no HPA replica readouts found to verify min 2 / max 4');
      visible.hpaMin2 = checked.length;
      return 'HPA readouts show min 2 / max 4 on ' + checked.join(', ');
    });
    await check('Topology states the 2-pods-per-VPS model and HPA averaging rule', async () => {
      const hint = oneLine(await page.locator('.ops-cluster-hint').innerText().catch(() => ''));
      if (!/up to 2 app pods per VPS/i.test(hint)) {
        throw new Error('cluster hint does not state "up to 2 app pods per VPS" (got: ' + JSON.stringify(hint) + ')');
      }
      const pools = page.locator('.ops-pool');
      const poolCount = await pools.count();
      if (poolCount === 0) throw new Error('no service pools found');
      let notes = 0;
      let nodesChecked = 0;
      let podsChecked = 0;
      for (let i = 0; i < poolCount; i += 1) {
        const pool = pools.nth(i);
        const service = oneLine(await pool.locator('h4').innerText().catch(() => 'pool ' + i));
        const sub = oneLine(await pool.locator('.ops-pool-sub').innerText().catch(() => ''));
        if (!/up to 2 app pods per VPS/i.test(sub)) {
          throw new Error(service + ' pool header does not state "up to 2 app pods per VPS" (got: ' + JSON.stringify(sub) + ')');
        }
        const policy = oneLine(await pool.locator('.ops-pool-policy').innerText().catch(() => ''));
        if (policy !== 'up to 2 pods / VPS') {
          throw new Error(service + ' pool footer policy is ' + JSON.stringify(policy) + ', expected "up to 2 pods / VPS"');
        }
        if ((await pool.locator('.ops-hpa:not(.ops-hpa--empty)').count()) > 0) {
          notes += 1;
          const note = oneLine(await pool.locator('.ops-hpa-note').first().innerText().catch(() => ''));
          if (!/mean of each pod.s CPU usage divided by its CPU request/i.test(note)) {
            throw new Error(service + ' HPA note does not explain the averaging formula: ' + JSON.stringify(note.slice(0, 240)));
          }
          if (!/750m per pod/i.test(note)) {
            throw new Error(service + ' HPA note does not state the 750m pod CPU request: ' + JSON.stringify(note.slice(0, 240)));
          }
          if (!/\btwo baseline replicas\b/i.test(note)) {
            throw new Error(service + ' HPA note does not state the 2-replica baseline: ' + JSON.stringify(note.slice(0, 240)));
          }
          if (/1 to 2 replica/i.test(note)) {
            throw new Error(service + ' HPA note still describes a 1 to 2 replica increase: ' + JSON.stringify(note.slice(0, 240)));
          }
          if (!/3rd replica \(Pending\) triggers a new VPS/i.test(note)) {
            throw new Error(service + ' HPA note does not describe the 3rd replica Pending -> new VPS behavior: ' + JSON.stringify(note.slice(0, 240)));
          }
          if (!/max 4 replicas = 2 VPS/i.test(note)) {
            throw new Error(service + ' HPA note does not state "max 4 replicas = 2 VPS": ' + JSON.stringify(note.slice(0, 240)));
          }
          const rows = pool.locator('.ops-pod-usage-row');
          const rowCount = await rows.count();
          for (let r = 0; r < rowCount; r += 1) {
            const row = oneLine(await rows.nth(r).innerText());
            if (row.includes('CPU') && !row.includes('/ 750m')) {
              throw new Error(service + ' pod usage row does not show a 750m CPU request: ' + JSON.stringify(row.slice(0, 180)));
            }
          }
        }
        const cards = pool.locator('.ops-node');
        const cardCount = await cards.count();
        for (let j = 0; j < cardCount; j += 1) {
          const card = cards.nth(j);
          nodesChecked += 1;
          const nodeName = oneLine(await card.locator('.ops-node-name').first().innerText().catch(() => 'node ' + j));
          const chips = await card.locator('.ops-pod').count();
          podsChecked += chips;
          if (chips > 2) throw new Error(nodeName + ' shows ' + chips + ' app pods, expected at most 2 per VPS');
          if (chips > 0) {
            const label = oneLine(await card.locator('.ops-node-pods > .ops-node-pods-label').first().innerText().catch(() => ''));
            // innerText reflects CSS text-transform: uppercase on the node label, so match case-insensitively.
            const shown = /^App pods\s+(\d+)$/i.exec(label);
            if (!shown) throw new Error(nodeName + ' app pod label is ' + JSON.stringify(label));
            if (Number(shown[1]) !== chips) throw new Error(nodeName + ' label says ' + shown[1] + ' app pods but renders ' + chips);
          }
        }
      }
      if (notes === 0) throw new Error('no service pool shows the HPA averaging note');
      return 'Up to 2 app pods per VPS on ' + poolCount + ' pool headers; ' + notes + ' HPA averaging note(s) with 750m requests and the 2-replica baseline; ' + nodesChecked + ' VPS node card(s), ' + podsChecked + ' app pod chip(s), none above 2 per VPS';
    });
    await check('Service metrics shows 7 chart panels with Prometheus live', async () => {
      const section = page.locator('.ops-metrics');
      await section.scrollIntoViewIfNeeded().catch(() => undefined);
      const heading = section.getByRole('heading', { name: 'Service metrics', exact: true });
      if ((await heading.count()) !== 1) throw new Error('Service metrics heading is missing');
      const pill = section.locator('.ops-prom-pill');
      const started = Date.now();
      let pillText = '';
      let chartCount = 0;
      while (Date.now() - started < options.timeoutMs) {
        pillText = oneLine(await pill.textContent({ timeout: 1000 }).catch(() => ''));
        chartCount = await section.locator('figure.ops-chart').count();
        if (chartCount === 7 && pillText === 'Prometheus live') break;
        if (pillText === 'Prometheus unavailable' || pillText === 'Prometheus stale') break;
        await sleep(250);
      }
      if (pillText === 'Prometheus unavailable') {
        const reason = oneLine(await section.locator('.ops-metrics-state-reason').innerText().catch(() => '')) || 'no reason reported';
        throw new Error('Prometheus metrics unavailable: ' + reason + '. Check Prometheus (PROMETHEUS_URL and the prometheus pod/service) before rerunning.');
      }
      if (pillText === 'Prometheus stale') throw new Error('Prometheus metrics are stale: the last refresh failed. Check Prometheus (PROMETHEUS_URL and the prometheus pod/service) before rerunning.');
      if (chartCount !== 7) throw new Error('expected 7 chart panels, found ' + chartCount + ' (pill: ' + JSON.stringify(pillText) + ') after ' + options.timeoutMs + 'ms. Check Prometheus reachability.');
      if (pillText !== 'Prometheus live') throw new Error('chart panels are present but the Prometheus pill is ' + JSON.stringify(pillText) + ', expected "Prometheus live". Check Prometheus reachability.');
      const titles = (await section.locator('figure.ops-chart h3').allInnerTexts()).map((t) => oneLine(t)).filter(Boolean);
      visible.charts = titles.length;
      return '7 chart panels; Prometheus live: ' + titles.join(', ');
    });
    await check('Autoscaling activity and Pod logs panels are present', async () => {
      const activity = page.locator('.ops-activity');
      const logs = page.locator('.ops-logs');
      await activity.waitFor({ state: 'visible', timeout: options.timeoutMs });
      await logs.waitFor({ state: 'visible', timeout: options.timeoutMs });
      const activityTitle = oneLine(await page.locator('#ops-activity-title').innerText());
      const logsTitle = oneLine(await page.locator('#ops-logs-title').innerText());
      if (activityTitle !== 'Autoscaling activity') throw new Error('autoscaling panel title is ' + JSON.stringify(activityTitle));
      if (logsTitle !== 'Pod logs') throw new Error('logs panel title is ' + JSON.stringify(logsTitle));
      const autoscaleState = oneLine(await page.locator('.ops-autoscale-title').innerText().catch(() => ''));
      const tabs = (await page.locator('.ops-log-tabs [role="tab"]').allInnerTexts()).map((t) => oneLine(t));
      if (tabs.length !== 3) throw new Error('expected 3 log service tabs, found ' + tabs.length + ': [' + tabs.join(', ') + ']');
      visible.activity = autoscaleState;
      visible.logTabs = tabs;
      return 'Autoscaling activity (state: ' + (autoscaleState || 'unknown') + '); Pod logs tabs: ' + tabs.join(', ');
    });
    await check('Gateway logs show at least one line or an explicit UI state', async () => {
      const tab = page.getByRole('tab', { name: 'gateway', exact: true });
      if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click();
      const panel = page.locator('#ops-log-panel');
      await panel.waitFor({ state: 'visible', timeout: options.timeoutMs });
      const maxWait = Math.min(Math.max(options.timeoutMs, 5000), 15000);
      const started = Date.now();
      let lines = 0;
      let stateText = '';
      let stateClass = '';
      while (Date.now() - started < maxWait) {
        lines = await panel.locator('.ops-log-line').count();
        if (lines > 0) break;
        const state = panel.locator('.ops-log-state');
        if ((await state.count()) > 0) {
          stateText = oneLine(await state.first().innerText().catch(() => ''));
          stateClass = (await state.first().getAttribute('class').catch(() => '')) || '';
          if (stateText && !stateClass.includes('--loading')) break;
        }
        await sleep(250);
      }
      if (lines > 0) {
        visible.logs = lines + ' gateway line(s)';
        return lines + ' gateway log line(s)';
      }
      if (stateText) {
        visible.logs = 'no lines; state: ' + stateText.slice(0, 160);
        if (stateClass.includes('--error')) warn('Gateway logs show an error state', Date.now(), stateText.slice(0, 300));
        else if (stateClass.includes('--loading')) warn('Gateway logs still loading after ' + maxWait + 'ms', Date.now(), stateText.slice(0, 200));
        return 'no lines yet; explicit UI state (waited ' + fmtDuration(Date.now() - started) + '): ' + stateText.slice(0, 220);
      }
      throw new Error('gateway logs panel stayed blank for ' + maxWait + 'ms (no log lines and no loading/error state)');
    });
    await check('No "Sign in required" banner is present', async () => {
      const authBanner = await page.locator('.ops-banner--auth').count();
      const mentions = await page.getByText('Sign in required', { exact: false }).count();
      if (authBanner !== 0 || mentions !== 0) throw new Error('auth-required UI is visible (auth banners: ' + authBanner + ', "Sign in required" matches: ' + mentions + ')');
      return 'no auth banner or "Sign in required" text';
    });
  } catch (error) {
    fail('Ops dashboard test error', Date.now(), await describeFailure(error, page));
  } finally {
    await check('No ops page errors', async () => {
      const unique = [...new Set(monitor.pageErrors)];
      if (unique.length) throw new Error(unique.slice(0, 5).join(' | '));
      return '0 page errors';
    }, page, 'ops-page-errors');
    const uniqueApi = [...new Set(monitor.apiFailures)];
    if (uniqueApi.length) warn('Ops /api request failures', Date.now(), uniqueApi.slice(0, 6).join(' | '));
    else pass('No failed ops /api requests', Date.now(), '0 failed /api requests');
    info('Ops visible state: ' + JSON.stringify(visible));
    await saveShot(page, 'ops-dashboard');
    await context.close().catch(() => undefined);
    activePage = null;
  }
}

function finish() {
  const total = counts.PASS + counts.FAIL + counts.WARN;
  console.log('');
  console.log('Summary: ' + counts.PASS + ' passed, ' + counts.FAIL + ' failed, ' + counts.WARN + ' warning' + (counts.WARN === 1 ? '' : 's') + ' (' + total + ' check lines, ' + fmtDuration(Date.now() - RUN_STARTED) + ').');
  if (counts.FAIL === 0) {
    console.log('[PASS] AWS browser acceptance passed in ' + fmtDuration(Date.now() - RUN_STARTED) + '.');
    return 0;
  }
  console.log('[FAIL] AWS browser acceptance failed: ' + counts.FAIL + ' check' + (counts.FAIL === 1 ? '' : 's') + ' failed in ' + fmtDuration(Date.now() - RUN_STARTED) + '.');
  return 1;
}

async function main() {
  let raw;
  try { raw = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error('Error: ' + shortErrorMessage(error)); console.error('Run with --help for usage.'); return 2; }
  if (raw.help) { console.log(HELP); return 0; }
  try { options = buildOptions(raw); }
  catch (error) { console.error('Error: ' + shortErrorMessage(error)); return 2; }
  try { chromium = await loadPlaywright(); }
  catch (error) { console.error('[ERROR] Playwright unavailable: ' + shortErrorMessage(error)); return 2; }
  printConfig();
  const ready = await waitForReadiness(options);
  if (!ready) {
    info('Browser checks skipped: readiness did not complete within the wait budget.');
    return finish();
  }
  if (options.skipPages && options.skipOps) {
    info('Both browser suites are skipped by flags; nothing else to run.');
    return finish();
  }
  let browser = null;
  try {
    const launchStarted = Date.now();
    try { browser = await chromium.launch({ headless: !options.headed }); }
    catch (error) { fail('Launch Chromium', launchStarted, await describeFailure(error, null)); return finish(); }
    if (!options.skipPages) await runStorefront(browser);
    if (!options.skipOps) await runOps(browser);
  } catch (error) {
    fail('Unexpected browser test error', Date.now(), await describeFailure(error, null));
  } finally {
    if (browser) { try { await browser.close(); } catch { /* ignore */ } }
  }
  return finish();
}

main().then((code) => { process.exitCode = code; }, (error) => {
  console.error('[FAIL] Fatal: ' + shortErrorMessage(error));
  process.exitCode = 1;
});
