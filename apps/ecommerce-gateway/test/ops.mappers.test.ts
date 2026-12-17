import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOG_LINES,
  DEFAULT_METRICS_WINDOW_MINUTES,
  KubeDeployment,
  KubeEvent,
  KubeHpa,
  KubeNode,
  KubePod,
  OPS_METRIC_DEFINITIONS,
  OpsLogLine,
  classifyNodePool,
  classifyPodService,
  indexNodeMetrics,
  indexPodMetrics,
  inferServiceFromName,
  isPodLogSource,
  mapDeployments,
  mapEvents,
  mapHpas,
  mapNodes,
  mapPods,
  mergeLogLines,
  nodeRoles,
  parseCpuMilli,
  parseLogLines,
  parseLogTimestamp,
  parseLogsService,
  parseMemoryMi,
  parsePodLogs,
  parsePrometheusRange,
  parseWindowMinutes,
  podMatchesService,
} from '../src/ops/ops.mappers';

describe('Kubernetes quantity parsing', () => {
  it.each([
    ['35m', 35],
    ['12345678n', 12],
    ['250m', 250],
    ['2500u', 3],
    ['2', 2000],
    ['0.25', 250],
    [' 100m ', 100],
  ])('parses CPU %s to milliCPU', (raw, expected) => {
    expect(parseCpuMilli(raw)).toBe(expected);
  });

  it.each([undefined, null, '', 'abc', '12mb', '1X', {}, 42])('returns null for invalid CPU %s', (raw) => {
    expect(parseCpuMilli(raw)).toBeNull();
  });

  it.each([
    ['420Mi', 420],
    ['430080Ki', 420],
    ['1Gi', 1024],
    ['1048576', 1],
    ['1.5Gi', 1536],
    ['512M', 488],
    ['0', 0],
  ])('parses memory %s to MiB', (raw, expected) => {
    expect(parseMemoryMi(raw)).toBe(expected);
  });

  it.each([undefined, null, '', 'abc', '12MB', '1X'])('returns null for invalid memory %s', (raw) => {
    expect(parseMemoryMi(raw)).toBeNull();
  });
});

describe('service and pool classification', () => {
  it('infers services from object name prefixes only', () => {
    expect(inferServiceFromName('gateway-6d9f7c8b5-abcde')).toBe('gateway');
    expect(inferServiceFromName('inventory-abc')).toBe('inventory');
    expect(inferServiceFromName('payments-7c9d')).toBe('payments');
    expect(inferServiceFromName('ecommerce-gateway-nginx-xyz')).toBeNull();
    expect(inferServiceFromName('migrate-gateway-abc')).toBeNull();
    expect(inferServiceFromName('')).toBeNull();
    expect(inferServiceFromName(undefined)).toBeNull();
  });

  it('classifies node pools from the pool label, control-plane role, else other', () => {
    expect(classifyNodePool({ 'ecommerce.microservice': 'gateway' })).toBe('gateway');
    expect(classifyNodePool({ 'ecommerce.microservice': 'inventory' })).toBe('inventory');
    expect(classifyNodePool({ 'ecommerce.microservice': 'payments' })).toBe('payments');
    expect(classifyNodePool({ 'ecommerce.microservice': 'platform' })).toBe('platform');
    expect(classifyNodePool({ 'node-role.kubernetes.io/control-plane': '' })).toBe('control-plane');
    expect(classifyNodePool({})).toBe('other');
    expect(classifyNodePool({ 'ecommerce.microservice': 'bogus' })).toBe('other');
    expect(
      classifyNodePool({ 'ecommerce.microservice': 'bogus', 'node-role.kubernetes.io/control-plane': '' }),
    ).toBe('control-plane');
  });

  it('derives node roles from the control-plane label', () => {
    expect(nodeRoles({ 'node-role.kubernetes.io/control-plane': '' })).toEqual(['control-plane']);
    expect(nodeRoles({ 'ecommerce.microservice': 'gateway' })).toEqual(['worker']);
    expect(nodeRoles({})).toEqual(['worker']);
  });

  it('classifies pods as app service, ingress or other', () => {
    expect(classifyPodService('anything', { 'app.kubernetes.io/component': 'gateway' })).toBe('gateway');
    expect(classifyPodService('inventory-abc', {})).toBe('inventory');
    expect(classifyPodService('payments-7c9d', { 'app.kubernetes.io/component': 'payments' })).toBe('payments');
    expect(
      classifyPodService('ecommerce-gateway-nginx-xyz', { 'app.kubernetes.io/name': 'ecommerce-gateway-nginx' }),
    ).toBe('ingress');
    expect(classifyPodService('ecommerce-gateway-nginx-xyz', {})).toBe('ingress');
    expect(classifyPodService('migrate-gateway-abc', { 'app.kubernetes.io/component': 'migration' })).toBe('other');
    expect(classifyPodService('odd-pod', { 'gateway.networking.k8s.io/gateway-name': 'ecommerce-gateway' })).toBe(
      'ingress',
    );
    expect(classifyPodService('random-pod', {})).toBe('other');
  });
});

