export const OPS_NAMESPACE = 'ecommerce';
export const OPS_SERVICES = ['gateway', 'inventory', 'payments'] as const;
export type OpsServiceName = (typeof OPS_SERVICES)[number];

export const OPS_NODE_POOLS = ['gateway', 'inventory', 'payments', 'platform'] as const;
export type OpsNodePool = (typeof OPS_NODE_POOLS)[number] | 'control-plane' | 'other';
export type OpsPodService = OpsServiceName | 'ingress' | 'other';

export const DEFAULT_METRICS_WINDOW_MINUTES = 15;
export const MIN_METRICS_WINDOW_MINUTES = 5;
export const MAX_METRICS_WINDOW_MINUTES = 60;
export const METRICS_STEP_SECONDS = 15;
export const DEFAULT_LOG_LINES = 120;
export const MIN_LOG_LINES = 20;
export const MAX_LOG_LINES = 200;
export const POD_LOG_TAIL_LINES = 80;
export const OVERVIEW_EVENT_LIMIT = 30;

export function isOpsServiceName(value: unknown): value is OpsServiceName {
  return typeof value === 'string' && (OPS_SERVICES as readonly string[]).includes(value);
}

// --- Kubernetes API list/item shapes (only the fields the ops views read) ---

export interface KubeList<T> {
  items?: T[] | null;
}

export interface KubeObjectMeta {
  name?: string;
  labels?: Record<string, string> | null;
  creationTimestamp?: string | null;
}

export interface KubeNode {
  metadata?: KubeObjectMeta | null;
  status?: {
    conditions?: { type?: string; status?: string }[] | null;
    addresses?: { type?: string; address?: string }[] | null;
    allocatable?: { cpu?: string; memory?: string } | null;
  } | null;
}

export interface KubePod {
  metadata?: KubeObjectMeta | null;
  spec?: {
    nodeName?: string | null;
    containers?:
      | {
          resources?: {
            requests?: { cpu?: string; memory?: string } | null;
            limits?: { cpu?: string; memory?: string } | null;
          } | null;
        }[]
      | null;
  } | null;
  status?: {
    phase?: string | null;
    conditions?: { type?: string; status?: string }[] | null;
    containerStatuses?: { restartCount?: number }[] | null;
  } | null;
}

export interface KubeHpa {
  metadata?: KubeObjectMeta | null;
  spec?: {
    scaleTargetRef?: { kind?: string; name?: string } | null;
    minReplicas?: number | null;
    maxReplicas?: number | null;
    metrics?:
      | {
          type?: string;
          resource?: {
            name?: string;
            target?: { type?: string; averageUtilization?: number | null } | null;
          } | null;
        }[]
      | null;
  } | null;
  status?: {
    currentReplicas?: number | null;
    desiredReplicas?: number | null;
    currentMetrics?:
      | {
          type?: string;
          resource?: {
            name?: string;
            current?: { averageUtilization?: number | null; averageValue?: string | null } | null;
          } | null;
        }[]
      | null;
  } | null;
}

export interface KubeDeployment {
  metadata?: KubeObjectMeta | null;
  spec?: { replicas?: number | null } | null;
  status?: {
    readyReplicas?: number | null;
    availableReplicas?: number | null;
    updatedReplicas?: number | null;
  } | null;
}

export interface KubeEvent {
  metadata?: KubeObjectMeta | null;
  involvedObject?: { kind?: string; name?: string; namespace?: string } | null;
  type?: string;
  reason?: string;
  message?: string;
  note?: string;
  lastTimestamp?: string | null;
  eventTime?: string | null;
  firstTimestamp?: string | null;
  series?: { lastObservedTime?: string | null } | null;
}

export interface KubeMetricsNodeList {
  items?:
    | {
        metadata?: { name?: string } | null;
        usage?: { cpu?: string; memory?: string } | null;
      }[]
    | null;
}

export interface KubeMetricsPodList {
  items?:
    | {
        metadata?: { name?: string; namespace?: string } | null;
        containers?: { name?: string; usage?: { cpu?: string; memory?: string } | null }[] | null;
      }[]
    | null;
}

// --- Overview response shapes (docs/ops-api-contract.md) ---

export interface OpsUsage {
  cpuMilli: number | null;
  memoryMi: number | null;
}

