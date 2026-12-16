import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createHttpMetricsMiddleware, MetricsRequestLike, MetricsResponseLike, resolveRouteLabel } from '../src/metrics/http-metrics.middleware';
import { HTTP_DURATION_BUCKETS, MetricsService } from '../src/metrics/metrics.service';
import { CheckoutResult } from '../src/metrics/metrics.types';

const CHECKOUT_RESULTS: CheckoutResult[] = [
  'success',
  'payment_declined',
  'insufficient_stock',
  'product_not_found',
  'validation_error',
  'service_error',
];

class FakeResponse extends EventEmitter implements MetricsResponseLike {
  constructor(public statusCode = 200) {
    super();
  }
}

describe('MetricsService', () => {
  it('exposes HTTP counters and duration histogram with the documented labels and buckets', async () => {
    const metrics = new MetricsService();
    metrics.observeHttp('GET', '/api/products', 200, 0.012);
    metrics.observeHttp('GET', '/api/products', 200, 0.02);
    metrics.observeHttp('POST', '/api/checkout', 409, 0.03);
    const text = await metrics.render();

    expect(text).toContain('# HELP ecommerce_http_requests_total');
    expect(text).toContain('ecommerce_http_requests_total{method="GET",route="/api/products",status="200",service="gateway"} 2');
    expect(text).toContain('ecommerce_http_requests_total{method="POST",route="/api/checkout",status="409",service="gateway"} 1');

    expect(HTTP_DURATION_BUCKETS).toEqual([0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]);
    const bucketLines = text
      .split('\n')
      .filter((line) => line.startsWith('ecommerce_http_request_duration_seconds_bucket{le=') && line.includes('route="/api/products"'));
    const leValues = bucketLines.map((line) => /le="([^"]+)"/.exec(line)?.[1]);
    expect(leValues).toEqual([...HTTP_DURATION_BUCKETS.map(String), '+Inf']);
    expect(bucketLines.every((line) => line.includes('service="gateway"') && / [0-9]+$/.test(line))).toBe(true);
    // Histogram buckets are cumulative: 0.012s and 0.02s fall into le=0.025 and above.
    const bucketCounts = bucketLines.map((line) => Number(line.split(' ').at(-1)));
    expect(bucketCounts.slice(0, 2)).toEqual([0, 0]);
    expect(bucketCounts.slice(2)).toEqual([2, 2, 2, 2, 2, 2, 2, 2, 2]);

    const countLine = text.split('\n').find((line) => line.startsWith('ecommerce_http_request_duration_seconds_count{') && line.includes('route="/api/products"'));
    expect(countLine).toContain('method="GET"');
    expect(countLine).toContain('status="200"');
    expect(countLine).toContain('service="gateway"');
    expect(countLine?.endsWith(' 2')).toBe(true);

    const sumLine = text.split('\n').find((line) => line.startsWith('ecommerce_http_request_duration_seconds_sum{') && line.includes('route="/api/products"'));
    expect(Number(sumLine?.split(' ').at(-1))).toBeCloseTo(0.032, 6);
  });

  it('counts checkout outcomes by result', async () => {
    const metrics = new MetricsService();
    for (const result of CHECKOUT_RESULTS) {
      metrics.recordCheckout(result);
      metrics.recordCheckout(result);
    }
    const text = await metrics.render();
    for (const result of CHECKOUT_RESULTS) {
      expect(text).toContain('ecommerce_checkout_total{result="' + result + '",service="gateway"} 2');
    }
  });

  it('collects default process metrics once and labels them with service=gateway', async () => {
    const metrics = new MetricsService();
    const first = await metrics.render();
    const second = await metrics.render();

    for (const text of [first, second]) {
      const cpuLines = text.split('\n').filter((line) => line.startsWith('process_cpu_seconds_total{'));
      expect(cpuLines).toHaveLength(1);
      expect(cpuLines[0]).toContain('service="gateway"');
      expect(text).toContain('process_resident_memory_bytes{service="gateway"}');
      expect(text).toContain('nodejs_version_info{');
    }
    expect(metrics.contentType).toContain('text/plain');
  });

  it('keeps each MetricsService registry isolated', async () => {
    const first = new MetricsService();
    first.observeHttp('GET', '/api/products', 200, 0.001);
    first.recordCheckout('success');
    const second = new MetricsService();
    const text = await second.render();
    expect(text).not.toMatch(/^ecommerce_http_requests_total\{/m);
    expect(text).not.toMatch(/^ecommerce_checkout_total\{/m);
    expect(text).not.toMatch(/^ecommerce_http_request_duration_seconds_bucket\{/m);
  });
});

describe('resolveRouteLabel', () => {
  it('uses matched Express route patterns rather than raw URLs', () => {
    expect(resolveRouteLabel({ method: 'GET', route: { path: '/api/orders/:id' } }, 200)).toBe('/api/orders/:id');
    expect(resolveRouteLabel({ method: 'POST', route: { path: '/api/checkout' } }, 201)).toBe('/api/checkout');
    expect(resolveRouteLabel({ method: 'GET', route: { path: '/api/products' } }, 502)).toBe('/api/products');
  });

  it('maps unmatched requests to unmatched, including 404s', () => {
    expect(resolveRouteLabel({ method: 'GET' }, 404)).toBe('unmatched');
    expect(resolveRouteLabel({ method: 'GET', route: {} }, 404)).toBe('unmatched');
    expect(resolveRouteLabel({ method: 'POST' }, 400)).toBe('unmatched');
    expect(resolveRouteLabel({ method: 'GET' }, 500)).toBe('unmatched');
    expect(resolveRouteLabel({ method: 'GET', route: { path: '' } }, 200)).toBe('static');
    expect(resolveRouteLabel({ method: 'GET', route: { path: ['/a'] } }, 200)).toBe('static');
  });

  it('collapses successful static asset requests to static', () => {
    expect(resolveRouteLabel({ method: 'GET' }, 200)).toBe('static');
    expect(resolveRouteLabel({ method: 'HEAD' }, 200)).toBe('static');
    expect(resolveRouteLabel({ method: 'GET' }, 304)).toBe('static');
    expect(resolveRouteLabel({ method: 'GET' }, 404)).toBe('unmatched');
  });
});

describe('createHttpMetricsMiddleware', () => {
  it('records one observation per finished request with method, route pattern, status and duration', () => {
    const observeHttp = vi.fn();
    const middleware = createHttpMetricsMiddleware({ observeHttp });
    const request: MetricsRequestLike = { method: 'get', route: { path: '/api/orders/:id' } };
    const response = new FakeResponse(404);
    const next = vi.fn();

    middleware(request, response, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(observeHttp).not.toHaveBeenCalled();

    response.emit('finish');
    expect(observeHttp).toHaveBeenCalledTimes(1);
    const [method, route, status, duration] = observeHttp.mock.calls[0];
    expect(method).toBe('GET');
    expect(route).toBe('/api/orders/:id');
    expect(status).toBe(404);
    expect(typeof duration).toBe('number');
    expect(duration).toBeGreaterThanOrEqual(0);
    expect(duration).toBeLessThan(5);
  });

  it('labels unmatched 404s and static assets without raw paths', () => {
    const observeHttp = vi.fn();
    const middleware = createHttpMetricsMiddleware({ observeHttp });

    const missing = new FakeResponse(404);
    middleware({ method: 'GET', url: '/api/orders/secret-id' } as MetricsRequestLike, missing, vi.fn());
    missing.emit('finish');

    const asset = new FakeResponse(200);
    middleware({ method: 'GET', url: '/styles.css' } as MetricsRequestLike, asset, vi.fn());
    asset.emit('finish');

    expect(observeHttp.mock.calls.map((call) => [call[0], call[1], call[2]])).toEqual([
      ['GET', 'unmatched', 404],
      ['GET', 'static', 200],
    ]);
  });

  it('normalizes missing methods to UNKNOWN', () => {
    const observeHttp = vi.fn();
    const middleware = createHttpMetricsMiddleware({ observeHttp });
    const response = new FakeResponse(404);
    middleware({}, response, vi.fn());
    response.emit('finish');
    expect(observeHttp).toHaveBeenCalledWith('UNKNOWN', 'unmatched', 404, expect.any(Number));
  });
});