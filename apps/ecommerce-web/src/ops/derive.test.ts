// Focused checks for the non-trivial logic behind the live console: snapshot diffing, event
// merging/de-duping and HPA/VPS summary state. Run with: pnpm --filter @ecommerce/web test

import { describe, expect, it } from 'vitest';
import {
  buildKpis,
  buildPools,
  diffOverviews,
  backendEventDirection,
  backendEventKey,
  backendEventToActivity,
  formatMetricValue,
  isActivityEvent,
  isAutoscalingNow,
  latestValue,
  mergeActivity,
  podsOnNode,
  shortPodName,
  type ActivityDraft,
} from './derive';
import { appendCpuSamples } from './derive';
import type { ActivityEvent, NodePool, OpsEvent, OpsHpa, OpsNode, OpsOverview, OpsPod, PodService, ServiceName } from './types';

function node(name: string, pool: NodePool, overrides: Partial<OpsNode> = {}): OpsNode {
  return {
    name,
    pool,
    instanceType: 't3.small',
    zone: 'ap-southeast-1a',
    internalIp: name.replace('ip-', '').replaceAll('-', '.'),
    roles: ['worker'],
    ready: true,
    allocatable: { cpuMilli: 2000, memoryMi: 1900 },
    usage: { cpuMilli: 100, memoryMi: 500 },
    ...overrides,
  };
}

function pod(name: string, service: PodService, nodeName: string | null, overrides: Partial<OpsPod> = {}): OpsPod {
  return {
    name,
    service,
    component: service,
    node: nodeName,
    phase: 'Running',
    ready: true,
    restarts: 0,
    cpuMilli: 450,
    memoryMi: 120,
    requests: { cpuMilli: 750, memoryMi: 512 },
    limits: { cpuMilli: 1500, memoryMi: 1024 },
    ...overrides,
  };
}

function hpa(service: ServiceName, current: number, desired: number, overrides: Partial<OpsHpa> = {}): OpsHpa {
  return {
    name: service + '-hpa',
    service,
    currentReplicas: current,
    desiredReplicas: desired,
    minReplicas: 2,
    maxReplicas: 4,
    targetCpuUtilization: 60,
    currentCpuUtilization: 24,
    ...overrides,
  };
}

const BASELINE_NODES = [
  node('ip-10-30-0-10', 'control-plane', { instanceType: 't3.small', roles: ['control-plane'] }),
  node('ip-10-30-0-20', 'platform', { instanceType: 't3.small' }),
  node('ip-10-30-1-11', 'gateway'),
  node('ip-10-30-1-12', 'inventory'),
  node('ip-10-30-1-13', 'payments'),
];

function baseline(): OpsOverview {
  return {
    timestamp: '2026-12-17T05:40:00.000Z',
    namespace: 'ecommerce',
    prometheus: { configured: true, reachable: true },
    nodes: BASELINE_NODES.map((item) => ({ ...item })),
    pods: [
      pod('gateway-6d9f-abcde', 'gateway', 'ip-10-30-1-11'),
      pod('gateway-6d9f-55555', 'gateway', 'ip-10-30-1-11'),
      pod('inventory-6d9f-11111', 'inventory', 'ip-10-30-1-12'),
      pod('inventory-6d9f-66666', 'inventory', 'ip-10-30-1-12'),
      pod('payments-6d9f-22222', 'payments', 'ip-10-30-1-13'),
      pod('payments-6d9f-33333', 'payments', 'ip-10-30-1-13'),
      pod('ngf-7c9d-33333', 'ingress', 'ip-10-30-0-20'),
    ],
    hpas: [hpa('gateway', 2, 2), hpa('inventory', 2, 2), hpa('payments', 2, 2)],
    deployments: [],
    events: [],
  };
}

function scaled(): OpsOverview {
  const next = baseline();
  next.timestamp = '2026-12-17T05:40:02.000Z';
  next.nodes.push(node('ip-10-30-2-88', 'payments', { zone: 'ap-southeast-1b' }));
  next.pods.push(pod('payments-7c9d-44444', 'payments', 'ip-10-30-2-88'));
  next.hpas = [hpa('gateway', 2, 2), hpa('inventory', 2, 2), hpa('payments', 3, 3)];
  return next;
}