export interface OpsNodeOverview {
  name: string;
  pool: OpsNodePool;
  instanceType: string | null;
  zone: string | null;
  internalIp: string | null;
  roles: string[];
  ready: boolean;
  allocatable: { cpuMilli: number; memoryMi: number };
  usage: OpsUsage | null;
}

export interface OpsPodOverview {
  name: string;
  service: OpsPodService;
  component: string;
  node: string | null;
  phase: string;
  ready: boolean;
  restarts: number;
  cpuMilli: number | null;
  memoryMi: number | null;
  /** Sum of container CPU/memory requests; absent when the pod reports none. */
  requests?: OpsUsage;
  /** Sum of container CPU/memory limits; absent when the pod reports none. */
  limits?: OpsUsage;
}

export interface OpsHpaOverview {
  name: string;
  service: OpsServiceName | null;
  currentReplicas: number;
  desiredReplicas: number;
  minReplicas: number;
  maxReplicas: number;
  targetCpuUtilization: number | null;
  currentCpuUtilization: number | null;
}

export interface OpsDeploymentOverview {
  name: string;
  service: OpsPodService;
  desired: number;
  ready: number;
  available: number;
  updated: number;
}

export interface OpsEventOverview {
  time: string | null;
  type: string;
  reason: string;
  object: string;
  message: string;
  service: OpsServiceName | null;
}

export interface OpsOverview {
  timestamp: string;
  namespace: string;
  prometheus: { configured: boolean; reachable: boolean };
  nodes: OpsNodeOverview[];
  pods: OpsPodOverview[];
  hpas: OpsHpaOverview[];
  deployments: OpsDeploymentOverview[];
  events: OpsEventOverview[];
}

export interface OpsMetricSeries {
  key: string;
  label: string;
  unit: string;
  points: [number, number | null][];
}

export interface OpsMetricsResponse {
  available: boolean;
  reason?: string;
  windowMinutes: number;
  stepSeconds: number;
  series: OpsMetricSeries[];
}

export interface OpsLogLine {
  pod: string;
  timestamp: string | null;
  line: string;
}

export interface OpsLogsResponse {
  service: OpsServiceName;
  timestamp: string;
  pods: string[];
  lines: OpsLogLine[];
}

// --- Kubernetes quantity parsing ---

const QUANTITY_SUFFIXES: Record<string, number> = {
  '': 1,
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
};

const QUANTITY_PATTERN = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)([a-zA-Z]*)$/;

function parseQuantity(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const match = QUANTITY_PATTERN.exec(raw.trim());
  if (!match) return null;
  const suffix = match[2];
  if (!Object.hasOwn(QUANTITY_SUFFIXES, suffix)) return null;
  const value = Number(match[1]) * QUANTITY_SUFFIXES[suffix];
  return Number.isFinite(value) ? value : null;
}

/** Parses a Kubernetes CPU quantity (n, u, m, plain cores, ...) into milliCPU. */
export function parseCpuMilli(raw: unknown): number | null {
  const cores = parseQuantity(raw);
  if (cores === null) return null;
  return Math.round(cores * 1000);
}

/** Parses a Kubernetes memory quantity (Ki/Mi/Gi or plain bytes, ...) into MiB. */
export function parseMemoryMi(raw: unknown): number | null {
  const bytes = parseQuantity(raw);
  if (bytes === null) return null;
  return Math.round(bytes / (1024 * 1024));
}

// --- Classification helpers ---

function labelsOf(meta: KubeObjectMeta | null | undefined): Record<string, string> {
  const labels = meta?.labels;
  return labels !== null && typeof labels === 'object' ? labels : {};
}

