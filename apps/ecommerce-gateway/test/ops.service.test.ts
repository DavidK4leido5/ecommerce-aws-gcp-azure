import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/common/api-error';
import { GatewayConfig } from '../src/config';
import { KubeApi, KubeApiError } from '../src/ops/kube-client';
import { OpsController } from '../src/ops/ops.controller';
import { OPS_METRIC_DEFINITIONS } from '../src/ops/ops.mappers';
import { OpsService } from '../src/ops/ops.service';

const PATHS = {
  nodes: '/api/v1/nodes',
  pods: '/api/v1/namespaces/ecommerce/pods',
  hpas: '/apis/autoscaling/v2/namespaces/ecommerce/horizontalpodautoscalers',
  deployments: '/apis/apps/v1/namespaces/ecommerce/deployments',
  events: '/api/v1/namespaces/ecommerce/events',
  nodeMetrics: '/apis/metrics.k8s.io/v1beta1/nodes',
  podMetrics: '/apis/metrics.k8s.io/v1beta1/namespaces/ecommerce/pods',
  gatewayLog: (pod: string) =>
    `/api/v1/namespaces/ecommerce/pods/${encodeURIComponent(pod)}/log?tailLines=80&timestamps=true`,
};

function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    port: 3000,
    databaseUrl: 'postgres://postgres:postgres@localhost:5432/gateway_db',
    databasePoolMax: 5,
    inventoryGrpcUrl: 'inventory:50051',
    paymentsGrpcUrl: 'payments:50051',
    corsOrigins: [],
    prometheusUrl: null,
    ...overrides,
  };
}

type JsonHandler = unknown | (() => unknown);
type TextHandler = string | Error;

function fakeKube(json: Record<string, JsonHandler> = {}, text: Record<string, TextHandler> = {}) {
  const getJson = vi.fn(async (path: string, _options?: unknown): Promise<unknown> => {
    if (!(path in json)) throw new Error(`unexpected getJson path: ${path}`);
    const value = json[path];
    if (value instanceof Error) throw value;
    return typeof value === 'function' ? (value as () => unknown)() : value;
  });
  const getText = vi.fn(async (path: string, _options?: unknown): Promise<string> => {
    if (!(path in text)) throw new Error(`unexpected getText path: ${path}`);
    const value = text[path];
    if (value instanceof Error) throw value;
    return value;
  });
  return { kube: { getJson, getText } as unknown as KubeApi, getJson, getText };
}

const NODE_LIST = {
  items: [
    {
      metadata: {
        name: 'ip-10-30-0-12',
        labels: { 'ecommerce.microservice': 'gateway', 'node.kubernetes.io/instance-type': 't3.micro' },
      },
      status: {
        conditions: [{ type: 'Ready', status: 'True' }],
        addresses: [{ type: 'InternalIP', address: '10.30.0.12' }],
        allocatable: { cpu: '2', memory: '1953120Ki' },
      },
    },
  ],
};
const POD_LIST = {
  items: [
    {
      metadata: { name: 'gateway-6d9f7c8b5-abcde', labels: { 'app.kubernetes.io/component': 'gateway' } },
      spec: { nodeName: 'ip-10-30-0-12' },
      status: {
        phase: 'Running',
        conditions: [{ type: 'Ready', status: 'True' }],
        containerStatuses: [{ restartCount: 1 }],
      },
    },
  ],
};
const HPA_LIST = {
  items: [
    {
      metadata: { name: 'gateway-hpa' },
      spec: {
        scaleTargetRef: { kind: 'Deployment', name: 'gateway' },
        minReplicas: 1,
        maxReplicas: 2,
        metrics: [
          { type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 60 } } },
        ],
      },
      status: {
        currentReplicas: 1,
        desiredReplicas: 1,
        currentMetrics: [
          { type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: 18 } } },
        ],
      },
    },
  ],
};
const DEPLOYMENT_LIST = {
  items: [
    {
      metadata: { name: 'gateway', labels: { 'app.kubernetes.io/component': 'gateway' } },
      spec: { replicas: 1 },
      status: { readyReplicas: 1, availableReplicas: 1, updatedReplicas: 1 },
    },
  ],
};
const EVENT_LIST = {
  items: [
    {
      metadata: { name: 'payments.123' },
      involvedObject: { kind: 'Deployment', name: 'payments' },
      type: 'Normal',
      reason: 'ScalingReplicaSet',
      message: 'Scaled up replica set payments-7c9d to 2',
      lastTimestamp: '2026-12-17T05:39:58.000Z',
    },
  ],
};
const NODE_METRICS_LIST = {
  items: [{ metadata: { name: 'ip-10-30-0-12' }, usage: { cpu: '42m', memory: '420Mi' } }],
};
const POD_METRICS_LIST = {
  items: [
    {
      metadata: { name: 'gateway-6d9f7c8b5-abcde' },
      containers: [{ usage: { cpu: '35m', memory: '95Mi' } }],
    },
  ],
};

