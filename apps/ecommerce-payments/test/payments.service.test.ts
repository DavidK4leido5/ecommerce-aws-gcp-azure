import { randomUUID } from 'node:crypto';
import { status as GrpcStatus } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { describe, expect, it, vi } from 'vitest';
import type { CreatePaymentRequest } from '@ecommerce/contracts';
import type { MockPaymentOutcome } from '../src/config';
import type { PaymentRow } from '../src/db/schema';
import { PaymentsService } from '../src/payments.service';
import { MOCK_DECLINED_REASON, MockPaymentProvider } from '../src/providers/mock-payment.provider';
import type { PaymentProvider, PaymentProviderRequest, PaymentProviderResult } from '../src/providers/payment-provider';
import type { InsertPendingResult, NewPayment, PaymentUpdate, PaymentsRepository } from '../src/repositories/payments.repository';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORDER_ID = '22222222-2222-4222-8222-222222222222';
const CREATED_AT = new Date('2026-01-01T00:00:00.000Z');
const UPDATED_AT = new Date('2026-01-01T00:00:01.000Z');

function copy(row: PaymentRow | undefined): PaymentRow | null {
  return row ? { ...row } : null;
}

function makeRow(overrides: Partial<PaymentRow> = {}): PaymentRow {
  return {
    id: randomUUID(),
    orderId: ORDER_ID,
    amountCents: 1000,
    currency: 'USD',
    provider: 'mock',
    providerReference: '',
    status: 'pending',
    failureReason: '',
    idempotencyKey: 'key-1',
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

class InMemoryPaymentsRepository implements PaymentsRepository {
  readonly rows = new Map<string, PaymentRow>();

  async findByOrderId(orderId: string): Promise<PaymentRow | null> {
    return copy([...this.rows.values()].find((row) => row.orderId === orderId));
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<PaymentRow | null> {
    return copy([...this.rows.values()].find((row) => row.idempotencyKey === idempotencyKey));
  }

  async insertPending(input: NewPayment): Promise<InsertPendingResult> {
    const conflict = [...this.rows.values()].find(
      (row) => row.orderId === input.orderId || row.idempotencyKey === input.idempotencyKey,
    );
    if (conflict) {
      return { payment: { ...conflict }, created: false };
    }
    const row = makeRow({
      orderId: input.orderId,
      amountCents: input.amountCents,
      currency: input.currency,
      provider: input.provider,
      idempotencyKey: input.idempotencyKey,
      status: 'pending',
    });
    this.rows.set(row.id, row);
    return { payment: { ...row }, created: true };
  }

  async updateStatus(id: string, update: PaymentUpdate): Promise<PaymentRow> {
    const row = this.rows.get(id);
    if (!row) {
      throw new Error(`missing payment row ${id}`);
    }
    const updated: PaymentRow = {
      ...row,
      status: update.status,
      providerReference: update.providerReference,
      failureReason: update.failureReason,
      updatedAt: UPDATED_AT,
    };
    this.rows.set(id, updated);
    return { ...updated };
  }
}

function createFakeProvider(handler?: (input: PaymentProviderRequest) => Promise<PaymentProviderResult>) {
  const createPayment = vi.fn(async (input: PaymentProviderRequest): Promise<PaymentProviderResult> => {
    if (handler) {
      return handler(input);
    }
    return { status: 'succeeded', provider_reference: `fake_${input.order_id}` };
  });
  const provider: PaymentProvider = { name: 'mock', createPayment };
  return { provider, createPayment };
}

function createMockProviderSpy(outcome: MockPaymentOutcome = 'success') {
  const mock = new MockPaymentProvider(outcome);
  const createPayment = vi.fn(mock.createPayment.bind(mock));
  const provider: PaymentProvider = { name: mock.name, createPayment };
  return { provider, createPayment };
}

function createService(provider: PaymentProvider, repo: PaymentsRepository = new InMemoryPaymentsRepository()) {
  return { service: new PaymentsService(repo, provider), repo };
}

async function captureRpcError(promise: Promise<unknown>): Promise<{ code: number; message: string }> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    const rpcError = (error as RpcException).getError() as { code?: unknown; message?: unknown };
    return { code: Number(rpcError.code), message: String(rpcError.message) };
  }
  throw new Error('Expected the call to reject with an RpcException');
}

function validCreateRequest(overrides: Partial<CreatePaymentRequest> = {}): CreatePaymentRequest {
  return {
    order_id: ORDER_ID,
    amount_cents: 2599,
    currency: 'usd',
    idempotency_key: 'idem-1',
    ...overrides,
  };
}

describe('PaymentsService CreatePayment validation', () => {
  const invalidCases: Array<[string, CreatePaymentRequest]> = [
    ['missing order_id', validCreateRequest({ order_id: '' })],
    ['whitespace order_id', validCreateRequest({ order_id: '   ' })],
    ['zero amount', validCreateRequest({ amount_cents: 0 })],
    ['negative amount', validCreateRequest({ amount_cents: -100 })],
    ['fractional amount', validCreateRequest({ amount_cents: 10.5 })],
    ['non-numeric amount', validCreateRequest({ amount_cents: '1000' as unknown as number })],
    ['short currency', validCreateRequest({ currency: 'us' })],
    ['long currency', validCreateRequest({ currency: 'usdd' })],
    ['currency with digits', validCreateRequest({ currency: 'us1' })],
    ['blank currency', validCreateRequest({ currency: '   ' })],
  ];

  it.each(invalidCases)('rejects %s with INVALID_ARGUMENT', async (_label, request) => {
    const { provider, createPayment } = createFakeProvider();
    const repo = new InMemoryPaymentsRepository();
    const service = new PaymentsService(repo, provider);

    const error = await captureRpcError(service.createPayment(request));

    expect(error.code).toBe(GrpcStatus.INVALID_ARGUMENT);
    expect(error.message.length).toBeGreaterThan(0);
    expect(createPayment).not.toHaveBeenCalled();
    expect(repo.rows.size).toBe(0);
  });
});

describe('PaymentsService CreatePayment', () => {
  it('creates a succeeded payment with the mock provider', async () => {
    const { provider, createPayment } = createMockProviderSpy('success');
    const repo = new InMemoryPaymentsRepository();
    const service = new PaymentsService(repo, provider);

    const result = await service.createPayment(validCreateRequest());

    expect(result).toEqual({
      id: expect.any(String),
      order_id: ORDER_ID,
      amount_cents: 2599,
      currency: 'USD',
      status: 'succeeded',
      provider: 'mock',
      provider_reference: `mock_${ORDER_ID}`,
      failure_reason: '',
      created_at: CREATED_AT.toISOString(),
      updated_at: UPDATED_AT.toISOString(),
    });
    expect(createPayment).toHaveBeenCalledTimes(1);
    expect(createPayment).toHaveBeenCalledWith({
      order_id: ORDER_ID,
      amount_cents: 2599,
      currency: 'USD',
      idempotency_key: 'idem-1',
    });
    expect(repo.rows.size).toBe(1);
    const stored = [...repo.rows.values()][0];
    expect(stored).toMatchObject({
      status: 'succeeded',
      providerReference: `mock_${ORDER_ID}`,
      amountCents: 2599,
      currency: 'USD',
      failureReason: '',
    });
  });

  it('falls back to order_id when idempotency_key is blank', async () => {
    const { provider, createPayment } = createMockProviderSpy('success');
    const repo = new InMemoryPaymentsRepository();
    const service = new PaymentsService(repo, provider);

    await service.createPayment(validCreateRequest({ idempotency_key: '   ', currency: 'eur' }));

    expect(createPayment).toHaveBeenCalledWith(expect.objectContaining({ idempotency_key: ORDER_ID, currency: 'EUR' }));
    expect([...repo.rows.values()][0].idempotencyKey).toBe(ORDER_ID);
  });

  it('returns a failed payment when the mock provider declines', async () => {
    const { provider, createPayment } = createMockProviderSpy('fail');
    const repo = new InMemoryPaymentsRepository();
    const service = new PaymentsService(repo, provider);

    const result = await service.createPayment(validCreateRequest());

    expect(result).toMatchObject({
      status: 'failed',
      provider: 'mock',
      provider_reference: '',
      failure_reason: MOCK_DECLINED_REASON,
    });
    expect(result.failure_reason).toBe('mock_payment_declined');
    expect(createPayment).toHaveBeenCalledTimes(1);
    expect([...repo.rows.values()][0]).toMatchObject({
      status: 'failed',
      failureReason: MOCK_DECLINED_REASON,
      providerReference: '',
    });
  });

  it('marks the payment failed when the provider throws', async () => {
    const { provider } = createFakeProvider(async () => {
      throw new Error('provider unreachable');
    });
    const repo = new InMemoryPaymentsRepository();
    const service = new PaymentsService(repo, provider);

    const result = await service.createPayment(validCreateRequest());

    expect(result).toMatchObject({
      status: 'failed',
      provider_reference: '',
      failure_reason: 'provider unreachable',
    });
    expect([...repo.rows.values()][0]).toMatchObject({
      status: 'failed',
      failureReason: 'provider unreachable',
      providerReference: '',
    });
  });

  it('returns the existing payment on a repeated CreatePayment without calling the provider again', async () => {
    const { provider, createPayment } = createMockProviderSpy('success');
    const repo = new InMemoryPaymentsRepository();
    const service = new PaymentsService(repo, provider);
    const request = validCreateRequest();

    const first = await service.createPayment(request);
    const second = await service.createPayment(request);

    expect(second).toEqual(first);
    expect(createPayment).toHaveBeenCalledTimes(1);
    expect(repo.rows.size).toBe(1);
  });

  it('returns the existing payment for the same order with a different idempotency_key when consistent', async () => {
    const { provider, createPayment } = createMockProviderSpy('success');
    const repo = new InMemoryPaymentsRepository();
    const service = new PaymentsService(repo, provider);

    const first = await service.createPayment(validCreateRequest({ idempotency_key: 'key-a' }));
    const second = await service.createPayment(validCreateRequest({ idempotency_key: 'key-b' }));

    expect(second).toEqual(first);
    expect(createPayment).toHaveBeenCalledTimes(1);
    expect(repo.rows.size).toBe(1);
  });

  it('returns the existing row without invoking the provider when the insert loses a race', async () => {
    const existing = makeRow({
      id: 'existing-payment-id',
      orderId: ORDER_ID,
      amountCents: 2599,
      currency: 'USD',
      idempotencyKey: 'idem-1',
      status: 'pending',
    });
    const repo: PaymentsRepository = {
      findByOrderId: vi.fn(async () => null),
      findByIdempotencyKey: vi.fn(async () => null),
      insertPending: vi.fn(async (): Promise<InsertPendingResult> => ({ payment: existing, created: false })),
      updateStatus: vi.fn(async () => {
        throw new Error('updateStatus should not be called');
      }),
    };
    const { provider, createPayment } = createMockProviderSpy('success');
    const service = new PaymentsService(repo, provider);

    const result = await service.createPayment(validCreateRequest());

    expect(result).toMatchObject({
      id: 'existing-payment-id',
      status: 'pending',
      provider_reference: '',
      failure_reason: '',
    });
    expect(createPayment).not.toHaveBeenCalled();
    expect(repo.updateStatus).not.toHaveBeenCalled();
  });

  it('rejects a repeated order with different amount or currency using FAILED_PRECONDITION', async () => {
    const { provider, createPayment } = createMockProviderSpy('success');
    const repo = new InMemoryPaymentsRepository();
    const service = new PaymentsService(repo, provider);

    await service.createPayment(validCreateRequest({ amount_cents: 1000 }));

    const amountError = await captureRpcError(service.createPayment(validCreateRequest({ amount_cents: 2000 })));
    expect(amountError.code).toBe(GrpcStatus.FAILED_PRECONDITION);

    const currencyError = await captureRpcError(service.createPayment(validCreateRequest({ currency: 'eur' })));
    expect(currencyError.code).toBe(GrpcStatus.FAILED_PRECONDITION);

    expect(createPayment).toHaveBeenCalledTimes(1);
    expect(repo.rows.size).toBe(1);
  });

  it('rejects reuse of an idempotency_key for another order with ALREADY_EXISTS', async () => {
    const { provider, createPayment } = createMockProviderSpy('success');
    const repo = new InMemoryPaymentsRepository();
    const service = new PaymentsService(repo, provider);

    await service.createPayment(validCreateRequest({ idempotency_key: 'shared-key' }));
    const error = await captureRpcError(
      service.createPayment(validCreateRequest({ order_id: OTHER_ORDER_ID, idempotency_key: 'shared-key' })),
    );

    expect(error.code).toBe(GrpcStatus.ALREADY_EXISTS);
    expect(createPayment).toHaveBeenCalledTimes(1);
    expect(repo.rows.size).toBe(1);
  });
});

describe('PaymentsService GetPayment', () => {
  it('returns the stored payment for an order', async () => {
    const { provider } = createMockProviderSpy('success');
    const repo = new InMemoryPaymentsRepository();
    const service = new PaymentsService(repo, provider);
    const created = await service.createPayment(validCreateRequest());

    const fetched = await service.getPayment({ order_id: ORDER_ID });

    expect(fetched).toEqual(created);
  });

  it('throws NOT_FOUND when the order has no payment', async () => {
    const { provider } = createMockProviderSpy('success');
    const service = new PaymentsService(new InMemoryPaymentsRepository(), provider);

    const error = await captureRpcError(service.getPayment({ order_id: ORDER_ID }));

    expect(error.code).toBe(GrpcStatus.NOT_FOUND);
    expect(error.message.toLowerCase()).toContain('not found');
  });

  it('rejects an empty order_id with INVALID_ARGUMENT', async () => {
    const { provider } = createMockProviderSpy('success');
    const service = new PaymentsService(new InMemoryPaymentsRepository(), provider);

    const error = await captureRpcError(service.getPayment({ order_id: '   ' }));

    expect(error.code).toBe(GrpcStatus.INVALID_ARGUMENT);
  });
});