function readLabel(labels: Record<string, string>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = labels[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

/** Infers the app service from an object name prefix (gateway/inventory/payments). */
export function inferServiceFromName(name: unknown): OpsServiceName | null {
  if (typeof name !== 'string' || name === '') return null;
  for (const service of OPS_SERVICES) {
    if (name.startsWith(service)) return service;
  }
  return null;
}

export function classifyNodePool(labels: Record<string, string>): OpsNodePool {
  const pool = labels['ecommerce.microservice'];
  if (typeof pool === 'string' && (OPS_NODE_POOLS as readonly string[]).includes(pool)) {
    return pool as OpsNodePool;
  }
  if (Object.hasOwn(labels, 'node-role.kubernetes.io/control-plane')) return 'control-plane';
  return 'other';
}

export function nodeRoles(labels: Record<string, string>): string[] {
  return Object.hasOwn(labels, 'node-role.kubernetes.io/control-plane') ? ['control-plane'] : ['worker'];
}

export function classifyPodService(name: unknown, labels: Record<string, string>): OpsPodService {
  const safeName = typeof name === 'string' ? name : '';
  const component = labels['app.kubernetes.io/component'];
  if (isOpsServiceName(component)) return component;
  const fromName = inferServiceFromName(safeName);
  if (fromName) return fromName;
  const appName = labels['app.kubernetes.io/name'];
  if (
    safeName === 'ecommerce-gateway-nginx' ||
    safeName.startsWith('ecommerce-gateway-nginx-') ||
    appName === 'ecommerce-gateway-nginx' ||
    Object.hasOwn(labels, 'gateway.networking.k8s.io/gateway-name')
  ) {
    return 'ingress';
  }
  return 'other';
}

// --- Metrics-server indexing ---

export type OpsUsageMap = Map<string, OpsUsage>;

export function indexNodeMetrics(list: KubeMetricsNodeList | null | undefined): OpsUsageMap {
  const usage = new Map<string, OpsUsage>();
  for (const item of list?.items ?? []) {
    const name = item.metadata?.name;
    if (typeof name !== 'string' || name === '') continue;
    usage.set(name, {
      cpuMilli: parseCpuMilli(item.usage?.cpu),
      memoryMi: parseMemoryMi(item.usage?.memory),
    });
  }
  return usage;
}

export function indexPodMetrics(list: KubeMetricsPodList | null | undefined): OpsUsageMap {
  const usage = new Map<string, OpsUsage>();
  for (const item of list?.items ?? []) {
    const name = item.metadata?.name;
    if (typeof name !== 'string' || name === '') continue;
    let cpuMilli: number | null = null;
    let memoryMi: number | null = null;
    for (const container of item.containers ?? []) {
      const cpu = parseCpuMilli(container.usage?.cpu);
      if (cpu !== null) cpuMilli = (cpuMilli ?? 0) + cpu;
      const memory = parseMemoryMi(container.usage?.memory);
      if (memory !== null) memoryMi = (memoryMi ?? 0) + memory;
    }
    usage.set(name, { cpuMilli, memoryMi });
  }
  return usage;
}

// --- Overview mappers ---

export function mapNodes(nodes: readonly KubeNode[], usage: OpsUsageMap): OpsNodeOverview[] {
  return nodes
    .filter((node) => typeof node.metadata?.name === 'string' && node.metadata.name !== '')
    .map((node) => {
      const name = node.metadata?.name ?? '';
      const labels = labelsOf(node.metadata);
      const allocatable = node.status?.allocatable;
      const internalIp =
        (node.status?.addresses ?? []).find((address) => address.type === 'InternalIP')?.address ?? null;
      return {
        name,
        pool: classifyNodePool(labels),
        instanceType: readLabel(labels, 'node.kubernetes.io/instance-type', 'beta.kubernetes.io/instance-type'),
        zone: readLabel(labels, 'topology.kubernetes.io/zone', 'failure-domain.beta.kubernetes.io/zone'),
        internalIp: typeof internalIp === 'string' && internalIp !== '' ? internalIp : null,
        roles: nodeRoles(labels),
        ready: (node.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True'),
        allocatable: {
          cpuMilli: parseCpuMilli(allocatable?.cpu) ?? 0,
          memoryMi: parseMemoryMi(allocatable?.memory) ?? 0,
        },
        usage: usage.get(name) ?? null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function podResources(pod: KubePod, kind: 'requests' | 'limits'): OpsUsage | undefined {
  let cpuMilli: number | null = null;
  let memoryMi: number | null = null;
  for (const container of pod.spec?.containers ?? []) {
    const resource = container.resources?.[kind];
    const cpu = parseCpuMilli(resource?.cpu);
    if (cpu !== null) cpuMilli = (cpuMilli ?? 0) + cpu;
    const memory = parseMemoryMi(resource?.memory);
    if (memory !== null) memoryMi = (memoryMi ?? 0) + memory;
  }
  return cpuMilli === null && memoryMi === null ? undefined : { cpuMilli, memoryMi };
}

export function mapPods(pods: readonly KubePod[], usage: OpsUsageMap): OpsPodOverview[] {
  return pods
    .filter((pod) => typeof pod.metadata?.name === 'string' && pod.metadata.name !== '')
    .map((pod) => {
      const name = pod.metadata?.name ?? '';
      const labels = labelsOf(pod.metadata);
      const service = classifyPodService(name, labels);
      const component = readLabel(labels, 'app.kubernetes.io/component') ??
        (service === 'ingress' ? 'ingress' : service === 'other' ? 'other' : service);
      const nodeName = pod.spec?.nodeName;
      const restarts = (pod.status?.containerStatuses ?? []).reduce(
        (sum, status) => sum + (typeof status.restartCount === 'number' && Number.isFinite(status.restartCount) ? status.restartCount : 0),
        0,
      );
      const podUsage = usage.get(name);
      const requests = podResources(pod, 'requests');
      const limits = podResources(pod, 'limits');
      return {
        name,
        service,
        component,
        node: typeof nodeName === 'string' && nodeName !== '' ? nodeName : null,
        phase: pod.status?.phase ?? 'Unknown',
        ready: (pod.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True'),
        restarts,
        cpuMilli: podUsage?.cpuMilli ?? null,
        memoryMi: podUsage?.memoryMi ?? null,
        ...(requests ? { requests } : {}),
        ...(limits ? { limits } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function firstResourceMetric<T extends { type?: string; resource?: { name?: string } | null }>(
  metrics: readonly T[] | null | undefined,
): T | undefined {
  const list = metrics ?? [];
  return list.find((metric) => metric.type === 'Resource' && metric.resource?.name === 'cpu') ??
    list.find((metric) => metric.type === 'Resource');
}

export function mapHpas(hpas: readonly KubeHpa[]): OpsHpaOverview[] {
  return hpas
    .filter((hpa) => typeof hpa.metadata?.name === 'string' && hpa.metadata.name !== '')
    .map((hpa) => {
      const name = hpa.metadata?.name ?? '';
      const target = firstResourceMetric(hpa.spec?.metrics);
      const current = firstResourceMetric(hpa.status?.currentMetrics);
      const service =
        inferServiceFromName(hpa.spec?.scaleTargetRef?.name) ?? inferServiceFromName(name);
      return {
        name,
        service,
        currentReplicas: finiteOrNull(hpa.status?.currentReplicas) ?? 0,
        desiredReplicas: finiteOrNull(hpa.status?.desiredReplicas) ?? 0,
        minReplicas: finiteOrNull(hpa.spec?.minReplicas) ?? 1,
        maxReplicas: finiteOrNull(hpa.spec?.maxReplicas) ?? 0,
        targetCpuUtilization: finiteOrNull(target?.resource?.target?.averageUtilization),
        currentCpuUtilization: finiteOrNull(current?.resource?.current?.averageUtilization),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function mapDeployments(deployments: readonly KubeDeployment[]): OpsDeploymentOverview[] {
  return deployments
    .filter((deployment) => typeof deployment.metadata?.name === 'string' && deployment.metadata.name !== '')
    .map((deployment) => {
      const name = deployment.metadata?.name ?? '';
      const labels = labelsOf(deployment.metadata);
      return {
        name,
        service: classifyPodService(name, labels),
        desired: finiteOrNull(deployment.spec?.replicas) ?? 1,
        ready: finiteOrNull(deployment.status?.readyReplicas) ?? 0,
        available: finiteOrNull(deployment.status?.availableReplicas) ?? 0,
        updated: finiteOrNull(deployment.status?.updatedReplicas) ?? 0,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Parses an RFC3339 timestamp to epoch ms; zero/invalid values become null. */
export function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return ms;
}

export function mapEvents(events: readonly KubeEvent[], limit: number = OVERVIEW_EVENT_LIMIT): OpsEventOverview[] {
  const mapped = events.map((event, index) => {
    const involved = event.involvedObject ?? {};
    const kind = typeof involved.kind === 'string' ? involved.kind.trim().toLowerCase() : '';
    const objectName = typeof involved.name === 'string' ? involved.name : '';
    const object = kind !== '' && objectName !== '' ? `${kind}/${objectName}` : objectName || kind || 'unknown';
    const candidates = [
      event.lastTimestamp,
      event.eventTime,
      event.series?.lastObservedTime,
      event.firstTimestamp,
      event.metadata?.creationTimestamp,
    ];
    let ms: number | null = null;
    for (const candidate of candidates) {
      const parsed = parseTimestampMs(candidate);
      if (parsed !== null) {
        ms = parsed;
        break;
      }
    }
    const service = inferServiceFromName(objectName) ?? inferServiceFromName(event.metadata?.name);
    const message = typeof event.message === 'string' && event.message !== ''
      ? event.message
      : typeof event.note === 'string' ? event.note : '';
    return {
      index,
      ms,
      overview: {
        time: ms === null ? null : new Date(ms).toISOString(),
        type: typeof event.type === 'string' && event.type !== '' ? event.type : 'Normal',
        reason: typeof event.reason === 'string' ? event.reason : '',
        object,
        message,
        service,
      } satisfies OpsEventOverview,
    };
  });
  mapped.sort((a, b) => {
    if (a.ms === null && b.ms === null) return a.index - b.index;
    if (a.ms === null) return 1;
    if (b.ms === null) return -1;
    return a.ms !== b.ms ? b.ms - a.ms : a.index - b.index;
  });
  return mapped.slice(0, Math.max(0, limit)).map((entry) => entry.overview);
}

// --- Prometheus metrics definitions and mapping ---

export interface OpsMetricDefinition {
  key: string;
  label: string;
  unit: string;
  query: string;
}

/** Fixed PromQL only. No query string, path or label is taken from the request. */
export const OPS_METRIC_DEFINITIONS: readonly OpsMetricDefinition[] = [
  {
    key: 'gatewayRps',
    label: 'Gateway requests/s',
    unit: 'req/s',
    query: 'sum(rate(ecommerce_http_requests_total{namespace="ecommerce"}[1m]))',
  },
  {
    key: 'gatewayErrorPct',
    label: 'Gateway 5xx rate',
    unit: '%',
    query: '100 * (sum(rate(ecommerce_http_requests_total{namespace="ecommerce",status=~"5.."}[1m])) or vector(0)) / clamp_min(sum(rate(ecommerce_http_requests_total{namespace="ecommerce"}[1m])), 1e-9)',
  },
  {
    key: 'gatewayP95Ms',
    label: 'Gateway p95 latency',
    unit: 'ms',
    query: '1000 * histogram_quantile(0.95, sum by (le) (rate(ecommerce_http_request_duration_seconds_bucket{namespace="ecommerce"}[1m])))',
  },
  {
    key: 'inventoryRps',
    label: 'Inventory gRPC calls/s',
    unit: 'req/s',
    query: 'sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="inventory"}[1m]))',
  },
  {
    key: 'inventoryErrorPct',
    label: 'Inventory gRPC error rate',
    unit: '%',
    query: '100 * (sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="inventory",status!="ok"}[1m])) or vector(0)) / clamp_min(sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="inventory"}[1m])), 1e-9)',
  },
  {
    key: 'paymentsRps',
    label: 'Payments gRPC calls/s',
    unit: 'req/s',
    query: 'sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="payments"}[1m]))',
  },
  {
    key: 'paymentsErrorPct',
    label: 'Payments gRPC error rate',
    unit: '%',
    query: '100 * (sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="payments",status!~"OK"}[1m])) or vector(0)) / clamp_min(sum(rate(ecommerce_grpc_requests_total{namespace="ecommerce",service="payments"}[1m])), 1e-9)',
  },
];

function prometheusValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Maps a Prometheus `query_range` response to `[epochMs, number|null]` points.
 * Non-finite samples (NaN, +Inf, -Inf) become null; a failed query throws.
 */
export function parsePrometheusRange(payload: unknown): [number, number | null][] {
  if (payload === null || typeof payload !== 'object') {
    throw new Error('Prometheus query failed: invalid response');
  }
  const record = payload as { status?: unknown; error?: unknown; data?: { result?: unknown } | null };
  if (record.status !== 'success') {
    const detail = typeof record.error === 'string' && record.error.trim() !== '' ? record.error.trim() : 'query failed';
    throw new Error(`Prometheus query failed: ${detail}`);
  }
  const result = record.data?.result;
  if (!Array.isArray(result)) {
    throw new Error('Prometheus query failed: missing result data');
  }
  const first = result[0] as { values?: unknown } | undefined;
  const values = Array.isArray(first?.values) ? first.values : [];
  const points: [number, number | null][] = [];
  for (const entry of values) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const seconds = Number(entry[0]);
    if (!Number.isFinite(seconds)) continue;
    points.push([Math.round(seconds * 1000), prometheusValue(entry[1])]);
  }
  return points;
}

// --- Log parsing and merging ---

const LOG_TIMESTAMP_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/** Parses a Kubernetes RFC3339Nano log timestamp into an ISO string (ms precision). */
export function parseLogTimestamp(raw: string): string | null {
  const match = LOG_TIMESTAMP_PATTERN.exec(raw);
  if (!match) return null;
  const [, base, fraction = '', zone] = match;
  const millis = `${fraction}000`.slice(0, 3);
  const date = new Date(`${base}.${millis}${zone}`);
  const ms = date.getTime();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return date.toISOString();
}

/**
 * Splits one pod's `timestamps=true` log output into entries. Timestamped lines
 * are normalized to ISO; a line without a valid timestamp keeps its full text.
 */
export function parsePodLogs(pod: string, raw: string): OpsLogLine[] {
  const rawLines = raw.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const entries: OpsLogLine[] = [];
  for (const rawLine of rawLines) {
    const cleaned = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (cleaned === '') continue;
    const separator = cleaned.search(/[ \t]/);
    if (separator > 0) {
      const timestamp = parseLogTimestamp(cleaned.slice(0, separator));
      if (timestamp !== null) {
        entries.push({ pod, timestamp, line: cleaned.slice(separator + 1) });
        continue;
      }
    }
    entries.push({ pod, timestamp: null, line: cleaned });
  }
  return entries;
}

/**
 * Merges entries by timestamp ascending (untimestamped lines first, stable),
 * keeping the last `limit` entries. Original order breaks timestamp ties.
 */
export function mergeLogLines(entries: readonly OpsLogLine[], limit: number): OpsLogLine[] {
  if (limit <= 0) return [];
  const ordered = entries
    .map((entry, index) => ({
      entry,
      index,
      ms: entry.timestamp === null ? null : parseTimestampMs(entry.timestamp),
    }))
    .sort((a, b) => {
      if (a.ms === null && b.ms === null) return a.index - b.index;
      if (a.ms === null) return -1;
      if (b.ms === null) return 1;
      return a.ms !== b.ms ? a.ms - b.ms : a.index - b.index;
    });
  return ordered.slice(-limit).map((item) => item.entry);
}

export function podMatchesService(pod: KubePod, service: OpsServiceName): boolean {
  const name = pod.metadata?.name ?? '';
  const labels = labelsOf(pod.metadata);
  return labels['app.kubernetes.io/component'] === service || name.startsWith(`${service}-`);
}

/** Running or Ready pods are log sources; Pending/completed pods are skipped. */
export function isPodLogSource(pod: KubePod): boolean {
  if (pod.status?.phase === 'Running') return true;
  return (pod.status?.conditions ?? []).some((condition) => condition.type === 'Ready' && condition.status === 'True');
}

// --- Query parameter parsing ---

export function parseWindowMinutes(raw: unknown): number {
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_METRICS_WINDOW_MINUTES;
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) return DEFAULT_METRICS_WINDOW_MINUTES;
  return Math.min(MAX_METRICS_WINDOW_MINUTES, Math.max(MIN_METRICS_WINDOW_MINUTES, Math.round(value)));
}

export function parseLogLines(raw: unknown): number {
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_LOG_LINES;
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) return DEFAULT_LOG_LINES;
  return Math.min(MAX_LOG_LINES, Math.max(MIN_LOG_LINES, Math.round(value)));
}

/** Returns null for an invalid service; blank/unset defaults to gateway. */
export function parseLogsService(raw: unknown): OpsServiceName | null {
  if (raw === undefined || raw === null) return 'gateway';
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value === '') return 'gateway';
  return isOpsServiceName(value) ? value : null;
}
