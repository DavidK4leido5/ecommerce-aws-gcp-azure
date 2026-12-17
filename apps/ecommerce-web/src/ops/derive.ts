// Pure derivations for the ops console: formatting, KPI math, topology grouping, snapshot
// diffing for live autoscaling events, and Kubernetes-event conversion. No React or DOM here,
// so the event logic is unit-testable.

import type {
  ActivityDirection,
  ActivityEvent,
  CpuSample,
  MetricPoint,
  OpsEvent,
  OpsHpa,
  OpsMetricSeries,
  OpsMetricsResponse,
  OpsNode,
  OpsOverview,
  OpsPod,
  ServiceName,
} from './types';

export const APP_SERVICES: readonly ServiceName[] = ['gateway', 'inventory', 'payments'];
export const SERVICE_TITLES: Record<ServiceName, string> = {
  gateway: 'Gateway',
  inventory: 'Inventory',
  payments: 'Payments',
};

export const MAX_ACTIVITY_EVENTS = 20;
export const MAX_CPU_SAMPLES = 30;
export const NEW_NODE_HIGHLIGHT_MS = 5_000;
export const STALE_AFTER_MS = 10_000;
/** AWS capacity model: up to two app pods share one service VPS. */
export const PODS_PER_VPS = 2;

export function isAppService(value: string): value is ServiceName {
  return (APP_SERVICES as readonly string[]).includes(value);
}

export function isAppPod(pod: OpsPod): boolean {
  return isAppService(pod.service);
}

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