describe('overview mappers', () => {
  const nodes: KubeNode[] = [
    {
      metadata: {
        name: 'ip-10-30-0-12',
        labels: {
          'ecommerce.microservice': 'gateway',
          'node.kubernetes.io/instance-type': 't3.micro',
          'topology.kubernetes.io/zone': 'ap-southeast-1a',
        },
      },
      status: {
        conditions: [{ type: 'Ready', status: 'True' }],
        addresses: [
          { type: 'Hostname', address: 'ip-10-30-0-12' },
          { type: 'InternalIP', address: '10.30.0.12' },
        ],
        allocatable: { cpu: '2', memory: '1953120Ki' },
      },
    },
    {
      metadata: {
        name: 'manager-cp',
        labels: {
          'node-role.kubernetes.io/control-plane': '',
          'beta.kubernetes.io/instance-type': 't3.small',
          'failure-domain.beta.kubernetes.io/zone': 'ap-southeast-1b',
        },
      },
      status: {
        conditions: [{ type: 'Ready', status: 'False' }],
        addresses: [],
        allocatable: { cpu: '1750m', memory: '1600Mi' },
      },
    },
    { metadata: { name: 'unlabelled-node' }, status: { conditions: [{ type: 'Ready', status: 'True' }] } },
  ];

  it('indexes metrics-server node and pod usage and sums pod containers', () => {
    const nodeUsage = indexNodeMetrics({
      items: [
        { metadata: { name: 'ip-10-30-0-12' }, usage: { cpu: '42m', memory: '420Mi' } },
        { metadata: { name: 'unlabelled-node' }, usage: { cpu: '12345678n', memory: '430080Ki' } },
        { metadata: { name: 'bad-usage' }, usage: { cpu: 'nope', memory: 'nope' } },
        { metadata: {} },
      ],
    });
    expect(nodeUsage.get('ip-10-30-0-12')).toEqual({ cpuMilli: 42, memoryMi: 420 });
    expect(nodeUsage.get('unlabelled-node')).toEqual({ cpuMilli: 12, memoryMi: 420 });
    expect(nodeUsage.get('bad-usage')).toEqual({ cpuMilli: null, memoryMi: null });
    expect(nodeUsage.size).toBe(3);

    const podUsage = indexPodMetrics({
      items: [
        {
          metadata: { name: 'gateway-6d9f7c8b5-abcde' },
          containers: [
            { name: 'gateway', usage: { cpu: '20m', memory: '64Mi' } },
            { name: 'sidecar', usage: { cpu: '15m', memory: '31Mi' } },
          ],
        },
        { metadata: { name: 'empty-containers' }, containers: [] },
        { metadata: { name: 'missing-usage' }, containers: [{ name: 'app' }] },
      ],
    });
    expect(podUsage.get('gateway-6d9f7c8b5-abcde')).toEqual({ cpuMilli: 35, memoryMi: 95 });
    expect(podUsage.get('empty-containers')).toEqual({ cpuMilli: null, memoryMi: null });
    expect(podUsage.get('missing-usage')).toEqual({ cpuMilli: null, memoryMi: null });
    expect(indexNodeMetrics(null).size).toBe(0);
    expect(indexPodMetrics(undefined).size).toBe(0);
  });

  it('maps nodes with pools, roles, allocatable resources and metrics usage', () => {
    const usage = indexNodeMetrics({
      items: [
        { metadata: { name: 'ip-10-30-0-12' }, usage: { cpu: '42m', memory: '420Mi' } },
        { metadata: { name: 'unlabelled-node' }, usage: { cpu: '12345678n', memory: '430080Ki' } },
      ],
    });
    const mapped = mapNodes(nodes, usage);
    expect(mapped.map((node) => node.name)).toEqual(['ip-10-30-0-12', 'manager-cp', 'unlabelled-node']);
    expect(mapped[0]).toEqual({
      name: 'ip-10-30-0-12',
      pool: 'gateway',
      instanceType: 't3.micro',
      zone: 'ap-southeast-1a',
      internalIp: '10.30.0.12',
      roles: ['worker'],
      ready: true,
      allocatable: { cpuMilli: 2000, memoryMi: 1907 },
      usage: { cpuMilli: 42, memoryMi: 420 },
    });
    expect(mapped[1]).toEqual({
      name: 'manager-cp',
      pool: 'control-plane',
      instanceType: 't3.small',
      zone: 'ap-southeast-1b',
      internalIp: null,
      roles: ['control-plane'],
      ready: false,
      allocatable: { cpuMilli: 1750, memoryMi: 1600 },
      usage: null,
    });
    expect(mapped[2]).toEqual({
      name: 'unlabelled-node',
      pool: 'other',
      instanceType: null,
      zone: null,
      internalIp: null,
      roles: ['worker'],
      ready: true,
      allocatable: { cpuMilli: 0, memoryMi: 0 },
      usage: { cpuMilli: 12, memoryMi: 420 },
    });
  });

  it('maps pods with service, component, readiness, restarts and nullable usage', () => {
    const pods: KubePod[] = [
      {
        metadata: { name: 'gateway-6d9f7c8b5-abcde', labels: { 'app.kubernetes.io/component': 'gateway' } },
        spec: { nodeName: 'ip-10-30-0-12' },
        status: {
          phase: 'Running',
          conditions: [{ type: 'Ready', status: 'True' }],
          containerStatuses: [{ restartCount: 0 }],
        },
      },
      {
        metadata: { name: 'inventory-abc', labels: { 'app.kubernetes.io/component': 'inventory' } },
        spec: { nodeName: '' },
        status: {
          phase: 'Pending',
          conditions: [{ type: 'Ready', status: 'False' }],
          containerStatuses: [{ restartCount: 2 }, { restartCount: 1 }],
        },
      },
      {
        metadata: {
          name: 'ecommerce-gateway-nginx-xyz',
          labels: { 'app.kubernetes.io/name': 'ecommerce-gateway-nginx' },
        },
        spec: { nodeName: 'platform-node' },
        status: { phase: 'Running' },
      },
      {
        metadata: { name: 'migrate-gateway-123', labels: { 'app.kubernetes.io/component': 'migration' } },
        status: { phase: 'Succeeded' },
      },
      { metadata: { name: 'odd-pod', labels: { 'app.kubernetes.io/component': 'inventory' } }, status: {} },
    ];
    const usage = indexPodMetrics({
      items: [
        {
          metadata: { name: 'gateway-6d9f7c8b5-abcde' },
          containers: [
            { usage: { cpu: '20m', memory: '64Mi' } },
            { usage: { cpu: '15m', memory: '31Mi' } },
          ],
        },
        { metadata: { name: 'inventory-abc' }, containers: [{ usage: { cpu: '10m', memory: '20Mi' } }] },
      ],
    });
    const mapped = mapPods(pods, usage);
    expect(mapped.map((pod) => pod.name)).toEqual([
      'ecommerce-gateway-nginx-xyz',
      'gateway-6d9f7c8b5-abcde',
      'inventory-abc',
      'migrate-gateway-123',
      'odd-pod',
    ]);
    const byName = new Map(mapped.map((pod) => [pod.name, pod]));
    expect(byName.get('gateway-6d9f7c8b5-abcde')).toEqual({
      name: 'gateway-6d9f7c8b5-abcde',
      service: 'gateway',
      component: 'gateway',
      node: 'ip-10-30-0-12',
      phase: 'Running',
      ready: true,
      restarts: 0,
      cpuMilli: 35,
      memoryMi: 95,
    });
    expect(byName.get('inventory-abc')).toEqual({
      name: 'inventory-abc',
      service: 'inventory',
      component: 'inventory',
      node: null,
      phase: 'Pending',
      ready: false,
      restarts: 3,
      cpuMilli: 10,
      memoryMi: 20,
    });
    expect(byName.get('ecommerce-gateway-nginx-xyz')).toEqual({
      name: 'ecommerce-gateway-nginx-xyz',
      service: 'ingress',
      component: 'ingress',
      node: 'platform-node',
      phase: 'Running',
      ready: false,
      restarts: 0,
      cpuMilli: null,
      memoryMi: null,
    });
    expect(byName.get('migrate-gateway-123')).toMatchObject({
      service: 'other',
      component: 'migration',
      phase: 'Succeeded',
      cpuMilli: null,
      memoryMi: null,
    });
    expect(byName.get('odd-pod')).toMatchObject({
      service: 'inventory',
      component: 'inventory',
      phase: 'Unknown',
      ready: false,
      node: null,
    });
  });

  it('maps HPAs with replica counts, CPU target and current utilization fallbacks', () => {
    const hpas: KubeHpa[] = [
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
          desiredReplicas: 2,
          currentMetrics: [
            { type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: 84 } } },
          ],
        },
      },
      {
        metadata: { name: 'inventory-hpa' },
        spec: { maxReplicas: 3 },
        status: {},
      },
      {
        metadata: { name: 'odd-hpa' },
        spec: {
          scaleTargetRef: { kind: 'Deployment', name: 'odd' },
          minReplicas: 2,
          maxReplicas: 4,
          metrics: [{ type: 'Pods' }],
        },
        status: { currentMetrics: [{ type: 'Pods' }] },
      },
    ];
    const mapped = mapHpas(hpas);
    expect(mapped.map((hpa) => hpa.name)).toEqual(['gateway-hpa', 'inventory-hpa', 'odd-hpa']);
    expect(mapped[0]).toEqual({
      name: 'gateway-hpa',
      service: 'gateway',
      currentReplicas: 1,
      desiredReplicas: 2,
      minReplicas: 1,
      maxReplicas: 2,
      targetCpuUtilization: 60,
      currentCpuUtilization: 84,
    });
    expect(mapped[1]).toEqual({
      name: 'inventory-hpa',
      service: 'inventory',
      currentReplicas: 0,
      desiredReplicas: 0,
      minReplicas: 1,
      maxReplicas: 3,
      targetCpuUtilization: null,
      currentCpuUtilization: null,
    });
    expect(mapped[2]).toEqual({
      name: 'odd-hpa',
      service: null,
      currentReplicas: 0,
      desiredReplicas: 0,
      minReplicas: 2,
      maxReplicas: 4,
      targetCpuUtilization: null,
      currentCpuUtilization: null,
    });
  });

  it('maps deployments with default desired replicas and zeroed status fallbacks', () => {
    const deployments: KubeDeployment[] = [
      {
        metadata: { name: 'gateway', labels: { 'app.kubernetes.io/component': 'gateway' } },
        spec: { replicas: 2 },
        status: { readyReplicas: 1, availableReplicas: 1, updatedReplicas: 2 },
      },
      { metadata: { name: 'ecommerce-gateway-nginx' }, spec: {}, status: {} },
    ];
    expect(mapDeployments(deployments)).toEqual([
      { name: 'ecommerce-gateway-nginx', service: 'ingress', desired: 1, ready: 0, available: 0, updated: 0 },
      { name: 'gateway', service: 'gateway', desired: 2, ready: 1, available: 1, updated: 2 },
    ]);
  });

  it('maps events newest first with lower-case object kinds, inferred services and a 30 event cap', () => {
    const events: KubeEvent[] = [
      {
        metadata: { name: 'payments.123' },
        involvedObject: { kind: 'Deployment', name: 'payments' },
        type: 'Normal',
        reason: 'ScalingReplicaSet',
        message: 'Scaled up replica set payments-7c9d to 2',
        lastTimestamp: '2026-12-17T05:39:58.000Z',
      },
      {
        metadata: { name: 'gateway-pod.event' },
        involvedObject: { kind: 'Pod', name: 'gateway-6d9f-abc' },
        type: 'Warning',
        reason: 'BackOff',
        message: 'Back-off restarting failed container',
        eventTime: '2026-12-17T05:41:00.123456Z',
      },
      {
        metadata: { name: 'other.objects' },
        involvedObject: { kind: 'HorizontalPodAutoscaler', name: 'inventory-hpa' },
        reason: 'SuccessfulRescale',
        message: 'New size: 2',
        series: { lastObservedTime: '2026-12-17T05:40:30.000Z' },
      },
      {
        metadata: { name: 'payments.legacy' },
        involvedObject: { kind: 'ReplicaSet', name: 'payments-7c9d' },
        type: 'Normal',
        reason: 'SuccessfulCreate',
        note: 'Created pod: payments-7c9d-x',
        firstTimestamp: '2026-12-17T05:39:00.000Z',
        lastTimestamp: null,
      },
      {
        metadata: { name: 'node-event' },
        involvedObject: { kind: 'Node', name: 'ip-10-30-0-12' },
        message: 'NodeReady',
        lastTimestamp: null,
        eventTime: null,
        series: { lastObservedTime: null },
      },
    ];
    const mapped = mapEvents(events);
    expect(mapped.map((event) => event.reason)).toEqual([
      'BackOff',
      'SuccessfulRescale',
      'ScalingReplicaSet',
      'SuccessfulCreate',
      '',
    ]);
    expect(mapped[0]).toEqual({
      time: '2026-12-17T05:41:00.123Z',
      type: 'Warning',
      reason: 'BackOff',
      object: 'pod/gateway-6d9f-abc',
      message: 'Back-off restarting failed container',
      service: 'gateway',
    });
    expect(mapped[1]).toMatchObject({
      time: '2026-12-17T05:40:30.000Z',
      type: 'Normal',
      object: 'horizontalpodautoscaler/inventory-hpa',
      service: 'inventory',
    });
    expect(mapped[2]).toMatchObject({
      time: '2026-12-17T05:39:58.000Z',
      type: 'Normal',
      object: 'deployment/payments',
      service: 'payments',
    });
    expect(mapped[3]).toMatchObject({
      time: '2026-12-17T05:39:00.000Z',
      object: 'replicaset/payments-7c9d',
      message: 'Created pod: payments-7c9d-x',
      service: 'payments',
    });
    expect(mapped[4]).toMatchObject({ time: null, type: 'Normal', object: 'node/ip-10-30-0-12', service: null });

    const many = Array.from({ length: 32 }, (_, index) => ({
      metadata: { name: `gateway.event.${index}` },
      involvedObject: { kind: 'Pod', name: 'gateway-abc' },
      reason: `R${index}`,
      message: 'm',
      lastTimestamp: new Date(Date.UTC(2026, 11, 17, 5, 0, index)).toISOString(),
    }));
    const capped = mapEvents(many);
    expect(capped).toHaveLength(30);
    expect(capped[0].reason).toBe('R31');
    expect(capped[29].reason).toBe('R2');
    expect(mapEvents(many, 2).map((event) => event.reason)).toEqual(['R31', 'R30']);
  });
});

