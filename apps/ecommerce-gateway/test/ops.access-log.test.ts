import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MetricsRequestLike, MetricsResponseLike } from '../src/metrics/http-metrics.middleware';
import {
  ACCESS_LOG_MAX_SAMPLED_PER_SECOND,
  createAccessLogMiddleware,
  formatAccessLog,
} from '../src/ops/access-log.middleware';

interface TestRequest extends MetricsRequestLike {
  url?: string;
}

class FakeResponse extends EventEmitter implements MetricsResponseLike {
  constructor(public statusCode = 200) {
    super();
  }
}

function request(method: string, routePath?: string, url = '/ignored'): TestRequest {
  return routePath === undefined ? { method, url } : { method, route: { path: routePath }, url };
}

function createHarness(options: { maxPerSecond?: number; startAt?: number } = {}) {
  const clock = { now: options.startAt ?? 1_000 };
  const lines: string[] = [];
  const next = vi.fn();
  const middleware = createAccessLogMiddleware({
    maxPerSecond: options.maxPerSecond,
    now: () => clock.now,
    write: (line) => {
      lines.push(line);
    },
  });
  const emit = (req: TestRequest, status: number, durationMs = 0): void => {
    const response = new FakeResponse(status);
    middleware(req, response, next);
    clock.now += durationMs;
    response.emit('finish');
  };
  return { clock, lines, next, emit };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('formatAccessLog', () => {
  it('formats a concise one-line record', () => {
    expect(formatAccessLog('GET', '/api/products', 200, 12)).toBe('[access] GET /api/products 200 12ms');
    expect(formatAccessLog('POST', '/api/checkout', 500, 0)).toBe('[access] POST /api/checkout 500 0ms');
  });
});

describe('createAccessLogMiddleware', () => {
  it('logs matched routes with method, route pattern, status and duration and always calls next', () => {
    const { lines, next, emit } = createHarness();
    const req = request('GET', '/api/products');
    emit(req, 200, 12.4);
    emit(request('post', '/api/checkout'), 201, 0.6);
    emit(request('GET', '/api/orders/:id'), 404, 3);

    expect(next).toHaveBeenCalledTimes(3);
    expect(lines).toEqual([
      '[access] GET /api/products 200 12ms',
      '[access] POST /api/checkout 201 1ms',
      '[access] GET /api/orders/:id 404 3ms',
    ]);
  });

  it('logs route patterns instead of raw URLs, query strings or bodies', () => {
    const { lines, emit } = createHarness();
    emit(request('GET', '/api/orders/:id', '/api/orders/secret-order-id?token=super-secret'), 200, 2);
    // An unmatched 5xx has no Express route; only the literal 'unmatched' label is logged.
    emit(request('POST', undefined, '/api/unknown?token=super-secret'), 500, 4);
    const output = lines.join('\n');
    expect(lines).toEqual([
      '[access] GET /api/orders/:id 200 2ms',
      '[access] POST unmatched 500 4ms',
    ]);
    expect(output).not.toContain('secret-order-id');
    expect(output).not.toContain('super-secret');
    expect(output).not.toContain('token');
    expect(output).not.toContain('?');
  });

  it('skips /metrics, /api/ops, static assets and unmatched non-5xx requests', () => {
    const { lines, emit } = createHarness();
    emit(request('GET', '/metrics'), 200);
    emit(request('GET', '/metrics'), 500);
    emit(request('GET', '/api/ops/overview'), 200);
    emit(request('GET', '/api/ops/metrics'), 200);
    emit(request('GET', '/api/ops/logs'), 400);
    emit(request('GET', '/api/ops'), 200);
    emit(request('GET', undefined, '/'), 200);
    emit(request('GET', undefined, '/styles.css'), 200);
    emit(request('HEAD', undefined, '/app.js'), 200);
    emit(request('GET', undefined, '/missing.js'), 404);
    emit(request('POST', undefined, '/api/unknown'), 400);

    expect(lines).toEqual([]);
  });

  it('limits sampled non-5xx lines to 5 per rolling second', () => {
    expect(ACCESS_LOG_MAX_SAMPLED_PER_SECOND).toBe(5);
    const { clock, lines, emit } = createHarness({ startAt: 1_000 });
    const req = request('GET', '/api/products');
    for (let index = 0; index < 20; index += 1) emit(req, 200);
    expect(lines).toHaveLength(5);

    clock.now = 1_999;
    emit(req, 200);
    expect(lines).toHaveLength(5);

    clock.now = 2_001;
    for (let index = 0; index < 6; index += 1) emit(req, 200);
    // The first five lines aged out of the rolling second, so five more are allowed.
    expect(lines).toHaveLength(10);
    expect(lines.every((line) => line === '[access] GET /api/products 200 0ms')).toBe(true);
  });

  it('logs every 5xx line regardless of the sample budget, including unmatched 5xx', () => {
    const { lines, emit } = createHarness({ startAt: 5_000 });
    for (let index = 0; index < 10; index += 1) emit(request('GET', '/api/products'), 500, 1);
    for (let index = 0; index < 8; index += 1) emit(request('GET', '/api/products'), 200, 1);
    emit(request('POST', undefined, '/api/unknown'), 502, 1);
    emit(request('GET', '/api/products'), 503, 1);

    expect(lines.filter((line) => line.includes(' 500 '))).toHaveLength(10);
    expect(lines.filter((line) => line.includes(' 200 '))).toHaveLength(5);
    expect(lines.filter((line) => line.includes(' 502 '))).toEqual(['[access] POST unmatched 502 1ms']);
    expect(lines.filter((line) => line.includes(' 503 '))).toHaveLength(1);
    expect(lines).toHaveLength(17);
  });

  it('writes to console.log by default', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const middleware = createAccessLogMiddleware({ now: () => 2_000 });
    const response = new FakeResponse(200);
    middleware(request('GET', '/healthz'), response, () => undefined);
    response.emit('finish');
    expect(log).toHaveBeenCalledWith('[access] GET /healthz 200 0ms');
  });

  it('honors a custom sampling limit', () => {
    const { lines, emit } = createHarness({ maxPerSecond: 2, startAt: 10 });
    for (let index = 0; index < 5; index += 1) emit(request('GET', '/api/products'), 200);
    expect(lines).toHaveLength(2);
  });
});