describe('diffOverviews', () => {
  it('emits pod count, VPS count with the new node, and new-pod events', () => {
    const diff = diffOverviews(baseline(), scaled(), 1765940402000);
    expect(diff.addedNodes).toEqual(['ip-10-30-2-88']);
    expect(diff.events.map((event) => event.title)).toEqual([
      'payments pods 2 → 3',
      'payments VPS 1 → 2',
      'payments pod 44444 created',
    ]);
    expect(diff.events[0]).toMatchObject({ direction: 'up', service: 'payments' });
    expect(diff.events[0].detail).toContain('new pod 44444');
    expect(diff.events[0].detail).toContain('desired 3');
    expect(diff.events[1]).toMatchObject({ direction: 'up', service: 'payments' });
    expect(diff.events[1].detail).toBe('new node ip-10-30-2-88');
    expect(diff.events[2].detail).toContain('phase Running');
  });

  it('is silent for an identical snapshot and keeps the first snapshot as the seed', () => {
    const diff = diffOverviews(baseline(), baseline(), 1000);
    expect(diff.events).toEqual([]);
    expect(diff.addedNodes).toEqual([]);
  });

  it('reports scale-down events, including removed node and pod names', () => {
    const diff = diffOverviews(scaled(), baseline(), 2000);
    expect(diff.addedNodes).toEqual([]);
    expect(diff.events.map((event) => event.title)).toEqual([
      'payments pods 3 → 2',
      'payments VPS 2 → 1',
      'payments pod 44444 removed',
    ]);
    expect(diff.events.map((event) => event.direction)).toEqual(['down', 'down', 'down']);
    expect(diff.events[1].detail).toBe('node ip-10-30-2-88 removed');
  });

  it('combines a ready+phase transition into one up event', () => {
    const previous = baseline();
    previous.pods = previous.pods.map((item) =>
      item.name === 'gateway-6d9f-abcde' ? { ...item, phase: 'Pending', ready: false, node: null } : item,
    );
    const next = baseline();
    const diff = diffOverviews(previous, next, 3000);
    expect(diff.events).toHaveLength(1);
    expect(diff.events[0]).toMatchObject({
      direction: 'up',
      service: 'gateway',
      title: 'gateway pod abcde Pending → Running',
      detail: 'now ready',
    });
  });

  it('emits a readiness-only transition when the phase stays the same', () => {
    const previous = baseline();
    previous.pods = previous.pods.map((item) =>
      item.name === 'inventory-6d9f-11111' ? { ...item, ready: false } : item,
    );
    const diff = diffOverviews(previous, baseline(), 4000);
    expect(diff.events).toHaveLength(1);
    expect(diff.events[0]).toMatchObject({ direction: 'up', title: 'inventory pod 11111 ready', detail: 'phase Running' });
  });
});

function activity(id: string, at: number | null, seq: number, overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    id,
    seq,
    at,
    direction: 'info',
    source: 'live',
    service: null,
    title: id,
    detail: null,
    ...overrides,
  };
}

describe('mergeActivity', () => {
  it('sorts newest first, de-dupes by id, and caps the feed', () => {
    const previous = [activity('a', 300, 1), activity('b', 200, 2), activity('c', null, 3)];
    const additions = [activity('a', 300, 4), activity('new', 400, 5)];
    const merged = mergeActivity(previous, additions, 3);
    expect(merged.map((event) => event.id)).toEqual(['new', 'a', 'b']);
  });

  it('keeps same-timestamp events in insertion order (seq ascending)', () => {
    const merged = mergeActivity([], [activity('first', 100, 1), activity('second', 100, 2), activity('third', 100, 3)]);
    expect(merged.map((event) => event.id)).toEqual(['first', 'second', 'third']);
  });

  it('places events without timestamps at the end', () => {
    const merged = mergeActivity([], [activity('no-time', null, 1), activity('timed', 50, 2)]);
    expect(merged.map((event) => event.id)).toEqual(['timed', 'no-time']);
  });
});

