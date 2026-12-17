#!/usr/bin/env node
// Live topology/autoscaling timeline recorder for the AWS ops API.
// Polls /api/ops/overview and prints only changes (node add/remove, pod counts, HPA
// replicas, Kubernetes scaling events). Use it in one terminal while k6 runs in another.
// Writes a JSON evidence file under infra/aws/generated/qa-watch-*.json by default.

import fs from 'node:fs';
import path from 'node:path';
import {
  GENERATED_DIR,
  basicAuth,
  formatClock,
  parseJson,
  request,
  resolveAwsConfig,
  sleep,
} from './aws-common.mjs';

const HELP = [
  'Usage: node infra/qa/aws-watch.mjs [options]',
  '',
  'Polls /api/ops/overview and records the live autoscaling timeline: VPS nodes added or',
  'removed, app pod counts and placement, HPA current/desired replicas, Prometheus state and',
  'new Kubernetes scaling events. Start it before k6 so the scale-out and scale-in are captured.',
  'Press Ctrl+C to stop early; the JSON evidence file is still written.',
  '',
  'Options:',
  '  --api-url <url>      API origin (default: env API_BASE_URL, then infra/aws/generated/aws-outputs.env)',
  '  --auth-file <path>   ops basic-auth file (default: infra/aws/generated/ops-basic-auth.txt)',
  '  --interval <seconds> Poll interval (default: 2)',
  '  --duration <seconds> How long to watch; 0 means until Ctrl+C (default: 720)',
  '  --heartbeat <seconds> Periodic compact state line (default: 30; 0 disables)',
  '  --stop-on-baseline   Stop early once a scale-out has returned to the baseline state (recommended for the live run)',
  '  --settle-polls <n>   Consecutive baseline polls required with --stop-on-baseline (default: 3)',
  '  --out <path>         Evidence JSON file (default: infra/aws/generated/qa-watch-<timestamp>.json)',
  '  --stop-file <path>   Stop gracefully (still writing evidence) when this file appears',
  '  --help               Show this help',
  '',
  'Credentials: OPS_AUTH_USER / OPS_AUTH_PASSWORD env vars override the generated file.',
].join('\n');

function parseArgs(argv) {
  const opts = { apiUrl: '', authFile: '', interval: 2, duration: 720, heartbeat: 30, out: '', help: false, stopOnBaseline: false, settlePolls: 3, stopFile: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(arg + ' requires a value');
      return argv[++i];
    };
    const num = (name, min) => {
      const raw = value();
      const n = Number(raw);
      if (!Number.isFinite(n) || n < min) throw new Error(name + ' expects a number >= ' + min + ', got ' + raw);
      return n;
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--api-url') opts.apiUrl = value();
    else if (arg === '--auth-file') opts.authFile = value();
    else if (arg === '--interval') opts.interval = num('--interval', 0.5);
    else if (arg === '--duration') opts.duration = num('--duration', 0);
    else if (arg === '--heartbeat') opts.heartbeat = num('--heartbeat', 0);
    else if (arg === '--stop-on-baseline') opts.stopOnBaseline = true;
    else if (arg === '--settle-polls') opts.settlePolls = Math.max(1, Math.floor(num('--settle-polls', 1)));
    else if (arg === '--out') opts.out = value();
    else if (arg === '--stop-file') opts.stopFile = value();
    else throw new Error('Unknown option: ' + arg);
  }
  return opts;
}

const APP_SERVICES = ['gateway', 'inventory', 'payments'];
const POOL_ORDER = ['control-plane', 'platform', 'gateway', 'inventory', 'payments', 'other'];

function localStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate()) + '-' + pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds());
}

function nodeCounts(nodes) {
  const out = {};
  for (const n of nodes) out[n.pool] = (out[n.pool] || 0) + 1;
  return out;
}