// --- formatting -------------------------------------------------------------------------

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Local wall-clock time as HH:mm:ss (the console uses the viewer's timezone). */
export function formatClock(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '--:--:--';
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** Short age for "last updated" labels. */
export function formatAge(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < 1_000) return 'just now';
  const seconds = Math.floor(ageMs / 1_000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

export function formatUpdatedLabel(updatedAt: number | null, now: number): string {
  if (updatedAt === null) return 'Waiting for data';
  return `Updated ${formatAge(Math.max(0, now - updatedAt))}`;
}

/** Formats a metric value for KPIs and chart headers. '-' means no sample yet. */
export function formatMetricValue(value: number | null | undefined, unit: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  if (unit === '%') {
    const abs = Math.abs(value);
    if (abs === 0) return '0.00';
    if (abs < 0.01) return '<0.01';
    return abs >= 10 ? value.toFixed(1) : value.toFixed(2);
  }
  if (unit === 'ms') {
    return Math.round(value).toLocaleString('en-US');
  }
  // req/s and other rates
  const abs = Math.abs(value);
  if (abs >= 1_000) return `${(value / 1_000).toFixed(2)}k`;
  if (abs >= 100) return value.toFixed(0);
  return value.toFixed(1);
}

export function formatCpuMilli(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  return `${Math.round(value)}m`;
}

export function formatMemoryMi(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  return `${Math.round(value)}Mi`;
}

export function shortPodName(name: string): string {
  const parts = name.split('-').filter(Boolean);
  if (parts.length <= 1) return name.slice(0, 10);
  const tail = parts[parts.length - 1];
  return tail.length > 10 ? tail.slice(0, 10) : tail;
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

// --- metrics ----------------------------------------------------------------------------

export function getMetricSeries(metrics: OpsMetricsResponse | null | undefined, key: string): OpsMetricSeries | null {
  if (!metrics || !metrics.available) return null;
  return metrics.series.find((series) => series.key === key) ?? null;
}

export function metricPoints(metrics: OpsMetricsResponse | null | undefined, key: string): MetricPoint[] {
  return getMetricSeries(metrics, key)?.points ?? [];
}

/** Latest finite non-null sample, scanning from the end. Null when the series has no data. */
export function latestValue(points: readonly MetricPoint[]): number | null {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const point = points[index];
    if (point && typeof point[1] === 'number' && Number.isFinite(point[1])) return point[1];
  }
  return null;
}

export interface KpiSummary {
  gatewayRps: number | null;
  gatewayErrorPct: number | null;
  gatewayP95Ms: number | null;
  metricsAvailable: boolean;
  serviceVps: number | null;
  nodeCounts: Record<ServiceName, number>;
  vpsBaseline: number;
  vpsMax: number;
  runningPods: number | null;
  readyPods: number | null;
  totalAppPods: number | null;
  pendingPods: number | null;
  restarts: number | null;
  hpaCurrent: number | null;
  hpaDesired: number | null;
  hpaCount: number;
  scalingNow: boolean;
}

export function buildKpis(overview: OpsOverview | null, metrics: OpsMetricsResponse | null): KpiSummary {
  const metricsAvailable = Boolean(metrics?.available);
  const nodeCounts: Record<ServiceName, number> = { gateway: 0, inventory: 0, payments: 0 };
  if (overview) {
    for (const node of overview.nodes) {
      if (isAppService(node.pool)) nodeCounts[node.pool] += 1;
    }
  }
  const appPods = overview ? overview.pods.filter(isAppPod) : [];
  const running = appPods.filter((pod) => pod.phase === 'Running');
  const ready = running.filter((pod) => pod.ready);
  const hpas = overview?.hpas ?? [];
  const minVps = hpas.reduce((sum, hpa) => sum + Math.ceil(hpa.minReplicas / PODS_PER_VPS), 0);
  const maxVps = hpas.reduce((sum, hpa) => sum + Math.ceil(hpa.maxReplicas / PODS_PER_VPS), 0);
  const serviceVps = overview ? nodeCounts.gateway + nodeCounts.inventory + nodeCounts.payments : null;

  return {
    gatewayRps: metricsAvailable ? latestValue(metricPoints(metrics, 'gatewayRps')) : null,
    gatewayErrorPct: metricsAvailable ? latestValue(metricPoints(metrics, 'gatewayErrorPct')) : null,
    gatewayP95Ms: metricsAvailable ? latestValue(metricPoints(metrics, 'gatewayP95Ms')) : null,
    metricsAvailable,
    serviceVps,
    nodeCounts,
    vpsBaseline: minVps > 0 ? minVps : 3,
    vpsMax: maxVps > 0 ? maxVps : 6,
    runningPods: overview ? running.length : null,
    readyPods: overview ? ready.length : null,
    totalAppPods: overview ? appPods.length : null,
    pendingPods: overview ? Math.max(0, appPods.length - running.length) : null,
    restarts: overview ? appPods.reduce((sum, pod) => sum + pod.restarts, 0) : null,
    hpaCurrent: hpas.length > 0 ? hpas.reduce((sum, hpa) => sum + hpa.currentReplicas, 0) : null,
    hpaDesired: hpas.length > 0 ? hpas.reduce((sum, hpa) => sum + hpa.desiredReplicas, 0) : null,
    hpaCount: hpas.length,
    scalingNow: overview ? isAutoscalingNow(overview) : false,
  };
}

// --- autoscaling state ------------------------------------------------------------------

function runningAppPods(overview: OpsOverview, service: ServiceName): number {
  return overview.pods.filter((pod) => pod.service === service && pod.phase === 'Running').length;
}

function poolNodeCount(overview: OpsOverview, service: ServiceName): number {
  return overview.nodes.filter((node) => node.pool === service).length;
}

/** True when an HPA wants more replicas than are running, or a service pool spans more than one VPS. */
export function isAutoscalingNow(overview: OpsOverview | null): boolean {
  if (!overview) return false;
  return APP_SERVICES.some((service) => {
    const hpa = overview.hpas.find((item) => item.service === service);
    return (hpa !== undefined && hpa.desiredReplicas > runningAppPods(overview, service)) || poolNodeCount(overview, service) > 1;
  });
}

export function autoscalingSummary(overview: OpsOverview | null): string[] {
  if (!overview) return [];
  const parts: string[] = [];
  for (const service of APP_SERVICES) {
    const hpa = overview.hpas.find((item) => item.service === service);
    const running = runningAppPods(overview, service);
    if (hpa && hpa.desiredReplicas > running) {
      parts.push(`${service} scaling to ${plural(hpa.desiredReplicas, 'replica')} (${running} running)`);
    }
  }
  for (const service of APP_SERVICES) {
    const count = poolNodeCount(overview, service);
    if (count > 1) parts.push(`${service} on ${count} VPS`);
  }
  return parts;
}

// --- topology grouping ------------------------------------------------------------------

export interface PoolView {
  service: ServiceName;
  hpa: OpsHpa | null;
  nodes: OpsNode[];
  pods: OpsPod[];
  runningPods: number;
  readyPods: number;
  perVpsLabel: string;
  scaling: boolean;
  scalingLabel: string | null;
  autoscaling: boolean;
}

export function buildPools(overview: OpsOverview): PoolView[] {
  return APP_SERVICES.map((service) => {
    const nodes = overview.nodes.filter((node) => node.pool === service);
    const pods = overview.pods.filter((pod) => pod.service === service);
    const hpa = overview.hpas.find((item) => item.service === service) ?? null;
    const runningPods = pods.filter((pod) => pod.phase === 'Running').length;
    const readyPods = pods.filter((pod) => pod.phase === 'Running' && pod.ready).length;

    let scalingLabel: string | null = null;
    if (hpa) {
      if (hpa.desiredReplicas !== runningPods) {
        scalingLabel = hpa.desiredReplicas > runningPods ? `Scaling to ${hpa.desiredReplicas}` : `Scaling down to ${hpa.desiredReplicas}`;
      } else if (hpa.desiredReplicas !== hpa.currentReplicas) {
        scalingLabel = hpa.desiredReplicas > hpa.currentReplicas ? `Scaling to ${hpa.desiredReplicas}` : `Scaling down to ${hpa.desiredReplicas}`;
      }
    }
    if (!scalingLabel && nodes.length > 1) scalingLabel = `Scaled out · ${nodes.length} VPS`;

    const perVpsLabel = `up to ${PODS_PER_VPS} pods / VPS`;
    const autoscaling = (hpa !== null && hpa.desiredReplicas > runningPods) || nodes.length > 1;

    return {
      service,
      hpa,
      nodes,
      pods,
      runningPods,
      readyPods,
      perVpsLabel,
      scaling: scalingLabel !== null,
      scalingLabel,
      autoscaling,
    };
  });
}

export interface NodeMeterPct {
  cpu: number | null;
  memory: number | null;
}

/** Node CPU/memory usage as a 0-100 percentage of allocatable, or null when unavailable. */
export function nodeMeterPct(node: OpsNode): NodeMeterPct {
  const cpu = node.usage?.cpuMilli ?? null;
  const memory = node.usage?.memoryMi ?? null;
  return {
    cpu: cpu !== null && node.allocatable.cpuMilli > 0 ? clampPct((cpu / node.allocatable.cpuMilli) * 100) : null,
    memory: memory !== null && node.allocatable.memoryMi > 0 ? clampPct((memory / node.allocatable.memoryMi) * 100) : null,
  };
}

export function podsOnNode(pods: readonly OpsPod[], nodeName: string): OpsPod[] {
  return pods.filter((pod) => pod.node === nodeName);
}

// --- snapshot diffing: live autoscaling events ------------------------------------------

/** ActivityEvent without the hook-assigned identity fields. */
export type ActivityDraft = Omit<ActivityEvent, 'id' | 'seq' | 'source'>;

export interface OverviewDiff {
  events: ActivityDraft[];
  addedNodes: string[];
}

function nodeNames(nodes: readonly OpsNode[]): Set<string> {
  return new Set(nodes.map((node) => node.name));
}

/**
 * Diffs two consecutive overview snapshots into human-readable autoscaling events:
 * pod count changes, VPS count changes (with new/removed node names), pod add/remove and
 * ready/phase transitions for the three app services. The first snapshot is never passed
 * here, so seeding is silent by construction.
 */
export function diffOverviews(previous: OpsOverview, next: OpsOverview, at: number): OverviewDiff {
  const events: ActivityDraft[] = [];
  const previousNodeSet = nodeNames(previous.nodes);
  const nextNodeSet = nodeNames(next.nodes);
  const addedNodes = next.nodes.filter((node) => !previousNodeSet.has(node.name)).map((node) => node.name);

  for (const service of APP_SERVICES) {
    const prevPods = previous.pods.filter((pod) => pod.service === service);
    const nextPods = next.pods.filter((pod) => pod.service === service);
    const nextHpa = next.hpas.find((hpa) => hpa.service === service) ?? null;

    // 1. Pod count change for the service.
    if (prevPods.length !== nextPods.length) {
      const up = nextPods.length > prevPods.length;
      let detail: string | null = nextHpa ? `HPA ${nextHpa.name} · desired ${nextHpa.desiredReplicas}` : null;
      const addedPods = nextPods.filter((pod) => !prevPods.some((old) => old.name === pod.name));
      const removedPods = prevPods.filter((pod) => !nextPods.some((item) => item.name === pod.name));
      if (up && addedPods.length > 0) {
        detail = `new pod ${addedPods.map((pod) => shortPodName(pod.name)).join(', ')}${detail ? ` · ${detail}` : ''}`;
      } else if (!up && removedPods.length > 0) {
        detail = `removed pod ${removedPods.map((pod) => shortPodName(pod.name)).join(', ')}${detail ? ` · ${detail}` : ''}`;
      }
      events.push({
        at,
        direction: up ? 'up' : 'down',
        service,
        title: `${service} pods ${prevPods.length} → ${nextPods.length}`,
        detail,
      });
    }

    // 2. Service pool VPS count change (node add/remove).
    const prevPoolNodes = previous.nodes.filter((node) => node.pool === service);
    const nextPoolNodes = next.nodes.filter((node) => node.pool === service);
    if (prevPoolNodes.length !== nextPoolNodes.length) {
      const up = nextPoolNodes.length > prevPoolNodes.length;
      const bits: string[] = [];
      const added = nextPoolNodes.filter((node) => !previousNodeSet.has(node.name)).map((node) => node.name);
      const removed = prevPoolNodes.filter((node) => !nextNodeSet.has(node.name)).map((node) => node.name);
      if (added.length > 0) bits.push(`new node ${added.join(', ')}`);
      if (removed.length > 0) bits.push(`node ${removed.join(', ')} removed`);
      events.push({
        at,
        direction: up ? 'up' : 'down',
        service,
        title: `${service} VPS ${prevPoolNodes.length} → ${nextPoolNodes.length}`,
        detail: bits.length > 0 ? bits.join(' · ') : null,
      });
    }

    // 3. Per-pod add/remove and ready/phase transitions.
    const prevByName = new Map(prevPods.map((pod) => [pod.name, pod]));
    const nextByName = new Map(nextPods.map((pod) => [pod.name, pod]));

    for (const pod of nextPods) {
      const old = prevByName.get(pod.name);
      const short = shortPodName(pod.name);
      if (!old) {
        events.push({
          at,
          direction: 'info',
          service,
          title: `${service} pod ${short} created`,
          detail: `phase ${pod.phase}${pod.ready ? ' · ready' : ''}${pod.node ? '' : ' · awaiting node'}`,
        });
        continue;
      }
      const phaseChanged = old.phase !== pod.phase;
      const readyChanged = old.ready !== pod.ready;
      if (!phaseChanged && !readyChanged) continue;

      let direction: ActivityDirection = 'info';
      let title: string;
      let detail: string | null = null;

      if (phaseChanged) {
        title = `${service} pod ${short} ${old.phase} → ${pod.phase}`;
        if (readyChanged) detail = pod.ready ? 'now ready' : 'not ready';
        if (pod.ready && !old.ready) direction = 'up';
        else if (!pod.ready && old.ready) direction = 'down';
        else if (pod.phase === 'Running' && old.phase !== 'Running') direction = 'up';
        else if (old.phase === 'Running' && pod.phase !== 'Running') direction = 'down';
      } else {
        title = `${service} pod ${short} ${pod.ready ? 'ready' : 'not ready'}`;
        detail = `phase ${pod.phase}`;
        direction = pod.ready ? 'up' : 'down';
      }

      events.push({ at, direction, service, title, detail });
    }

    for (const pod of prevPods) {
      if (nextByName.has(pod.name)) continue;
      events.push({
        at,
        direction: 'down',
        service,
        title: `${service} pod ${shortPodName(pod.name)} removed`,
        detail: `phase was ${pod.phase}`,
      });
    }
  }

  return { events, addedNodes };
}

// --- Kubernetes events from the snapshot ------------------------------------------------

// Reasons worth surfacing in an autoscaling-focused feed. Everything Warning is kept too.
const SCALING_REASONS = new Set([
  'ScalingReplicaSet',
  'SuccessfulRescale',
  'FailedRescale',
  'SuccessfulCreate',
  'SuccessfulDelete',
  'FailedCreate',
  'FailedDelete',
  'ScalingActive',
  'ScaleUp',
  'ScaleDown',
  'NodeScaleUp',
  'NodeScaleDown',
  'Preempting',
  'Evicted',
  'FailedScheduling',
]);

export function backendEventKey(event: OpsEvent): string {
  return [event.time ?? '', event.type, event.reason, event.object, event.message, event.service ?? ''].join('|');
}

export function isActivityEvent(event: OpsEvent): boolean {
  if (SCALING_REASONS.has(event.reason)) return true;
  if (event.type === 'Warning') return true;
  return /scal|replica|autoscal/i.test(`${event.reason} ${event.message}`);
}

export function backendEventDirection(event: OpsEvent): ActivityDirection {
  const haystack = `${event.reason} ${event.message}`;
  if (event.type === 'Warning') return 'warn';
  if (/scaled down|scaling down|successfuldelete|deleted pod|scale down|scale.?down|remov|terminat|evict/i.test(haystack)) return 'down';
  if (/scaled up|scaling up|successfulcreate|created pod|scale up|scale.?up|launching|added/i.test(haystack)) return 'up';
  return 'info';
}

export function backendEventToActivity(event: OpsEvent, seq: number): ActivityEvent {
  const parsed = event.time ? Date.parse(event.time) : Number.NaN;
  const detailParts = [event.object, event.reason].filter((part) => part !== '');
  return {
    id: `cluster-${seq}`,
    seq,
    at: Number.isFinite(parsed) ? parsed : null,
    direction: backendEventDirection(event),
    source: 'cluster',
    service: event.service,
    title: event.message || event.reason || 'Kubernetes event',
    detail: detailParts.length > 0 ? detailParts.join(' · ') : null,
  };
}

/**
 * Prepends new events and keeps the newest `max` rows. Ties on timestamp are ordered by
 * insertion seq (ascending), so same-snapshot events keep their generated order. IDs are
 * unique per event, so a repeated call can never duplicate a row.
 */
export function mergeActivity(previous: readonly ActivityEvent[], additions: readonly ActivityEvent[], max = MAX_ACTIVITY_EVENTS): ActivityEvent[] {
  const seen = new Set<string>();
  const merged: ActivityEvent[] = [];
  for (const event of additions) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    merged.push(event);
  }
  for (const event of previous) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    merged.push(event);
  }
  merged.sort((a, b) => {
    const atA = a.at ?? Number.NEGATIVE_INFINITY;
    const atB = b.at ?? Number.NEGATIVE_INFINITY;
    if (atA !== atB) return atB - atA;
    return a.seq - b.seq;
  });
  return merged.slice(0, Math.max(0, max));
}

/** Appends one CPU% sample per pool and keeps the most recent 30. */
export function appendCpuSamples(
  previous: Record<ServiceName, CpuSample[]>,
  overview: OpsOverview,
  at: number,
): Record<ServiceName, CpuSample[]> {
  const next: Record<ServiceName, CpuSample[]> = {
    gateway: previous.gateway,
    inventory: previous.inventory,
    payments: previous.payments,
  };
  for (const service of APP_SERVICES) {
    const hpa = overview.hpas.find((item) => item.service === service);
    if (!hpa) continue;
    next[service] = [...previous[service], { t: at, v: hpa.currentCpuUtilization }].slice(-MAX_CPU_SAMPLES);
  }
  return next;
}