describe('Kubernetes event conversion', () => {
  const scaledUp: OpsEvent = {
    time: '2026-12-17T05:39:58.000Z',
    type: 'Normal',
    reason: 'ScalingReplicaSet',
    object: 'deployment/payments',
    message: 'Scaled up replica set payments-7c9d to 2',
    service: 'payments',
  };

  it('keeps scaling reasons and warnings, drops unrelated noise', () => {
    expect(isActivityEvent(scaledUp)).toBe(true);
    expect(isActivityEvent({ ...scaledUp, reason: 'SuccessfulCreate', message: 'Created pod: payments-7c9d-44444' })).toBe(true);
    expect(isActivityEvent({ ...scaledUp, reason: 'Pulled', type: 'Normal', message: 'Successfully pulled image' })).toBe(false);
    // FailedScheduling is in the scaling allow-list, so a warning with that reason is kept.
    expect(isActivityEvent({ ...scaledUp, reason: 'FailedScheduling', type: 'Warning', message: '0/5 nodes available' })).toBe(true);
  });

  it('classifies scale up, scale down and warnings', () => {
    expect(backendEventDirection(scaledUp)).toBe('up');
    expect(backendEventDirection({ ...scaledUp, message: 'Scaled down replica set payments-7c9d to 1' })).toBe('down');
    expect(backendEventDirection({ ...scaledUp, type: 'Warning', reason: 'FailedCreate' })).toBe('warn');
  });

  it('builds stable keys so repeated snapshot events de-dupe', () => {
    expect(backendEventKey(scaledUp)).toBe(backendEventKey({ ...scaledUp }));
    expect(backendEventKey(scaledUp)).not.toBe(backendEventKey({ ...scaledUp, message: 'Scaled up replica set payments-7c9d to 3' }));
    const converted = backendEventToActivity(scaledUp, 7);
    expect(converted).toMatchObject({
      id: 'cluster-7',
      seq: 7,
      direction: 'up',
      source: 'cluster',
      service: 'payments',
      title: 'Scaled up replica set payments-7c9d to 2',
      detail: 'deployment/payments · ScalingReplicaSet',
    });
    expect(converted.at).toBe(Date.parse(scaledUp.time as string));
  });
});

