import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { RpcException } from '@nestjs/microservices';
import { register } from 'prom-client';
import { HealthController } from '../src/health.controller';
import { InventoryController } from '../src/inventory/inventory.controller';
import { InventoryService } from '../src/inventory/inventory.service';
import { renderMetrics, trackGrpcRequest } from '../src/metrics';
import { InMemoryInventoryRepository } from './in-memory-inventory.repository';

const productA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const expectedBuckets = ['0.005', '0.01', '0.025', '0.05', '0.1', '0.25', '0.5', '1', '2.5', '5'];

function lines(body: string): string[] {
  return body.split('\n');
}

function counterLine(body: string, method: string, status: 'ok' | 'error'): string | undefined {
  return lines(body).find(
    (line) =>
      line.startsWith('ecommerce_grpc_requests_total{') &&
      line.includes(`method="${method}"`) &&
      line.includes(`status="${status}"`) &&
      line.includes('service="inventory"'),
  );
}

function histogramLines(
  body: string,
  method: string,
  status: 'ok' | 'error',
  suffix: 'bucket' | 'count' | 'sum',
): string[] {
  const prefix = `ecommerce_grpc_request_duration_seconds_${suffix}{`;
  return lines(body).filter(
    (line) =>
      line.startsWith(prefix) &&
      line.includes(`method="${method}"`) &&
      line.includes(`status="${status}"`) &&
      line.includes('service="inventory"'),
  );
}

function sampleValue(line: string): number {
  return Number(line.trim().split(' ').pop());
}

function bucketBound(line: string): string {
  const start = line.indexOf('le="');
  const end = line.indexOf('"', start + 4);
  return start === -1 || end === -1 ? '' : line.slice(start + 4, end);
}

describe('HTTP health and metrics endpoints', () => {
  it('GET /healthz returns the static ok payload', () => {
    const controller = new HealthController();
    expect(controller.healthz()).toEqual({ status: 'ok', service: 'inventory' });
  });

  it('GET /metrics sends prom-client output with the registry content type and default metrics', async () => {
    const headers: Record<string, string> = {};
    let body = '';
    const controller = new HealthController();
    await controller.metrics({
      setHeader: (name, value) => {
        headers[name] = value;
      },
      send: (chunk) => {
        body = chunk;
      },
    });

    expect(headers['Content-Type']).toBe(register.contentType);
    expect(body).toContain('process_cpu_user_seconds_total');
    expect(body).toContain('# TYPE ecommerce_grpc_requests_total counter');
    expect(body).toContain('# TYPE ecommerce_grpc_request_duration_seconds histogram');
  });
});

describe('gRPC metrics instrumentation', () => {
  it('records ok requests on the counter and duration histogram', async () => {
    await expect(trackGrpcRequest('TestSuccess', async () => 42)).resolves.toBe(42);
    const { body } = await renderMetrics();

    const counter = counterLine(body, 'TestSuccess', 'ok');
    expect(counter).toBeDefined();
    expect(sampleValue(counter as string)).toBe(1);

    const buckets = histogramLines(body, 'TestSuccess', 'ok', 'bucket');
    expect(buckets.map(bucketBound)).toEqual(expect.arrayContaining(expectedBuckets));
    const count = histogramLines(body, 'TestSuccess', 'ok', 'count');
    expect(count).toHaveLength(1);
    expect(sampleValue(count[0])).toBe(1);
    expect(histogramLines(body, 'TestSuccess', 'ok', 'sum')).toHaveLength(1);
    expect(counterLine(body, 'TestSuccess', 'error')).toBeUndefined();
  });

  it('records failed requests with status="error", rethrows, and does not count them as ok', async () => {
    const failure = new Error('handler exploded');
    await expect(
      trackGrpcRequest('TestFailure', async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    const { body } = await renderMetrics();

    const counter = counterLine(body, 'TestFailure', 'error');
    expect(counter).toBeDefined();
    expect(sampleValue(counter as string)).toBe(1);
    expect(counterLine(body, 'TestFailure', 'ok')).toBeUndefined();
    const count = histogramLines(body, 'TestFailure', 'error', 'count');
    expect(count).toHaveLength(1);
    expect(sampleValue(count[0])).toBe(1);
    expect(histogramLines(body, 'TestFailure', 'ok', 'bucket')).toHaveLength(0);
  });

  it('instruments every gRPC controller method boundary with the gRPC method name', async () => {
    const repository = new InMemoryInventoryRepository();
    repository.seedStock(productA, 10);
    const controller = new InventoryController(new InventoryService(repository));

    await expect(controller.getStock({ product_ids: [productA] })).resolves.toEqual({
      items: [{ product_id: productA, available: 10, reserved: 0 }],
    });
    await expect(
      controller.reserveStock({ order_id: '', items: [] }),
    ).rejects.toBeInstanceOf(RpcException);

    const { body } = await renderMetrics();
    const getStockOk = counterLine(body, 'GetStock', 'ok');
    expect(getStockOk).toBeDefined();
    expect(sampleValue(getStockOk as string)).toBeGreaterThanOrEqual(1);
    const reserveError = counterLine(body, 'ReserveStock', 'error');
    expect(reserveError).toBeDefined();
    expect(sampleValue(reserveError as string)).toBeGreaterThanOrEqual(1);
    expect(histogramLines(body, 'ReserveStock', 'error', 'count')).toHaveLength(1);
  });
});