describe('Prometheus metrics mapping', () => {
  it('defines the seven fixed series in contract order with fixed PromQL', () => {
    expect(OPS_METRIC_DEFINITIONS.map((entry) => [entry.key, entry.label, entry.unit])).toEqual([
      ['gatewayRps', 'Gateway requests/s', 'req/s'],
      ['gatewayErrorPct', 'Gateway 5xx rate', '%'],
      ['gatewayP95Ms', 'Gateway p95 latency', 'ms'],
      ['inventoryRps', 'Inventory gRPC calls/s', 'req/s'],
      ['inventoryErrorPct', 'Inventory gRPC error rate', '%'],
      ['paymentsRps', 'Payments gRPC calls/s', 'req/s'],
      ['paymentsErrorPct', 'Payments gRPC error rate', '%'],
    ]);
    expect(OPS_METRIC_DEFINITIONS[0].query).toBe(
      'sum(rate(ecommerce_http_requests_total{namespace="ecommerce"}[1m]))',
    );
    expect(OPS_METRIC_DEFINITIONS[2].query).toBe(
      '1000 * histogram_quantile(0.95, sum by (le) (rate(ecommerce_http_request_duration_seconds_bucket{namespace="ecommerce"}[1m])))',
    );
    // Error numerators default to 0 so an error-free window renders 0% instead of "No samples".
    for (const index of [1, 4, 6]) {
      expect(OPS_METRIC_DEFINITIONS[index].query).toMatch(/^100 \* \(sum\(rate\([^)]*\)\) or vector\(0\)\) \/ clamp_min\(/);
    }
    expect(OPS_METRIC_DEFINITIONS[4].query).toContain('status!="ok"');
    expect(OPS_METRIC_DEFINITIONS[6].query).toContain('status!~"OK"');
    expect(OPS_METRIC_DEFINITIONS.every((entry) => entry.query.includes('namespace="ecommerce"'))).toBe(true);
  });

  it('maps query_range samples from seconds to epoch ms and non-finite values to null', () => {
    const payload = {
      status: 'success',
      data: {
        resultType: 'matrix',
        result: [
          {
            metric: {},
            values: [
              [1765940000, '12.5'],
              [1765940015, 'NaN'],
              [1765940030, '+Inf'],
              [1765940045, '0'],
              [1765940060, '3.25'],
            ],
          },
        ],
      },
    };
    expect(parsePrometheusRange(payload)).toEqual([
      [1765940000000, 12.5],
      [1765940015000, null],
      [1765940030000, null],
      [1765940045000, 0],
      [1765940060000, 3.25],
    ]);
    expect(parsePrometheusRange({ status: 'success', data: { result: [] } })).toEqual([]);
    expect(parsePrometheusRange({ status: 'success', data: { result: [{ values: [] }] } })).toEqual([]);
    expect(parsePrometheusRange({ status: 'success', data: { result: [{}] } })).toEqual([]);
  });

  it('throws on Prometheus error responses and malformed payloads', () => {
    expect(() => parsePrometheusRange({ status: 'error', error: 'bad_data: parse error' })).toThrow(
      'Prometheus query failed: bad_data: parse error',
    );
    expect(() => parsePrometheusRange({ status: 'error' })).toThrow('Prometheus query failed: query failed');
    expect(() => parsePrometheusRange({ status: 'success' })).toThrow('Prometheus query failed: missing result data');
    expect(() => parsePrometheusRange(null)).toThrow('Prometheus query failed');
  });
});

