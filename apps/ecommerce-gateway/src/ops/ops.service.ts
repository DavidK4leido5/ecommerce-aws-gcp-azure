import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, GatewayConfig } from '../config';
import { ApiError } from '../common/api-error';
import { KUBE_API, KubeApi } from './kube-client';
import {
  KubeDeployment,
  KubeEvent,
  KubeHpa,
  KubeList,
  KubeMetricsNodeList,
  KubeMetricsPodList,
  KubeNode,
  KubePod,
  METRICS_STEP_SECONDS,
  OPS_METRIC_DEFINITIONS,
  OPS_NAMESPACE,
  OpsLogsResponse,
  OpsMetricSeries,
  OpsMetricsResponse,
  OpsOverview,
  OpsServiceName,
  OVERVIEW_EVENT_LIMIT,
  POD_LOG_TAIL_LINES,
  indexNodeMetrics,
  indexPodMetrics,
  isPodLogSource,
  mapDeployments,
  mapEvents,
  mapHpas,
  mapNodes,
  mapPods,
  mergeLogLines,
  parsePodLogs,
  parsePrometheusRange,
  podMatchesService,
} from './ops.mappers';

const CORE_TIMEOUT_MS = 5_000;
const METRICS_SERVER_TIMEOUT_MS = 2_500;
const POD_LOG_TIMEOUT_MS = 5_000;
const PROMETHEUS_PROBE_TIMEOUT_MS = 1_500;
const PROMETHEUS_QUERY_TIMEOUT_MS = 5_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 503 body keeps a readable reason in both fields so the UI can show it directly. */
function kubernetesUnavailable(error: unknown): ApiError {
  const reason = `Kubernetes API unavailable: ${errorMessage(error)}`;
  return new ApiError(503, reason, reason);
}

function describePrometheusFailure(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'Prometheus request timed out';
    return error.message.startsWith('Prometheus ') ? error.message : `Prometheus request failed: ${error.message}`;
  }
  return 'Prometheus request failed';
}

@Injectable()
export class OpsService {
  constructor(
    @Inject(KUBE_API) private readonly kube: KubeApi,
    @Inject(APP_CONFIG) private readonly config: GatewayConfig,
  ) {}

  /** Normalized Prometheus base URL, or null when unset/blank. */
  private get prometheusBaseUrl(): string | null {
    const value = this.config.prometheusUrl?.trim();
    if (!value) return null;
    return value.replace(/\/+$/, '');
  }

  async overview(): Promise<OpsOverview> {
    const namespacePath = `/api/v1/namespaces/${OPS_NAMESPACE}`;
    let nodes: KubeList<KubeNode>;
    let pods: KubeList<KubePod>;
    let hpas: KubeList<KubeHpa>;
    let deployments: KubeList<KubeDeployment>;
    let events: KubeList<KubeEvent> | null;
    let nodeMetrics: KubeMetricsNodeList | null;
    let podMetrics: KubeMetricsPodList | null;
    let prometheusReachable: boolean;
    try {
      [nodes, pods, hpas, deployments, events, nodeMetrics, podMetrics, prometheusReachable] = await Promise.all([
        this.kube.getJson<KubeList<KubeNode>>('/api/v1/nodes', { timeoutMs: CORE_TIMEOUT_MS }),
        this.kube.getJson<KubeList<KubePod>>(`${namespacePath}/pods`, { timeoutMs: CORE_TIMEOUT_MS }),
        this.kube.getJson<KubeList<KubeHpa>>(
          `/apis/autoscaling/v2/namespaces/${OPS_NAMESPACE}/horizontalpodautoscalers`,
          { timeoutMs: CORE_TIMEOUT_MS },
        ),
        this.kube.getJson<KubeList<KubeDeployment>>(
          `/apis/apps/v1/namespaces/${OPS_NAMESPACE}/deployments`,
          { timeoutMs: CORE_TIMEOUT_MS },
        ),
        this.kube
          .getJson<KubeList<KubeEvent>>(`${namespacePath}/events`, { timeoutMs: CORE_TIMEOUT_MS })
          .catch((): null => null),
        this.kube
          .getJson<KubeMetricsNodeList>('/apis/metrics.k8s.io/v1beta1/nodes', { timeoutMs: METRICS_SERVER_TIMEOUT_MS })
          .catch((): null => null),
        this.kube
          .getJson<KubeMetricsPodList>(`/apis/metrics.k8s.io/v1beta1/namespaces/${OPS_NAMESPACE}/pods`, {
            timeoutMs: METRICS_SERVER_TIMEOUT_MS,
          })
          .catch((): null => null),
        this.probePrometheus(),
      ]);
    } catch (error) {
      throw kubernetesUnavailable(error);
    }
    const nodeUsage = indexNodeMetrics(nodeMetrics);
    const podUsage = indexPodMetrics(podMetrics);
    return {
      timestamp: new Date().toISOString(),
      namespace: OPS_NAMESPACE,
      prometheus: { configured: this.prometheusBaseUrl !== null, reachable: prometheusReachable },
      nodes: mapNodes(nodes.items ?? [], nodeUsage),
      pods: mapPods(pods.items ?? [], podUsage),
      hpas: mapHpas(hpas.items ?? []),
      deployments: mapDeployments(deployments.items ?? []),
      events: mapEvents(events?.items ?? [], OVERVIEW_EVENT_LIMIT),
    };
  }