describe('autoscaling state', () => {
  it('derives per-pool VPS, pod-per-VPS and scaling labels', () => {
    const basePools = buildPools(baseline());
    expect(basePools.map((pool) => pool.perVpsLabel)).toEqual(['up to 2 pods / VPS', 'up to 2 pods / VPS', 'up to 2 pods / VPS']);
    expect(isAutoscalingNow(baseline())).toBe(false);
    expect(basePools.every((pool) => !pool.scaling)).toBe(true);

    const scaledPools = buildPools(scaled());
    const payments = scaledPools.find((pool) => pool.service === 'payments');
    expect(payments?.nodes).toHaveLength(2);
    expect(payments?.perVpsLabel).toBe('up to 2 pods / VPS');
    expect(payments?.scaling).toBe(true);
    expect(payments?.scalingLabel).toBe('Scaled out · 2 VPS');
    expect(isAutoscalingNow(scaled())).toBe(true);
  });

  it('flags an HPA whose desired replicas exceed the running baseline pods as scaling to a higher count', () => {
    const overview = baseline();
    overview.hpas = [hpa('gateway', 2, 2), hpa('inventory', 2, 2), hpa('payments', 2, 3, { currentCpuUtilization: 88 })];
    const payments = buildPools(overview).find((pool) => pool.service === 'payments');
    expect(payments?.scalingLabel).toBe('Scaling to 3');
    expect(isAutoscalingNow(overview)).toBe(true);
  });

  it('keeps the two baseline pods on one VPS without scaling and counts both on the node', () => {
    const overview = baseline();
    const payments = buildPools(overview).find((pool) => pool.service === 'payments');
    expect(payments?.hpa?.minReplicas).toBe(2);
    expect(payments?.nodes).toHaveLength(1);
    expect(payments?.pods).toHaveLength(2);
    expect(podsOnNode(payments?.pods ?? [], 'ip-10-30-1-13')).toHaveLength(2);
    expect(payments?.readyPods).toBe(2);
    expect(payments?.runningPods).toBe(2);
    expect(payments?.scaling).toBe(false);
    expect(payments?.scalingLabel).toBeNull();
    expect(isAutoscalingNow(overview)).toBe(false);
  });

  it('treats a 3rd Pending replica as scaling, then two VPS as scaled out', () => {
    const pending = baseline();
    pending.pods.push(pod('payments-6d9f-44444', 'payments', null, { phase: 'Pending', ready: false }));
    pending.hpas = [hpa('gateway', 2, 2), hpa('inventory', 2, 2), hpa('payments', 3, 3)];
    const scaling = buildPools(pending).find((pool) => pool.service === 'payments');
    expect(scaling?.nodes).toHaveLength(1);
    expect(scaling?.runningPods).toBe(2);
    expect(scaling?.scalingLabel).toBe('Scaling to 3');
    expect(isAutoscalingNow(pending)).toBe(true);

    const spread = baseline();
    spread.nodes.push(node('ip-10-30-2-88', 'payments'));
    spread.pods.push(pod('payments-6d9f-44444', 'payments', 'ip-10-30-2-88'));
    spread.hpas = [hpa('gateway', 2, 2), hpa('inventory', 2, 2), hpa('payments', 3, 3)];
    const scaledOut = buildPools(spread).find((pool) => pool.service === 'payments');
    expect(scaledOut?.nodes).toHaveLength(2);
    expect(scaledOut?.runningPods).toBe(3);
    expect(scaledOut?.scalingLabel).toBe('Scaled out · 2 VPS');
    expect(isAutoscalingNow(spread)).toBe(true);
  });

  it('sums KPIs, falls back to the documented 3/6 VPS envelope, and tolerates null metrics', () => {
    const base = buildKpis(baseline(), null);
    expect(base.serviceVps).toBe(3);
    expect(base.vpsBaseline).toBe(3);
    expect(base.vpsMax).toBe(6);
    expect(base.runningPods).toBe(6);
    expect(base.hpaCurrent).toBe(6);
    expect(base.hpaDesired).toBe(6);
    expect(base.scalingNow).toBe(false);

    const kpis = buildKpis(scaled(), null);
    expect(kpis.serviceVps).toBe(4);
    expect(kpis.vpsBaseline).toBe(3);
    expect(kpis.vpsMax).toBe(6);
    expect(kpis.runningPods).toBe(7);
    expect(kpis.readyPods).toBe(7);
    expect(kpis.totalAppPods).toBe(7);
    expect(kpis.hpaCurrent).toBe(7);
    expect(kpis.hpaDesired).toBe(7);
    expect(kpis.gatewayRps).toBeNull();
    expect(kpis.scalingNow).toBe(true);

    const empty = buildKpis(null, null);
    expect(empty.serviceVps).toBeNull();
    expect(empty.vpsBaseline).toBe(3);
    expect(empty.vpsMax).toBe(6);
    expect(empty.hpaCurrent).toBeNull();
  });
});

describe('small helpers', () => {
  it('picks the latest non-null metric sample', () => {
    expect(latestValue([[1, 2], [2, null], [3, 4.5], [4, null]])).toBe(4.5);
    expect(latestValue([[1, null], [2, null]])).toBeNull();
    expect(latestValue([])).toBeNull();
  });

  it('formats metrics and pod names without inventing values', () => {
    expect(formatMetricValue(null, 'req/s')).toBe('-');
    expect(formatMetricValue(0, '%')).toBe('0.00');
    expect(formatMetricValue(12.5, 'req/s')).toBe('12.5');
    expect(formatMetricValue(1250, 'ms')).toBe('1,250');
    expect(shortPodName('payments-7c9d-44444')).toBe('44444');
  });

  it('caps the browser-local CPU trail at 30 samples per pool', () => {
    let samples = { gateway: [], inventory: [], payments: [] } as ReturnType<typeof appendCpuSamples>;
    for (let index = 0; index < 35; index += 1) {
      const overview = baseline();
      overview.hpas = [hpa('gateway', 2, 2, { currentCpuUtilization: index }), hpa('inventory', 2, 2), hpa('payments', 2, 2)];
      samples = appendCpuSamples(samples, overview, index);
    }
    expect(samples.gateway).toHaveLength(30);
    expect(samples.gateway[0]).toEqual({ t: 5, v: 5 });
    expect(samples.gateway[29]).toEqual({ t: 34, v: 34 });
    expect(samples.inventory).toHaveLength(30);
  });

  it('keeps drafts and ActivityEvent shapes compatible', () => {
    const draft: ActivityDraft = { at: 1, direction: 'up', service: 'gateway', title: 'x', detail: null };
    expect(draft.title).toBe('x');
  });
});
