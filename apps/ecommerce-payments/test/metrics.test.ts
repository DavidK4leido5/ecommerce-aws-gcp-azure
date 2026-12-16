import { status as GrpcStatus } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { describe, expect, it, vi } from 'vitest';
import type { Payment } from '@ecommerce/contracts';
import { HealthController } from '../src/health.controller';
import { grpcStatusName, metricsRegistry } from '../src/metrics';
import { PaymentsController } from '../src/payments.controller';
import type { PaymentsService } from '../src/payments.service';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST = { order_id: ORDER_ID, amount_cents: 2599, currency: 'USD', idempotency_key: 'idem-1' };
const PAYMENT: Payment = {
  id: 'payment-id',
  order_id: ORDER_ID,
  amount_cents: 2599,
  currency: 'USD',
  status: 'succeeded',
  provider: 'mock',
  provider_reference: `mock_${ORDER_ID}`,
  failure_reason: '',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:01.000Z',
};

function createController(overrides: Partial<Record<'createPayment' | 'getPayment', (...args: never[]) => Promise<Payment>>>) {
  const service = {
    createPayment: overrides.createPayment ?? vi.fn(async () => PAYMENT),
    getPayment: overrides.getPayment ?? vi.fn(async () => PAYMENT),
  };
  return new PaymentsController(service as unknown as PaymentsService);
}

describe('gRPC metrics', () => {
  it('records requests and duration for successful calls with the expected labels and buckets', async () => {
    const controller = createController({});

    const result = await controller.createPayment(REQUEST);

    expect(result).toEqual(PAYMENT);
    const output = await metricsRegistry.metrics();
    expect(output).toContain('ecommerce_grpc_requests_total{service="payments",method="CreatePayment",status="OK"} 1');
    expect(output).toContain(
      'ecommerce_grpc_request_duration_seconds_count{service="payments",method="CreatePayment",status="OK"} 1',
    );
    for (const le of ['0.005', '0.01', '0.025', '0.05', '0.1', '0.25', '0.5', '1', '2.5', '5']) {
      expect(output).toContain(
        `ecommerce_grpc_request_duration_seconds_bucket{le="${le}",service="payments",method="CreatePayment",status="OK"}`,
      );
    }
  });

  it('records RpcException status names and rethrows the error', async () => {
    const rpcError = new RpcException({ code: GrpcStatus.INVALID_ARGUMENT, message: 'order_id is required' });
    const controller = createController({
      createPayment: vi.fn(async () => {
        throw rpcError;
      }),
    });

    await expect(controller.createPayment({ ...REQUEST, order_id: '' })).rejects.toBe(rpcError);

    const output = await metricsRegistry.metrics();
    expect(output).toContain(
      'ecommerce_grpc_requests_total{service="payments",method="CreatePayment",status="INVALID_ARGUMENT"} 1',
    );
    expect(output).toContain(
      'ecommerce_grpc_request_duration_seconds_count{service="payments",method="CreatePayment",status="INVALID_ARGUMENT"} 1',
    );
  });

  it('records NOT_FOUND for GetPayment and maps unknown errors to INTERNAL', async () => {
    const controller = createController({
      getPayment: vi.fn(async () => {
        throw new RpcException({ code: GrpcStatus.NOT_FOUND, message: 'Payment not found' });
      }),
    });

    await expect(controller.getPayment({ order_id: ORDER_ID })).rejects.toBeInstanceOf(RpcException);

    const output = await metricsRegistry.metrics();
    expect(output).toContain(
      'ecommerce_grpc_requests_total{service="payments",method="GetPayment",status="NOT_FOUND"} 1',
    );
    expect(grpcStatusName(new RpcException({ code: GrpcStatus.ALREADY_EXISTS, message: 'x' }))).toBe('ALREADY_EXISTS');
    expect(grpcStatusName(new Error('boom'))).toBe('INTERNAL');
    expect(grpcStatusName('boom')).toBe('INTERNAL');
  });
});

describe('HealthController', () => {
  it('reports health and exposes prom-client metrics with default metrics collected', async () => {
    const controller = new HealthController();

    expect(controller.healthz()).toEqual({ status: 'ok', service: 'payments' });

    const output = await controller.metrics();
    expect(output).toContain('# HELP ecommerce_grpc_requests_total');
    expect(output).toContain('# TYPE ecommerce_grpc_request_duration_seconds histogram');
    expect(output).toContain('process_cpu_user_seconds_total');
  });
});
