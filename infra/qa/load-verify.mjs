// Repeatable post-fix k6 load + HPA + NGF 5xx verification for the ecommerce showcase.
// Usage: node infra/qa/load-verify.mjs [--runs 3] [--checkout-rate 0]
// Requires: gateway port-forward on localhost:8080, Prometheus port-forward on :9090 (optional),
// kubectl context docker-desktop. Does not modify the cluster; only runs k6 and reads state/logs.
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = process.cwd();
const RUNS = Number(argValue('--runs') || 3);
const CHECKOUT_RATE = argValue('--checkout-rate') || '0';
const TAG = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function argValue(name) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; }
function localTime(d = new Date()) { return d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Manila', hour12: false }); }
function withTz(d, tz) { return d.toLocaleTimeString('en-GB', { timeZone: tz, hour12: false }); }
function kubectl(args, timeout = 30000) {
  return execFileSync('kubectl', args, { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function kubectlSafe(args) { try { return kubectl(args); } catch (e) { return ''; } }

async function sample() {
  try {
    const raw = kubectl(['-n', 'ecommerce', 'get', 'hpa,deploy,pods', '-o', 'json']);
    const list = JSON.parse(raw).items || [];
    const hpas = Object.fromEntries(list.filter((x) => x.kind === 'HorizontalPodAutoscaler').map((x) => [x.metadata.name, x]));
    const deps = Object.fromEntries(list.filter((x) => x.kind === 'Deployment').map((x) => [x.metadata.name, x]));
    const pods = list.filter((x) => x.kind === 'Pod');
    const hpaInfo = (h) => { const m = h?.status?.currentMetrics?.[0]?.resource?.current?.averageUtilization; return { current: h?.status?.currentReplicas ?? 0, desired: h?.status?.desiredReplicas ?? 0, cpu: m === undefined ? null : m }; };
    const gwPods = pods.filter((p) => p.metadata.labels?.['app.kubernetes.io/name'] === 'gateway');
    const invPods = pods.filter((p) => p.metadata.labels?.['app.kubernetes.io/name'] === 'inventory');
    return {
      gwHpa: hpaInfo(hpas['gateway-hpa']), invHpa: hpaInfo(hpas['inventory-hpa']),
      gwReady: deps.gateway?.status?.readyReplicas ?? 0, gwReplicas: deps.gateway?.status?.replicas ?? 0,
      invReady: deps.inventory?.status?.readyReplicas ?? 0, invReplicas: deps.inventory?.status?.replicas ?? 0,
      gwPods: gwPods.map((p) => p.metadata.name), invPods: invPods.map((p) => p.metadata.name),
      gwRestarts: gwPods.reduce((s, p) => s + (p.status?.containerStatuses?.[0]?.restartCount || 0), 0),
      invRestarts: invPods.reduce((s, p) => s + (p.status?.containerStatuses?.[0]?.restartCount || 0), 0),
    };
  } catch (e) { return { error: String(e).slice(0, 200) }; }
}
function isBaseline(s) { return !s.error && s.gwHpa.current === 1 && s.gwHpa.desired === 1 && s.invHpa.current === 1 && s.invHpa.desired === 1 && s.gwReady === 1 && s.invReady === 1 && s.gwPods.length === 1 && s.invPods.length === 1; }
function line(s) { return `${localTime()} gwHPA=${s.gwHpa.current}/${s.gwHpa.desired}/${s.gwHpa.cpu ?? '-'} invHPA=${s.invHpa.current}/${s.invHpa.desired}/${s.invHpa.cpu ?? '-'} gwReady=${s.gwReady}/${s.gwReplicas} invReady=${s.invReady}/${s.invReplicas} gwRestarts=${s.gwRestarts} invRestarts=${s.invRestarts}`; }

async function waitBaseline(timeoutMs, label) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    const s = await sample(); last = s;
    if (isBaseline(s)) return s;
    await sleep(3000);
  }
  console.log(`  WARN baseline not reached (${label}): ${last ? line(last) : 'no sample'}`);
  return last;
}

function parseK6(text) {
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const num = (re) => { const m = clean.match(re); return m ? Number(m[1]) : null; };
  const out = {
    httpReqFailedPct: num(/http_req_failed\s*\.+:\s*([\d.]+)%/),
    httpReqFailedCount: num(/http_req_failed\s*\.+:\s*[\d.]+%\s+(\d+) out of/),
    httpReqTotal: num(/http_req_failed\s*\.+:\s*[\d.]+%\s+\d+ out of (\d+)/),
    checksPct: num(/checks_succeeded\.+:\s*([\d.]+)%/),
    checksFailed: num(/checks_failed\s*\.+:\s*([\d.]+)%/),
    httpReqs: num(/http_reqs\s*\.+:\s*(\d+)/),
    p95: (clean.match(/http_req_duration\s*\.+:.*?p\(95\)=([\d.]+(?:ms|s))/) || [])[1] || null,
    p99: (clean.match(/http_req_duration\s*\.+:.*?p\(99\)=([\d.]+(?:ms|s))/) || [])[1] || null,
    max: (clean.match(/http_req_duration\s*\.+:.*?max=([\d.]+(?:ms|s))/) || [])[1] || null,
    vusMax: num(/vus_max\s*\.+:\s*\d+\s+min=\d+\s+max=(\d+)/),
    thresholdsPassed: /all thresholds passed/i.test(clean),
  };
  return out;
}

function analyzeNgf(sinceUtc) {
  let logs;
  try {
    logs = kubectl(['-n', 'ecommerce', 'logs', 'deploy/ecommerce-gateway-nginx', '--since-time=' + sinceUtc], 90000);
  } catch (e) {
    return { error: 'kubectl logs failed: ' + String(e.message || e).slice(0, 260) };
  }
  if (typeof logs !== 'string') return { error: 'kubectl logs returned no text' };
  const lines = logs.split(/\r?\n/).filter(Boolean);
  const access = lines.filter((l) => /"(?:GET|POST|HEAD) \/.* HTTP\/1\.1" \d{3} /.test(l));
  const statusCounts = {};
  const productsStatus = {};
  for (const l of access) {
    const m = l.match(/"(GET|POST|HEAD) (\S+) HTTP\/1\.1" (\d{3}) /);
    if (!m) continue;
    statusCounts[m[3]] = (statusCounts[m[3]] || 0) + 1;
    if (m[2] === '/api/products') productsStatus[m[3]] = (productsStatus[m[3]] || 0) + 1;
  }
  const errors = lines.filter((l) => l.includes('[error]'));
  const noLive = lines.filter((l) => l.includes('no live upstreams'));
  const resets = lines.filter((l) => l.includes('Connection reset by peer'));
  const non2xx = access.filter((l) => { const m = l.match(/" (\d{3}) /); return m && !m[1].startsWith('2'); });
  const ts = (l) => (l.match(/\[(\d{2}\/\w{3}\/\d{4}:\d{2}:\d{2}:\d{2}) \+0000\]/) || l.match(/^(\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2})/))?.[1] || null;
  return {
    error: null,
    totalLines: lines.length, accessTotal: access.length, statusCounts, productsStatus,
    errorLines: errors.length, noLiveUpstreams: noLive.length, connectionResets: resets.length,
    non2xxCount: non2xx.length, firstError: errors.length ? ts(errors[0]) : null, lastError: errors.length ? ts(errors[errors.length - 1]) : null,
    resetSamples: resets.slice(0, 8).map((l) => l.slice(0, 260)),
    noLiveSamples: noLive.slice(0, 3).map((l) => l.slice(0, 220)),
  };
}

// A run passes when k6 exits 0 with zero failed requests / failed checks AND NGF logs were
// actually parsed and show no 5xx / 'no live upstreams' AND Prometheus shows 3/3 ecommerce targets.
// A missing/unparseable NGF log or k6 summary is reported as ERROR (never silently PASS or FAIL).
function evaluateRun(r) {
  const reasons = [];
  if (r.ngf.error) reasons.push('NGF log parse error: ' + r.ngf.error);
  else {
    if (r.ngf.noLiveUpstreams !== 0) reasons.push('NGF no-live-upstreams=' + r.ngf.noLiveUpstreams);
    if (r.ngf.non2xxCount !== 0) reasons.push('NGF non-2xx=' + r.ngf.non2xxCount);
    if (r.ngf.errorLines !== 0) reasons.push('NGF error lines=' + r.ngf.errorLines);
    if (r.ngf.accessTotal === 0) reasons.push('NGF access lines=0 (log parse suspect)');
  }
  if (r.k6.httpReqFailedPct === null || r.k6.httpReqFailedPct === undefined) reasons.push('k6 summary not parsed');
  if (r.exitCode !== 0) reasons.push('k6 exit=' + r.exitCode);
  if (r.k6.httpReqFailedCount !== 0) reasons.push('k6 failed requests=' + r.k6.httpReqFailedCount);
  if (r.k6.checksFailed !== 0) reasons.push('k6 failed checks=' + r.k6.checksFailed);
  if (r.targetsAfter.error) reasons.push('Prometheus query error');
  else if (r.targetsAfter.up !== 3 || r.targetsAfter.count !== 3) reasons.push('Prometheus targets=' + r.targetsAfter.up + '/' + r.targetsAfter.count);
  const hardFailure = !r.ngf.error && r.ngf.noLiveUpstreams > 0;
  return { ok: reasons.length === 0, status: reasons.length === 0 ? 'PASS' : (hardFailure || r.exitCode !== 0 || r.k6.httpReqFailedCount > 0 ? 'FAIL' : 'ERROR'), reasons };
}

async function promUp() {
  try {
    const r = await fetch('http://localhost:9090/api/v1/query?query=' + encodeURIComponent('up{namespace="ecommerce"}'), { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    const rows = (j.data?.result || []).map((x) => ({ pod: x.metric.pod, job: x.metric.job, up: Number(x.value[1]) }));
    return { count: rows.length, up: rows.filter((x) => x.up === 1).length, rows };
  } catch (e) { return { error: String(e).slice(0, 120) }; }
}
function getProducts() { return fetch('http://localhost:8080/api/products').then((r) => r.json()); }

async function runOne(runIdx) {
  console.log(`\n########## RUN ${runIdx}/${RUNS} ##########`);
  const pre = await waitBaseline(300000, 'pre-run');
  console.log('pre-run baseline: ' + line(pre));
  const stockBefore = await getProducts().then((p) => p.products.reduce((s, x) => s + x.available, 0)).catch(() => null);
  const targetsBefore = await promUp();
  const startDate = new Date();
  const startUtc = startDate.toISOString().replace(/\.\d+Z$/, 'Z');
  const startLocal = localTime(startDate);
  console.log(`start=${startLocal} local / ${startUtc} | targets up=${targetsBefore.up}/${targetsBefore.count}`);
  const timeline = [];
  let childDone = false;
  const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'infra\\load\\run.ps1', '-CheckoutRate', CHECKOUT_RATE], { cwd: ROOT, windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const exitPromise = new Promise((resolve) => child.on('close', (code) => { childDone = true; resolve(code); }));
  // sample while k6 runs
  while (!childDone) {
    const s = await sample(); s.t = localTime(); timeline.push(s);
    await sleep(3000);
  }
  const exitCode = await exitPromise;
  const endDate = new Date();
  const endLocal = localTime(endDate);
  console.log(`k6 exited code=${exitCode} at ${endLocal} local`);
  // sample until scale-down back to baseline (max 240s after k6 exit)
  let downStart = Date.now(); let baselineStreak = 0; let downReached = null;
  while (Date.now() - downStart < 240000) {
    const s = await sample(); s.t = localTime(); timeline.push(s);
    if (isBaseline(s)) { baselineStreak += 1; if (baselineStreak >= 2) { downReached = s; break; } } else { baselineStreak = 0; }
    await sleep(3000);
  }
  const downLocal = localTime(new Date());
  const k6 = parseK6(stdout + '\n' + stderr);
  const ngf = analyzeNgf(startUtc);
  const targetsAfter = await promUp();
  const stockAfter = await getProducts().then((p) => p.products.reduce((s, x) => s + x.available, 0)).catch(() => null);
  // events during run
  let events = [];
  try {
    const ev = JSON.parse(kubectl(['-n', 'ecommerce', 'get', 'events', '-o', 'json']));
    events = (ev.items || []).filter((e) => /SuccessfulRescale|ScalingReplicaSet/.test(e.reason || '') && new Date(e.lastTimestamp || e.eventTime || e.metadata.creationTimestamp) >= startDate).map((e) => ({ timeLocal: localTime(new Date(e.lastTimestamp || e.eventTime || e.metadata.creationTimestamp)), reason: e.reason, object: `${e.involvedObject.kind}/${e.involvedObject.name}`, message: e.message }));
  } catch {}
  // timeline milestone summary
  const first = (pred) => timeline.find(pred);
  const milestones = {
    gwDesired2: first((s) => !s.error && s.gwHpa.desired >= 2)?.t || null,
    gwReady2: first((s) => !s.error && s.gwReady >= 2)?.t || null,
    invDesired2: first((s) => !s.error && s.invHpa.desired >= 2)?.t || null,
    invReady2: first((s) => !s.error && s.invReady >= 2)?.t || null,
    invDesired3: first((s) => !s.error && s.invHpa.desired >= 3)?.t || null,
    invReady3: first((s) => !s.error && s.invReady >= 3)?.t || null,
    gwBack1: timeline.slice(timeline.findIndex((s) => !s.error && s.gwHpa.desired >= 2)).find((s) => !s.error && s.gwHpa.current === 1 && s.gwHpa.desired === 1)?.t || null,
    invBack1: timeline.slice(timeline.findIndex((s) => !s.error && s.invHpa.desired >= 2)).find((s) => !s.error && s.invHpa.current === 1 && s.invHpa.desired === 1)?.t || null,
  };
  const result = { run: runIdx, startLocal, startUtc, endLocal, exitCode, k6, ngf, targetsBefore, targetsAfter, stockBefore, stockAfter, downReached: Boolean(downReached), downLocal, milestones, events, timeline };
  console.log(`k6: exit=${exitCode} http_reqs=${k6.httpReqs} failed=${k6.httpReqFailedPct}% (${k6.httpReqFailedCount}/${k6.httpReqTotal}) checks=${k6.checksPct}% p95=${k6.p95} max=${k6.max} vusMax=${k6.vusMax} thresholds=${k6.thresholdsPassed}`);
  if (ngf.error) console.log('NGF: ERROR ' + ngf.error);
  else console.log(`NGF: access=${ngf.accessTotal} statuses=${JSON.stringify(ngf.statusCounts)} products=${JSON.stringify(ngf.productsStatus)} noLive=${ngf.noLiveUpstreams} resets=${ngf.connectionResets} errorLines=${ngf.errorLines} non2xx=${ngf.non2xxCount}`);
  console.log(`targets: before=${targetsBefore.up}/${targetsBefore.count} after=${targetsAfter.up}/${targetsAfter.count} | stock total: ${stockBefore} -> ${stockAfter} | scaledDown=${Boolean(downReached)} by ${downLocal}`);
  if (ngf.resetSamples?.length) console.log('resets (single resets are acceptable if no client failures): ' + JSON.stringify(ngf.resetSamples, null, 1));
  if (!baselineStreak && !downReached) console.log('WARN: scale-down not confirmed within 240s');
  const evaluation = evaluateRun(result);
  result.evaluation = evaluation;
  console.log('verdict: ' + evaluation.status + (evaluation.reasons.length ? ' (' + evaluation.reasons.join('; ') + ')' : ''));
  return result;
}

(async () => {
  console.log(`load-verify: runs=${RUNS} checkoutRate=${CHECKOUT_RATE} tag=${TAG}`);
  const results = [];
  for (let i = 1; i <= RUNS; i += 1) { results.push(await runOne(i)); }
  const out = join(tmpdir(), `qa-load-verify-${TAG}.json`);
  writeFileSync(out, JSON.stringify({ tag: TAG, runs: results, finishedAt: new Date().toISOString() }, null, 2));
  console.log('\n===== SUMMARY =====');
  let bad = 0;
  for (const r of results) {
    const e = r.evaluation || evaluateRun(r);
    if (!e.ok) bad += 1;
    const ngfPart = r.ngf.error ? `NGF_ERROR=${r.ngf.error}` : `noLive=${r.ngf.noLiveUpstreams} resets=${r.ngf.connectionResets} non2xx=${r.ngf.non2xxCount} access=${r.ngf.accessTotal}`;
    console.log(`run ${r.run}: exit=${r.exitCode} failed=${r.k6.httpReqFailedPct}% checks=${r.k6.checksPct}% p95=${r.k6.p95} ${ngfPart} targets=${r.targetsAfter.up}/${r.targetsAfter.count} -> ${e.status}${e.reasons.length ? ' [' + e.reasons.join('; ') + ']' : ''}`);
  }
  console.log(`evidence=${out}`);
  console.log(bad === 0 ? 'ALL RUNS PASS' : `${bad} RUN(S) FAILED`);
  process.exitCode = bad === 0 ? 0 : 1;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