function podsByService(pods) {
  const counts = {};
  const ready = {};
  for (const service of APP_SERVICES) {
    const list = pods.filter((p) => p.service === service);
    counts[service] = list.length;
    ready[service] = list.filter((p) => p.ready && p.phase === 'Running').length;
  }
  return { counts, ready };
}

function compactNodes(counts, order = POOL_ORDER) {
  return order
    .filter((pool) => counts[pool])
    .map((pool) => pool + '=' + counts[pool])
    .join(', ') || 'none';
}

function hpaSummary(hpas) {
  return APP_SERVICES.map((service) => {
    const h = hpas.find((x) => x.service === service || x.name === service + '-hpa');
    return service + ' ' + (h ? h.currentReplicas + '/' + h.desiredReplicas : '?');
  }).join(', ');
}

function snapshotState(ov) {
  const nodes = (Array.isArray(ov.nodes) ? ov.nodes : []).map((n) => ({
    name: n.name,
    pool: n.pool,
    instanceType: n.instanceType,
    zone: n.zone,
    ready: n.ready === true,
  }));
  const appPods = (Array.isArray(ov.pods) ? ov.pods : [])
    .filter((p) => APP_SERVICES.includes(p.service))
    .map((p) => ({ name: p.name, service: p.service, node: p.node, phase: p.phase, ready: p.ready === true, restarts: p.restarts }));
  const hpas = (Array.isArray(ov.hpas) ? ov.hpas : []).map((h) => ({
    name: h.name,
    service: h.service || String(h.name || '').replace(/-hpa$/, ''),
    currentReplicas: h.currentReplicas,
    desiredReplicas: h.desiredReplicas,
    minReplicas: h.minReplicas,
    maxReplicas: h.maxReplicas,
    targetCpuUtilization: h.targetCpuUtilization,
    currentCpuUtilization: h.currentCpuUtilization,
  }));
  const events = (Array.isArray(ov.events) ? ov.events : []).map((e) => ({
    time: e.time,
    type: e.type,
    reason: e.reason,
    object: e.object,
    message: e.message,
    service: e.service,
  }));
  const { counts, ready } = podsByService(appPods);
  return {
    nodes,
    appPods,
    hpas,
    events,
    nodeCounts: nodeCounts(nodes),
    podCounts: counts,
    podReady: ready,
    prometheus: { configured: Boolean(ov.prometheus && ov.prometheus.configured), reachable: Boolean(ov.prometheus && ov.prometheus.reachable) },
  };
}

function eventKey(e) {
  return [e.time, e.reason, e.object, e.message].join('|');
}

function describeHpa(h) {
  return h.service + ' ' + h.currentReplicas + '/' + h.desiredReplicas + ' (min ' + h.minReplicas + ', max ' + h.maxReplicas + ', cpu ' + (h.currentCpuUtilization === null || h.currentCpuUtilization === undefined ? 'n/a' : h.currentCpuUtilization + '%') + ')';
}