describe('log parsing and merging', () => {
  it('parses RFC3339Nano timestamps to ISO milliseconds', () => {
    expect(parseLogTimestamp('2026-12-17T05:40:01.123456789Z')).toBe('2026-12-17T05:40:01.123Z');
    expect(parseLogTimestamp('2026-12-17T05:40:02.5Z')).toBe('2026-12-17T05:40:02.500Z');
    expect(parseLogTimestamp('2026-12-17T05:40:03Z')).toBe('2026-12-17T05:40:03.000Z');
    expect(parseLogTimestamp('not-a-timestamp')).toBeNull();
    expect(parseLogTimestamp('2026-13-99T00:00:00Z')).toBeNull();
  });

  it('splits timestamped pod logs and keeps untimestamped lines intact', () => {
    const raw = [
      '2026-12-17T05:40:01.123456789Z [access] GET /api/products 200 12ms',
      '2026-12-17T05:40:02.5Z warning: something happened',
      'unstructured continuation line',
      '2026-12-17T05:40:03Z ',
      '',
    ].join('\n');
    expect(parsePodLogs('gateway-a', raw)).toEqual([
      { pod: 'gateway-a', timestamp: '2026-12-17T05:40:01.123Z', line: '[access] GET /api/products 200 12ms' },
      { pod: 'gateway-a', timestamp: '2026-12-17T05:40:02.500Z', line: 'warning: something happened' },
      { pod: 'gateway-a', timestamp: null, line: 'unstructured continuation line' },
      { pod: 'gateway-a', timestamp: '2026-12-17T05:40:03.000Z', line: '' },
    ]);
    expect(parsePodLogs('gateway-a', '')).toEqual([]);
    expect(parsePodLogs('gateway-a', '\n')).toEqual([]);
    expect(parsePodLogs('gateway-a', 'plain line\r\n')).toEqual([{ pod: 'gateway-a', timestamp: null, line: 'plain line' }]);
  });

  it('merges by timestamp ascending, keeps untimestamped lines first, breaks ties stably and keeps the last N', () => {
    const entries: OpsLogLine[] = [
      { pod: 'gateway-b', timestamp: '2026-12-17T05:40:02.000Z', line: 'b2' },
      { pod: 'gateway-a', timestamp: null, line: 'a-unstructured' },
      { pod: 'gateway-a', timestamp: '2026-12-17T05:40:01.000Z', line: 'a1' },
      { pod: 'gateway-b', timestamp: '2026-12-17T05:40:02.000Z', line: 'b2-tie' },
      { pod: 'gateway-a', timestamp: '2026-12-17T05:40:03.000Z', line: 'a3' },
    ];
    expect(mergeLogLines(entries, 10).map((entry) => entry.line)).toEqual([
      'a-unstructured',
      'a1',
      'b2',
      'b2-tie',
      'a3',
    ]);
    expect(mergeLogLines(entries, 3).map((entry) => entry.line)).toEqual(['b2', 'b2-tie', 'a3']);
    expect(mergeLogLines(entries, 1).map((entry) => entry.line)).toEqual(['a3']);
    expect(mergeLogLines(entries, 0)).toEqual([]);
    expect(mergeLogLines([], 20)).toEqual([]);
  });

  it('selects only running or ready pods for the requested service', () => {
    const gatewayPod: KubePod = {
      metadata: { name: 'gateway-abc', labels: { 'app.kubernetes.io/component': 'gateway' } },
      status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
    };
    const pendingPod: KubePod = {
      metadata: { name: 'gateway-pending', labels: {} },
      status: { phase: 'Pending', conditions: [{ type: 'Ready', status: 'False' }] },
    };
    const pendingReady: KubePod = {
      metadata: { name: 'gateway-pending-ready', labels: {} },
      status: { phase: 'Pending', conditions: [{ type: 'Ready', status: 'True' }] },
    };
    expect(podMatchesService(gatewayPod, 'gateway')).toBe(true);
    expect(podMatchesService(gatewayPod, 'inventory')).toBe(false);
    expect(podMatchesService(pendingPod, 'gateway')).toBe(true);
    expect(
      podMatchesService(
        { metadata: { name: 'weird', labels: { 'app.kubernetes.io/component': 'payments' } } },
        'payments',
      ),
    ).toBe(true);
    expect(
      podMatchesService(
        { metadata: { name: 'ecommerce-gateway-nginx-xyz', labels: { 'app.kubernetes.io/name': 'ecommerce-gateway-nginx' } } },
        'gateway',
      ),
    ).toBe(false);
    expect(isPodLogSource(gatewayPod)).toBe(true);
    expect(isPodLogSource(pendingPod)).toBe(false);
    expect(isPodLogSource(pendingReady)).toBe(true);
    expect(isPodLogSource({ status: { phase: 'Succeeded' } })).toBe(false);
  });
});