function fullKubeHandlers() {
  return {
    [PATHS.nodes]: NODE_LIST,
    [PATHS.pods]: POD_LIST,
    [PATHS.hpas]: HPA_LIST,
    [PATHS.deployments]: DEPLOYMENT_LIST,
    [PATHS.events]: EVENT_LIST,
    [PATHS.nodeMetrics]: NODE_METRICS_LIST,
    [PATHS.podMetrics]: POD_METRICS_LIST,
  };
}

function okResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OpsService overview', () => {
  it('reads the fixed in-cluster resources and maps the overview snapshot', async () => {
    const { kube, getJson } = fakeKube(fullKubeHandlers());
    const fetchMock = vi.fn(async () => okResponse('ready'));
    vi.stubGlobal('fetch', fetchMock);
    const service = new OpsService(
      kube,
      makeConfig({ prometheusUrl: 'http://prometheus.observability.svc.cluster.local:9090' }),
    );

    const overview = await service.overview();

    expect(getJson.mock.calls.map((call) => call[0])).toEqual([
      PATHS.nodes,
      PATHS.pods,
      PATHS.hpas,
      PATHS.deployments,
      PATHS.events,
      PATHS.nodeMetrics,
      PATHS.podMetrics,
    ]);
    expect(getJson.mock.calls[0][1]).toEqual({ timeoutMs: 5000 });
    expect(getJson.mock.calls[5][1]).toEqual({ timeoutMs: 2500 });
    expect(getJson.mock.calls[6][1]).toEqual({ timeoutMs: 2500 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://prometheus.observability.svc.cluster.local:9090/-/ready',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    expect(overview.namespace).toBe('ecommerce');
    expect(Number.isFinite(Date.parse(overview.timestamp))).toBe(true);
    expect(overview.prometheus).toEqual({ configured: true, reachable: true });
    expect(overview.nodes).toEqual([
      {
        name: 'ip-10-30-0-12',
        pool: 'gateway',
        instanceType: 't3.micro',
        zone: null,
        internalIp: '10.30.0.12',
        roles: ['worker'],
        ready: true,
        allocatable: { cpuMilli: 2000, memoryMi: 1907 },
        usage: { cpuMilli: 42, memoryMi: 420 },
      },
    ]);
    expect(overview.pods).toEqual([
      {
        name: 'gateway-6d9f7c8b5-abcde',
        service: 'gateway',
        component: 'gateway',
        node: 'ip-10-30-0-12',
        phase: 'Running',
        ready: true,
        restarts: 1,
        cpuMilli: 35,
        memoryMi: 95,
      },
    ]);
    expect(overview.hpas).toEqual([
      {
        name: 'gateway-hpa',
        service: 'gateway',
        currentReplicas: 1,
        desiredReplicas: 1,
        minReplicas: 1,
        maxReplicas: 2,
        targetCpuUtilization: 60,
        currentCpuUtilization: 18,
      },
    ]);
    expect(overview.deployments).toEqual([
      { name: 'gateway', service: 'gateway', desired: 1, ready: 1, available: 1, updated: 1 },
    ]);
    expect(overview.events).toEqual([
      {
        time: '2026-12-17T05:39:58.000Z',
        type: 'Normal',
        reason: 'ScalingReplicaSet',
        object: 'deployment/payments',
        message: 'Scaled up replica set payments-7c9d to 2',
        service: 'payments',
      },
    ]);
  });

  it('degrades gracefully when metrics-server, events or Prometheus fail', async () => {
    const { kube } = fakeKube({
      ...fullKubeHandlers(),
      [PATHS.events]: new KubeApiError('events forbidden', 403),
      [PATHS.nodeMetrics]: new KubeApiError('metrics-server unavailable'),
      [PATHS.podMetrics]: new KubeApiError('metrics-server unavailable'),
    });
    const fetchMock = vi.fn(async () => {
      throw new Error('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new OpsService(kube, makeConfig({ prometheusUrl: 'http://prometheus:9090' }));

    const overview = await service.overview();

    expect(overview.prometheus).toEqual({ configured: true, reachable: false });
    expect(overview.nodes[0].usage).toBeNull();
    expect(overview.pods[0]).toMatchObject({ cpuMilli: null, memoryMi: null });
    expect(overview.events).toEqual([]);
    expect(overview.deployments).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not call fetch when PROMETHEUS_URL is unset', async () => {
    const { kube } = fakeKube(fullKubeHandlers());
    const fetchMock = vi.fn(async () => okResponse('ready'));
    vi.stubGlobal('fetch', fetchMock);
    const service = new OpsService(kube, makeConfig());

    const overview = await service.overview();

    expect(overview.prometheus).toEqual({ configured: false, reachable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns a 503 ApiError when the Kubernetes API cannot be reached', async () => {
    const { kube } = fakeKube({
      ...fullKubeHandlers(),
      [PATHS.nodes]: new KubeApiError('connect ECONNREFUSED 10.96.0.1:443'),
    });
    const fetchMock = vi.fn(async () => okResponse('ready'));
    vi.stubGlobal('fetch', fetchMock);
    const service = new OpsService(kube, makeConfig());

    const error = await service.overview().then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(ApiError);
    const apiError = error as ApiError;
    expect(apiError.getStatus()).toBe(503);
    expect(apiError.getResponse()).toEqual({
      error: 'Kubernetes API unavailable: connect ECONNREFUSED 10.96.0.1:443',
      message: 'Kubernetes API unavailable: connect ECONNREFUSED 10.96.0.1:443',
    });
  });

  it('returns a 503 ApiError when no ServiceAccount credentials are present', async () => {
    const { kube } = fakeKube({
      ...fullKubeHandlers(),
      [PATHS.nodes]: new KubeApiError('Kubernetes service account credentials are unavailable'),
    });
    vi.stubGlobal('fetch', vi.fn());
    const service = new OpsService(kube, makeConfig());
    const error = await service.overview().then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).getStatus()).toBe(503);
    expect((error as ApiError).getResponse()).toMatchObject({
      error: 'Kubernetes API unavailable: Kubernetes service account credentials are unavailable',
    });
  });
});

describe('OpsService metrics', () => {
  it('queries the seven fixed PromQL series and maps samples to epoch ms points', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const query = url.searchParams.get('query');
      if (url.pathname !== '/api/v1/query_range') throw new Error(`unexpected path ${url.pathname}`);
      if (url.searchParams.get('step') !== '15') throw new Error('unexpected step');
      if (Number(url.searchParams.get('end')) - Number(url.searchParams.get('start')) !== 300) {
        throw new Error('unexpected range');
      }
      if (query === OPS_METRIC_DEFINITIONS[0].query) {
        return okResponse({
          status: 'success',
          data: {
            resultType: 'matrix',
            result: [{ metric: {}, values: [[1765940000, '12.5'], [1765940015, 'NaN']] }],
          },
        });
      }
      return okResponse({ status: 'success', data: { resultType: 'matrix', result: [] } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new OpsService(fakeKube().kube, makeConfig({ prometheusUrl: 'http://prometheus:9090/' }));

    const result = await service.metrics(5);

    expect(fetchMock).toHaveBeenCalledTimes(7);
    const requestedQueries = fetchMock.mock.calls
      .map(([input]) => new URL(String(input)).searchParams.get('query'))
      .sort();
    expect(requestedQueries).toEqual(OPS_METRIC_DEFINITIONS.map((entry) => entry.query).sort());
    expect(result).toEqual({
      available: true,
      windowMinutes: 5,
      stepSeconds: 15,
      series: [
        {
          key: 'gatewayRps',
          label: 'Gateway requests/s',
          unit: 'req/s',
          points: [
            [1765940000000, 12.5],
            [1765940015000, null],
          ],
        },
        { key: 'gatewayErrorPct', label: 'Gateway 5xx rate', unit: '%', points: [] },
        { key: 'gatewayP95Ms', label: 'Gateway p95 latency', unit: 'ms', points: [] },
        { key: 'inventoryRps', label: 'Inventory gRPC calls/s', unit: 'req/s', points: [] },
        { key: 'inventoryErrorPct', label: 'Inventory gRPC error rate', unit: '%', points: [] },
        { key: 'paymentsRps', label: 'Payments gRPC calls/s', unit: 'req/s', points: [] },
        { key: 'paymentsErrorPct', label: 'Payments gRPC error rate', unit: '%', points: [] },
      ],
    });
    expect('reason' in result).toBe(false);
  });

  it('returns an available:false 200 body when PROMETHEUS_URL is unset', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const service = new OpsService(fakeKube().kube, makeConfig());

    await expect(service.metrics(15)).resolves.toEqual({
      available: false,
      reason: 'PROMETHEUS_URL is not configured',
      windowMinutes: 15,
      stepSeconds: 15,
      series: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns available:false when a Prometheus query returns an error status', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const query = new URL(String(input)).searchParams.get('query');
      if (query === OPS_METRIC_DEFINITIONS[0].query) {
        return okResponse({ status: 'error', error: 'bad_data: parse error' });
      }
      return okResponse({ status: 'success', data: { resultType: 'matrix', result: [] } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new OpsService(fakeKube().kube, makeConfig({ prometheusUrl: 'http://prometheus:9090' }));

    await expect(service.metrics(15)).resolves.toEqual({
      available: false,
      reason: 'Prometheus query gatewayRps: Prometheus query failed: bad_data: parse error',
      windowMinutes: 15,
      stepSeconds: 15,
      series: [],
    });
  });

  it('returns available:false on a Prometheus HTTP error', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const query = new URL(String(input)).searchParams.get('query');
      if (query === OPS_METRIC_DEFINITIONS[0].query) return okResponse({ error: 'unavailable' }, 503);
      return okResponse({ status: 'success', data: { resultType: 'matrix', result: [] } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new OpsService(fakeKube().kube, makeConfig({ prometheusUrl: 'http://prometheus:9090' }));

    await expect(service.metrics(15)).resolves.toMatchObject({
      available: false,
      reason: 'Prometheus query gatewayRps: Prometheus returned HTTP 503',
      windowMinutes: 15,
      stepSeconds: 15,
      series: [],
    });
  });

  it('returns available:false when a query times out', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const query = new URL(String(input)).searchParams.get('query');
      if (query === OPS_METRIC_DEFINITIONS[0].query) {
        const timeout = new Error('The operation was aborted due to timeout');
        timeout.name = 'TimeoutError';
        throw timeout;
      }
      return okResponse({ status: 'success', data: { resultType: 'matrix', result: [] } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new OpsService(fakeKube().kube, makeConfig({ prometheusUrl: 'http://prometheus:9090' }));

    await expect(service.metrics(15)).resolves.toMatchObject({
      available: false,
      reason: 'Prometheus query gatewayRps: timed out',
      series: [],
    });
  });
});

describe('OpsService logs', () => {
  function logPods() {
    return {
      items: [
        {
          metadata: { name: 'gateway-aaa', labels: { 'app.kubernetes.io/component': 'gateway' } },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        },
        {
          metadata: { name: 'gateway-bbb', labels: { 'app.kubernetes.io/component': 'gateway' } },
          status: { phase: 'Running' },
        },
        {
          metadata: { name: 'gateway-ccc', labels: { 'app.kubernetes.io/component': 'gateway' } },
          status: { phase: 'Pending', conditions: [{ type: 'Ready', status: 'False' }] },
        },
        {
          metadata: { name: 'gateway-ddd', labels: { 'app.kubernetes.io/component': 'gateway' } },
          status: { phase: 'Succeeded' },
        },
        {
          metadata: { name: 'weird-name', labels: { 'app.kubernetes.io/component': 'gateway' } },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        },
        {
          metadata: { name: 'inventory-aaa', labels: { 'app.kubernetes.io/component': 'inventory' } },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        },
        {
          metadata: {
            name: 'ecommerce-gateway-nginx-xyz',
            labels: { 'app.kubernetes.io/name': 'ecommerce-gateway-nginx' },
          },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        },
        {
          metadata: { name: 'migrate-gateway-zzz', labels: { 'app.kubernetes.io/component': 'migration' } },
          status: { phase: 'Running' },
        },
      ],
    };
  }

  it('fetches logs only for running/ready pods of the requested service and tolerates per-pod failures', async () => {
    const { kube, getText } = fakeKube(
      { [PATHS.pods]: logPods() },
      {
        [PATHS.gatewayLog('gateway-aaa')]: [
          '2026-12-17T05:40:01.100000000Z [access] GET /api/products 200 12ms',
          '2026-12-17T05:40:03.000000000Z [access] POST /api/checkout 201 30ms',
          '',
        ].join('\n'),
        [PATHS.gatewayLog('gateway-bbb')]: new Error('container is waiting to start'),
        [PATHS.gatewayLog('weird-name')]: [
          '2026-12-17T05:40:02.000000000Z warning: something happened',
          'continuation line without timestamp',
        ].join('\n'),
      },
    );
    const service = new OpsService(kube, makeConfig());

    const result = await service.logs('gateway', 120);

    expect(result.service).toBe('gateway');
    expect(Number.isFinite(Date.parse(result.timestamp))).toBe(true);
    expect(result.pods).toEqual(['gateway-aaa', 'gateway-bbb', 'weird-name']);
    expect(getText.mock.calls.map((call) => call[0]).sort()).toEqual(
      [
        PATHS.gatewayLog('gateway-aaa'),
        PATHS.gatewayLog('gateway-bbb'),
        PATHS.gatewayLog('weird-name'),
      ].sort(),
    );
    expect(getText.mock.calls[0][1]).toEqual({ timeoutMs: 5000 });
    expect(result.lines).toEqual([
      { pod: 'weird-name', timestamp: null, line: 'continuation line without timestamp' },
      { pod: 'gateway-aaa', timestamp: '2026-12-17T05:40:01.100Z', line: '[access] GET /api/products 200 12ms' },
      { pod: 'weird-name', timestamp: '2026-12-17T05:40:02.000Z', line: 'warning: something happened' },
      { pod: 'gateway-aaa', timestamp: '2026-12-17T05:40:03.000Z', line: '[access] POST /api/checkout 201 30ms' },
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('/api/v1/namespaces/ecommerce/pods/gateway-aaa/log');
    expect(serialized.toLowerCase()).not.toContain('token');
    expect(serialized).not.toContain('DATABASE_URL');
  });

  it('keeps only the last requested number of lines from the merged stream', async () => {
    const podList = {
      items: [
        {
          metadata: { name: 'gateway-many', labels: { 'app.kubernetes.io/component': 'gateway' } },
          status: { phase: 'Running' },
        },
      ],
    };
    const rawLines = Array.from({ length: 25 }, (_, index) =>
      `2026-12-17T05:40:${String(index).padStart(2, '0')}.000Z line ${index}`,
    ).join('\n');
    const { kube } = fakeKube({ [PATHS.pods]: podList }, { [PATHS.gatewayLog('gateway-many')]: rawLines });
    const service = new OpsService(kube, makeConfig());

    const result = await service.logs('gateway', 20);

    expect(result.pods).toEqual(['gateway-many']);
    expect(result.lines).toHaveLength(20);
    expect(result.lines[0]).toEqual({
      pod: 'gateway-many',
      timestamp: '2026-12-17T05:40:05.000Z',
      line: 'line 5',
    });
    expect(result.lines[19]).toEqual({
      pod: 'gateway-many',
      timestamp: '2026-12-17T05:40:24.000Z',
      line: 'line 24',
    });
  });

  it('returns empty pods and lines when no running pod matches the service', async () => {
    const { kube, getText } = fakeKube({
      [PATHS.pods]: {
        items: [
          {
            metadata: { name: 'inventory-aaa', labels: { 'app.kubernetes.io/component': 'inventory' } },
            status: { phase: 'Running' },
          },
        ],
      },
    });
    const service = new OpsService(kube, makeConfig());
    const result = await service.logs('payments', 120);
    expect(result).toMatchObject({ service: 'payments', pods: [], lines: [] });
    expect(getText).not.toHaveBeenCalled();
  });

  it('returns a 503 ApiError when the pod list cannot be read', async () => {
    const { kube } = fakeKube({ [PATHS.pods]: new KubeApiError('connection refused') });
    const service = new OpsService(kube, makeConfig());
    const error = await service.logs('gateway', 120).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).getStatus()).toBe(503);
    expect((error as ApiError).getResponse()).toEqual({
      error: 'Kubernetes API unavailable: connection refused',
      message: 'Kubernetes API unavailable: connection refused',
    });
  });
});

describe('OpsController', () => {
  function createController() {
    const ops = {
      overview: vi.fn(async () => ({ ok: 'overview' })),
      metrics: vi.fn(async (windowMinutes: number) => ({ windowMinutes })),
      logs: vi.fn(async (service: string, lines: number) => ({ service, lines })),
    };
    const controller = new OpsController(ops as unknown as OpsService);
    return { controller, ops };
  }

  it('delegates overview', async () => {
    const { controller, ops } = createController();
    await expect(controller.overview()).resolves.toEqual({ ok: 'overview' });
    expect(ops.overview).toHaveBeenCalledTimes(1);
  });

  it('parses and clamps the metrics window parameter', async () => {
    const { controller, ops } = createController();
    await controller.metrics('30');
    await controller.metrics(undefined);
    await controller.metrics('999');
    await controller.metrics('abc');
    await controller.metrics(['5', '10']);
    await controller.metrics('  12.6  ');
    expect(ops.metrics.mock.calls.map((call) => call[0])).toEqual([30, 15, 60, 15, 15, 13]);
  });

  it('parses logs service and lines and defaults them like the contract', async () => {
    const { controller, ops } = createController();
    await controller.logs(undefined, undefined);
    await controller.logs('inventory', '50');
    await controller.logs('payments', '999');
    await controller.logs(' gateway ', '');
    await controller.logs('gateway', '5');
    await controller.logs('gateway', 'abc');
    expect(ops.logs.mock.calls).toEqual([
      ['gateway', 120],
      ['inventory', 50],
      ['payments', 200],
      ['gateway', 120],
      ['gateway', 20],
      ['gateway', 120],
    ]);
  });

  it('rejects an invalid logs service with a 400 ApiError before querying Kubernetes', () => {
    const { controller, ops } = createController();
    for (const invalid of ['bogus', 'GATEWAY', 'gateway,inventory', 'inventoryx', ['gateway']]) {
      let caught: unknown;
      try {
        void controller.logs(invalid, '120');
      } catch (error) {
        caught = error;
      }
      expect(caught, `expected ${JSON.stringify(invalid)} to be rejected`).toBeInstanceOf(ApiError);
      const apiError = caught as ApiError;
      expect(apiError.getStatus()).toBe(400);
      expect(apiError.getResponse()).toEqual({
        error: 'BAD_REQUEST',
        message: 'Invalid service. Use one of: gateway, inventory, payments.',
      });
    }
    expect(ops.logs).not.toHaveBeenCalled();
  });
});