function diffState(prev, next) {
  const lines = [];
  if (!prev) return lines;
  const prevNodeByName = new Map(prev.nodes.map((n) => [n.name, n]));
  const nextNodeByName = new Map(next.nodes.map((n) => [n.name, n]));
  for (const node of next.nodes) {
    const before = prevNodeByName.get(node.name);
    if (!before) {
      const count = next.nodeCounts[node.pool] || 0;
      lines.push('NODE + ' + node.pool + ' ' + node.name + ' (' + node.instanceType + ', ' + node.zone + ', ready=' + node.ready + ') -> ' + node.pool + ' pool now ' + count + ' VPS');
    } else if (before.ready !== node.ready) {
      lines.push('NODE ' + node.pool + ' ' + node.name + ' ready ' + before.ready + ' -> ' + node.ready);
    }
  }
  for (const node of prev.nodes) {
    if (!nextNodeByName.has(node.name)) {
      const count = next.nodeCounts[node.pool] || 0;
      lines.push('NODE - ' + node.pool + ' ' + node.name + ' (' + node.instanceType + ') -> ' + node.pool + ' pool now ' + count + ' VPS');
    }
  }
  for (const service of APP_SERVICES) {
    const before = prev.podCounts[service] || 0;
    const after = next.podCounts[service] || 0;
    if (before !== after) lines.push('PODS ' + service + ' ' + before + ' -> ' + after + ' (ready ' + (prev.podReady[service] || 0) + ' -> ' + (next.podReady[service] || 0) + ')');
    else if ((prev.podReady[service] || 0) !== (next.podReady[service] || 0)) lines.push('READY ' + service + ' ' + (prev.podReady[service] || 0) + ' -> ' + (next.podReady[service] || 0) + ' of ' + after);
  }
  const prevPods = new Map(prev.appPods.map((p) => [p.name, p]));
  const nextPods = new Map(next.appPods.map((p) => [p.name, p]));
  for (const pod of next.appPods) {
    const before = prevPods.get(pod.name);
    if (!before) lines.push('POD + ' + pod.service + ' ' + pod.name + ' on ' + pod.node + ' (' + pod.phase + (pod.ready ? ', ready' : ', not ready') + ')');
    else if (before.phase !== pod.phase || before.ready !== pod.ready || before.node !== pod.node) {
      lines.push('POD ~ ' + pod.service + ' ' + pod.name + ' ' + before.node + '/' + before.phase + (before.ready ? '/ready' : '/not-ready') + ' -> ' + pod.node + '/' + pod.phase + (pod.ready ? '/ready' : '/not-ready'));
    }
  }
  for (const pod of prev.appPods) {
    if (!nextPods.has(pod.name)) lines.push('POD - ' + pod.service + ' ' + pod.name + ' from ' + pod.node);
  }
  for (const hpa of next.hpas) {
    const before = prev.hpas.find((h) => h.name === hpa.name);
    if (!before) {
      lines.push('HPA + ' + describeHpa(hpa));
      continue;
    }
    if (before.currentReplicas !== hpa.currentReplicas || before.desiredReplicas !== hpa.desiredReplicas || before.maxReplicas !== hpa.maxReplicas || before.targetCpuUtilization !== hpa.targetCpuUtilization) {
      lines.push('HPA ' + hpa.service + ' replicas ' + before.currentReplicas + '/' + before.desiredReplicas + ' -> ' + hpa.currentReplicas + '/' + hpa.desiredReplicas + ' (cpu ' + (hpa.currentCpuUtilization === null || hpa.currentCpuUtilization === undefined ? 'n/a' : hpa.currentCpuUtilization + '%') + ', target 60%, max ' + hpa.maxReplicas + ')');
    }
  }
  for (const hpa of prev.hpas) {
    if (!next.hpas.some((h) => h.name === hpa.name)) lines.push('HPA - ' + describeHpa(hpa));
  }
  if (prev.prometheus.reachable !== next.prometheus.reachable || prev.prometheus.configured !== next.prometheus.configured) {
    lines.push('PROMETHEUS configured=' + beforeBool(prev.prometheus.configured) + '->' + beforeBool(next.prometheus.configured) + ', reachable=' + beforeBool(prev.prometheus.reachable) + '->' + beforeBool(next.prometheus.reachable));
  }
  return lines;
}