describe('ops query parameter parsing', () => {
  it('clamps metrics window to 5..60 minutes and defaults to 15', () => {
    expect(parseWindowMinutes(undefined)).toBe(DEFAULT_METRICS_WINDOW_MINUTES);
    expect(DEFAULT_METRICS_WINDOW_MINUTES).toBe(15);
    expect(parseWindowMinutes('')).toBe(15);
    expect(parseWindowMinutes('   ')).toBe(15);
    expect(parseWindowMinutes('abc')).toBe(15);
    expect(parseWindowMinutes(['15'])).toBe(15);
    expect(parseWindowMinutes('0')).toBe(5);
    expect(parseWindowMinutes('-10')).toBe(5);
    expect(parseWindowMinutes('5')).toBe(5);
    expect(parseWindowMinutes('12.6')).toBe(13);
    expect(parseWindowMinutes('60')).toBe(60);
    expect(parseWindowMinutes('999')).toBe(60);
  });

  it('clamps log lines to 20..200 and defaults to 120', () => {
    expect(parseLogLines(undefined)).toBe(DEFAULT_LOG_LINES);
    expect(DEFAULT_LOG_LINES).toBe(120);
    expect(parseLogLines('')).toBe(120);
    expect(parseLogLines('abc')).toBe(120);
    expect(parseLogLines('1')).toBe(20);
    expect(parseLogLines('20')).toBe(20);
    expect(parseLogLines('120')).toBe(120);
    expect(parseLogLines('200')).toBe(200);
    expect(parseLogLines('500')).toBe(200);
    expect(parseLogLines('199.6')).toBe(200);
  });

  it('accepts only gateway, inventory or payments as the log service', () => {
    expect(parseLogsService(undefined)).toBe('gateway');
    expect(parseLogsService(null)).toBe('gateway');
    expect(parseLogsService('')).toBe('gateway');
    expect(parseLogsService('   ')).toBe('gateway');
    expect(parseLogsService('gateway')).toBe('gateway');
    expect(parseLogsService(' inventory ')).toBe('inventory');
    expect(parseLogsService('payments')).toBe('payments');
    expect(parseLogsService('bogus')).toBeNull();
    expect(parseLogsService('GATEWAY')).toBeNull();
    expect(parseLogsService('gateway,inventory')).toBeNull();
    expect(parseLogsService(['gateway'])).toBeNull();
  });
});