  async metrics(windowMinutes: number): Promise<OpsMetricsResponse> {
    const base = { windowMinutes, stepSeconds: METRICS_STEP_SECONDS };
    const baseUrl = this.prometheusBaseUrl;
    if (baseUrl === null) {
      return { available: false, reason: 'PROMETHEUS_URL is not configured', ...base, series: [] };
    }
    const endSeconds = Math.floor(Date.now() / 1000);
    const startSeconds = endSeconds - windowMinutes * 60;
    try {
      const series = await Promise.all(
        OPS_METRIC_DEFINITIONS.map(async (definition): Promise<OpsMetricSeries> => {
          const params = new URLSearchParams({
            query: definition.query,
            start: String(startSeconds),
            end: String(endSeconds),
            step: String(METRICS_STEP_SECONDS),
          });
          try {
            const response = await fetch(`${baseUrl}/api/v1/query_range?${params.toString()}`, {
              signal: AbortSignal.timeout(PROMETHEUS_QUERY_TIMEOUT_MS),
            });
            if (!response.ok) throw new Error(`Prometheus returned HTTP ${response.status}`);
            const payload: unknown = await response.json();
            return {
              key: definition.key,
              label: definition.label,
              unit: definition.unit,
              points: parsePrometheusRange(payload),
            };
          } catch (error) {
            if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
              throw new Error(`Prometheus query ${definition.key}: timed out`);
            }
            throw new Error(`Prometheus query ${definition.key}: ${errorMessage(error)}`);
          }
        }),
      );
      return { available: true, ...base, series };
    } catch (error) {
      return { available: false, reason: describePrometheusFailure(error), ...base, series: [] };
    }
  }

  async logs(service: OpsServiceName, lines: number): Promise<OpsLogsResponse> {
    const namespacePath = `/api/v1/namespaces/${OPS_NAMESPACE}`;
    let podList: KubeList<KubePod>;
    try {
      podList = await this.kube.getJson<KubeList<KubePod>>(`${namespacePath}/pods`, { timeoutMs: CORE_TIMEOUT_MS });
    } catch (error) {
      throw kubernetesUnavailable(error);
    }
    const pods = (podList.items ?? [])
      .filter((pod) => podMatchesService(pod, service) && isPodLogSource(pod))
      .map((pod) => pod.metadata?.name ?? '')
      .filter((name) => name !== '')
      .sort();
    const perPod = await Promise.all(
      pods.map(async (pod) => {
        try {
          const raw = await this.kube.getText(
            `${namespacePath}/pods/${encodeURIComponent(pod)}/log?tailLines=${POD_LOG_TAIL_LINES}&timestamps=true`,
            { timeoutMs: POD_LOG_TIMEOUT_MS },
          );
          return parsePodLogs(pod, raw);
        } catch {
          // A pod can terminate or its container may not have started between list and log fetch.
          return [];
        }
      }),
    );
    return {
      service,
      timestamp: new Date().toISOString(),
      pods,
      lines: mergeLogLines(perPod.flat(), lines),
    };
  }

  private async probePrometheus(): Promise<boolean> {
    const baseUrl = this.prometheusBaseUrl;
    if (baseUrl === null) return false;
    try {
      const response = await fetch(`${baseUrl}/-/ready`, {
        signal: AbortSignal.timeout(PROMETHEUS_PROBE_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => undefined);
      return response.ok;
    } catch {
      return false;
    }
  }
}