function beforeBool(b) {
  return b ? 'true' : 'false';
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error('[ERROR] ' + error.message);
    console.error('Run with --help for usage.');
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const cfg = resolveAwsConfig({ apiUrl: opts.apiUrl, authFile: opts.authFile });
  if (!cfg.apiUrl) {
    console.error('[ERROR] No API URL. Pass --api-url https://<API_HOSTNAME> or set API_BASE_URL.');
    process.exitCode = 2;
    return;
  }
  if (!cfg.user || !cfg.password) {
    console.error('[ERROR] Ops basic-auth credentials missing. Run aws-up.sh or pass --auth-file / set OPS_AUTH_PASSWORD.');
    process.exitCode = 2;
    return;
  }

  const startedDate = new Date();
  const startedAt = startedDate.toISOString();
  const outPath = path.resolve(opts.out || path.join(GENERATED_DIR, 'qa-watch-' + localStamp(startedDate) + '.json'));
  const authHeaders = { Authorization: basicAuth(cfg.user, cfg.password) };
  const intervalMs = Math.round(opts.interval * 1000);
  const heartbeatMs = Math.round(opts.heartbeat * 1000);
  const endAt = opts.duration > 0 ? Date.now() + opts.duration * 1000 : Infinity;

  let stopped = false;
  const onSignal = () => {
    if (!stopped) console.log('\n[watch] stopping on signal; writing evidence...');
    stopped = true;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  console.log('[watch] API: ' + cfg.apiUrl + ' (user ' + cfg.user + ', auth from ' + cfg.authSource + ')');
  console.log('[watch] interval ' + opts.interval + 's, duration ' + (opts.duration > 0 ? opts.duration + 's' : 'until Ctrl+C') + ', heartbeat ' + (opts.heartbeat > 0 ? opts.heartbeat + 's' : 'off') + ', stop-on-baseline ' + (opts.stopOnBaseline ? 'on after ' + opts.settlePolls + ' polls' : 'off'));
  console.log('[watch] evidence file: ' + outPath);
  console.log('[watch] start k6 in another terminal once the baseline line appears. Ctrl+C stops early and still writes evidence.');

  const snapshots = [];
  const timeline = [];
  let prev = null;
  let baseline = null;
  let lastHeartbeatAt = Date.now();
  let lastError = '';
  let hadSnapshot = false;
  let fatalError = '';
  let sawScaleOut = false;
  let settlePolls = 0;

  const record = (time, message) => {
    timeline.push({ time, message });
    console.log('[' + formatClock(new Date(time)) + '] ' + message);
  };

  while (!stopped && Date.now() < endAt) {
    if (opts.stopFile && fs.existsSync(opts.stopFile)) {
      console.log('[watch] stop file detected; stopping and writing evidence...');
      stopped = true;
      break;
    }
    const tickStart = Date.now();
    const res = await request(cfg.apiUrl + '/api/ops/overview', { headers: authHeaders, timeoutMs: 15000 });
    if (res.status === 401) {
      console.error('[ERROR] /api/ops/overview returned 401: credentials rejected. Check ops-basic-auth.txt or OPS_AUTH_PASSWORD.');
      fatalError = 'unauthorized';
      break;
    }
    const data = res.status === 200 ? parseJson(res.text) : null;
    if (!data || !Array.isArray(data.nodes) || !Array.isArray(data.pods)) {
      const reason = res.status === 0 ? 'network error: ' + res.error : 'HTTP ' + res.status + (data && data.message ? ' - ' + data.message : '');
      if (reason !== lastError) {
        console.log('[' + formatClock() + '] WARN overview unavailable: ' + reason + ' (retrying)');
        lastError = reason;
      }
    } else {
      if (lastError) {
        console.log('[' + formatClock() + '] INFO overview recovered');
        lastError = '';
      }
      hadSnapshot = true;
      const now = Date.now();
      const state = snapshotState(data);
      if (!prev) {
        baseline = state;
        for (const e of state.events) seenEvents.add(eventKey(e));
        const line = 'BASELINE nodes=[' + compactNodes(state.nodeCounts) + '] appPods=[' + APP_SERVICES.map((s) => s + ' ' + state.podCounts[s] + '/' + state.podReady[s] + ' ready').join(', ') + '] hpas=[' + hpaSummary(state.hpas) + '] prometheus=' + (state.prometheus.reachable ? 'reachable' : 'unreachable') + ' events(seed)=' + state.events.length;
        record(now, line);
      } else {
        for (const message of diffState(prev, state)) record(now, message);
        for (const e of state.events) {
          const key = eventKey(e);
          if (!seenEvents.has(key)) {
            seenEvents.add(key);
            record(now, 'EVENT [' + e.reason + '] ' + e.object + ': ' + e.message + (e.time ? ' (event ' + e.time + ')' : ''));
          }
        }
      }
      prev = state;
      snapshots.push({
        time: new Date(now).toISOString(),
        nodes: state.nodeCounts,
        pods: state.podCounts,
        podsReady: state.podReady,
        hpas: Object.fromEntries(state.hpas.map((h) => [h.service, { current: h.currentReplicas, desired: h.desiredReplicas, cpu: h.currentCpuUtilization }])),
        prometheusReachable: state.prometheus.reachable,
      });
      if (opts.stopOnBaseline && baseline) {
        const scaledNow =
          APP_SERVICES.some((s) => (state.podCounts[s] || 0) > (baseline.podCounts[s] || 0)) ||
          POOL_ORDER.some((pool) => (state.nodeCounts[pool] || 0) > (baseline.nodeCounts[pool] || 0));
        if (scaledNow) sawScaleOut = true;
        const backAtBaseline =
          APP_SERVICES.every((s) => state.podCounts[s] === baseline.podCounts[s] && state.podReady[s] === baseline.podReady[s]) &&
          POOL_ORDER.every((pool) => (state.nodeCounts[pool] || 0) === (baseline.nodeCounts[pool] || 0));
        if (sawScaleOut && backAtBaseline) settlePolls++;
        else settlePolls = 0;
        if (sawScaleOut && settlePolls >= opts.settlePolls) {
          record(now, 'BASELINE RESTORED after scale-out; stopping watcher');
          break;
        }
      }
      if (opts.heartbeat > 0 && now - lastHeartbeatAt >= heartbeatMs) {
        lastHeartbeatAt = now;
        const line = 'state nodes=[' + compactNodes(state.nodeCounts) + '] appPods=[' + APP_SERVICES.map((s) => s + ' ' + state.podCounts[s] + '/' + state.podReady[s] + ' ready').join(', ') + '] hpas=[' + hpaSummary(state.hpas) + '] prometheus=' + (state.prometheus.reachable ? 'reachable' : 'unreachable');
        console.log('[' + formatClock() + '] ' + line);
      }
    }
    const elapsed = Date.now() - tickStart;
    if (elapsed < intervalMs) await sleep(intervalMs - elapsed);
  }

  const endedAt = new Date().toISOString();
  const evidence = {
    startedAt,
    endedAt,
    apiUrl: cfg.apiUrl,
    intervalSeconds: opts.interval,
    requestedDurationSeconds: opts.duration,
    baseline,
    final: prev,
    timeline,
    snapshots,
  };
  let outOk = false;
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
    outOk = true;
  } catch (error) {
    console.error('[ERROR] Could not write evidence ' + outPath + ': ' + error.message);
  }

  console.log('');
  if (fatalError) {
    console.error('[watch] aborted: ' + fatalError);
    process.exitCode = 1;
    return;
  }
  if (!hadSnapshot) {
    console.error('[watch] no snapshot was captured: backend was not reachable with valid credentials.');
    process.exitCode = 1;
    return;
  }
  console.log('[watch] timeline changes: ' + timeline.filter((t) => !t.message.startsWith('BASELINE')).length);
  console.log('[watch] final: nodes=[' + compactNodes(prev.nodeCounts) + '] appPods=[' + APP_SERVICES.map((s) => s + ' ' + prev.podCounts[s] + '/' + prev.podReady[s] + ' ready').join(', ') + '] hpas=[' + hpaSummary(prev.hpas) + ']');
  if (outOk) console.log('[watch] evidence written: ' + outPath);
  else process.exitCode = 1;
}

// Seen Kubernetes events keyed by time/reason/object/message; module scope so helpers can use it.
const seenEvents = new Set();

main().catch((error) => {
  console.error('[ERROR] Unexpected watcher failure: ' + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
