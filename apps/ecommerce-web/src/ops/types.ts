// Typed contract for the read-only /api/ops endpoints. Shapes mirror docs/ops-api-contract.md
// and the gateway mappers in apps/ecommerce-gateway/src/ops/ops.mappers.ts.

export type ServiceName = 'gateway' | 'inventory' | 'payments';
export type NodePool = ServiceName | 'platform' | 'control-plane' | 'other';
export type PodService = ServiceName | 'ingress' | 'other';

export interface OpsUsage {
  cpuMilli: number | null;
  memoryMi: number | null;
}

export interface OpsNode {
  name: string;
  pool: NodePool;
  instanceType: string | null;
  zone: string | null;
  internalIp: string | null;
  roles: string[];
  ready: boolean;
  allocatable: { cpuMilli: number; memoryMi: number };
  usage: OpsUsage | null;
}

export interface OpsPod {
  name: string;
  service: PodService;
  component: string;
  node: string | null;
  phase: string;
  ready: boolean;
  restarts: number;
  cpuMilli: number | null;
  memoryMi: number | null;
  requests?: OpsUsage;
  limits?: OpsUsage;
}

export interface OpsHpa {
  name: string;
  service: ServiceName | null;
  currentReplicas: number;
  desiredReplicas: number;
  minReplicas: number;
  maxReplicas: number;
  targetCpuUtilization: number | null;
  currentCpuUtilization: number | null;
}

export interface OpsDeployment {
  name: string;
  service: PodService;
  desired: number;
  ready: number;
  available: number;
  updated: number;
}

export interface OpsEvent {
  time: string | null;
  type: string;
  reason: string;
  object: string;
  message: string;
  service: ServiceName | null;
}

export interface OpsOverview {
  timestamp: string;
  namespace: string;
  prometheus: { configured: boolean; reachable: boolean };
  nodes: OpsNode[];
  pods: OpsPod[];
  hpas: OpsHpa[];
  deployments: OpsDeployment[];
  events: OpsEvent[];
}

/** [epochMs, value]; value is null when Prometheus had no sample for that step. */
export type MetricPoint = [number, number | null];

export interface OpsMetricSeries {
  key: string;
  label: string;
  unit: string;
  points: MetricPoint[];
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
  service: ServiceName;
  timestamp: string;
  pods: string[];
  lines: OpsLogLine[];
}

/** One browser-local CPU% sample taken from the latest overview snapshot. */
export interface CpuSample {
  t: number;
  v: number | null;
}

export type ActivityDirection = 'up' | 'down' | 'info' | 'warn';
export type ActivitySource = 'live' | 'cluster';

/**
 * One row in the autoscaling activity feed. 'live' rows are derived by diffing consecutive
 * overview snapshots; 'cluster' rows come from Kubernetes events in the snapshot.
 */
export interface ActivityEvent {
  id: string;
  /** Monotonic insertion order, used to keep same-millisecond events stable. */
  seq: number;
  at: number | null;
  direction: ActivityDirection;
  source: ActivitySource;
  service: ServiceName | null;
  title: string;
  detail: string | null;
}