describe('mapPods resource context', () => {
  it('sums container requests and limits so the dashboard can show per-pod CPU% and memory%', () => {
    const pods = [
      {
        metadata: { name: 'gateway-6d9f7c8b5-abcde', labels: { 'app.kubernetes.io/component': 'gateway' } },
        spec: {
          nodeName: 'ip-10-30-0-14',
          containers: [
            {
              resources: {
                requests: { cpu: '250m', memory: '128Mi' },
                limits: { cpu: '1000m', memory: '512Mi' },
              },
            },
            {
              resources: {
                requests: { cpu: '250m', memory: '64Mi' },
                limits: { cpu: '500m', memory: '128Mi' },
              },
            },
          ],
        },
        status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
      },
      {
        metadata: { name: 'inventory-pending', labels: { 'app.kubernetes.io/component': 'inventory' } },
        spec: { containers: [{ resources: { requests: { cpu: '500m', memory: '128Mi' } } }] },
        status: { phase: 'Pending' },
      },
      {
        metadata: { name: 'no-resources', labels: { 'app.kubernetes.io/component': 'payments' } },
        spec: { containers: [{ resources: {} }] },
        status: { phase: 'Pending' },
      },
    ];
    const usage = indexPodMetrics({ items: [] });
    const mapped = mapPods(pods, usage);
    const byName = new Map(mapped.map((pod) => [pod.name, pod]));
    expect(byName.get('gateway-6d9f7c8b5-abcde')).toMatchObject({
      requests: { cpuMilli: 500, memoryMi: 192 },
      limits: { cpuMilli: 1500, memoryMi: 640 },
    });
    expect(byName.get('inventory-pending')).toMatchObject({ requests: { cpuMilli: 500, memoryMi: 128 } });
    expect(byName.get('inventory-pending')?.limits).toBeUndefined();
    expect(byName.get('no-resources')?.requests).toBeUndefined();
    expect(byName.get('no-resources')?.limits).toBeUndefined();
  });
});
