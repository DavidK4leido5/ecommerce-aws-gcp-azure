import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { NEVER, Observable, of, throwError } from 'rxjs';
import { ClientGrpc } from '@nestjs/microservices';
import { InventoryClient, InventoryGrpcService } from '../src/grpc/inventory.client';
import { PaymentsClient, PaymentsGrpcService } from '../src/grpc/payments.client';
import { GRPC_CHANNEL_OPTIONS, RPC_TIMEOUT_MS, unaryCall } from '../src/grpc/rpc';
import { GRPC_INSUFFICIENT_STOCK, RESERVATION, SUCCEEDED_PAYMENT } from './fakes';

function makeClientGrpc<T>(service: T, close = vi.fn()) {
  const getService = vi.fn(() => service);
  const client = { getService, close } as unknown as ClientGrpc;
  return { client, getService, close };
}

describe('InventoryClient', () => {
  it('sends snake_case requests and returns contract responses', async () => {
    const service = {
      GetStock: vi.fn(() => of({ items: [{ product_id: 'p1', available: 3, reserved: 1 }] })),
      ReserveStock: vi.fn(() => of(RESERVATION)),
      ConfirmStock: vi.fn(() => of({ ...RESERVATION, status: 'confirmed' })),
      ReleaseStock: vi.fn(() => of({ ...RESERVATION, status: 'released' })),
    } as unknown as InventoryGrpcService;
    const { client, getService } = makeClientGrpc(service);
    const inventory = new InventoryClient(client);

    const stock = await inventory.getStock({ product_ids: ['p1', 'p2'] });
    expect(stock).toEqual({ items: [{ product_id: 'p1', available: 3, reserved: 1 }] });
    expect(service.GetStock).toHaveBeenCalledWith({ product_ids: ['p1', 'p2'] });
    expect(getService).toHaveBeenCalledWith('Inventory');

    const reservation = await inventory.reserveStock({
      order_id: 'order-1',
      items: [{ product_id: 'p1', quantity: 2 }, { product_id: 'p2', quantity: 1 }],
    });
    expect(reservation).toEqual(RESERVATION);
    expect(service.ReserveStock).toHaveBeenCalledWith({
      order_id: 'order-1',
      items: [{ product_id: 'p1', quantity: 2 }, { product_id: 'p2', quantity: 1 }],
    });

    await inventory.confirmStock({ reservation_id: 'res-1' });
    expect(service.ConfirmStock).toHaveBeenCalledWith({ reservation_id: 'res-1' });

    await inventory.releaseStock({ reservation_id: 'res-2' });
    expect(service.ReleaseStock).toHaveBeenCalledWith({ reservation_id: 'res-2' });

    // getService is resolved once and cached across calls.
    expect(getService).toHaveBeenCalledTimes(1);
  });

  it('normalizes a missing items array to an empty list', async () => {
    const service = { GetStock: vi.fn(() => of({})) } as unknown as InventoryGrpcService;
    const inventory = new InventoryClient(makeClientGrpc(service).client);
    await expect(inventory.getStock({ product_ids: ['p1'] })).resolves.toEqual({ items: [] });
  });

  it('propagates the original gRPC error including its status code', async () => {
    const error = GRPC_INSUFFICIENT_STOCK;
    const service = {
      ReserveStock: vi.fn(() => throwError(() => error)),
    } as unknown as InventoryGrpcService;
    const inventory = new InventoryClient(makeClientGrpc(service).client);

    await expect(
      inventory.reserveStock({ order_id: 'o', items: [{ product_id: 'p', quantity: 1 }] }),
    ).rejects.toMatchObject({ code: 9, details: expect.stringContaining('INSUFFICIENT_STOCK') });
  });

  it('closes the underlying gRPC client on module destroy', () => {
    const { client, close } = makeClientGrpc({} as InventoryGrpcService);
    new InventoryClient(client).onModuleDestroy();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('PaymentsClient', () => {
  it('sends the CreatePayment fields in snake_case', async () => {
    const service = {
      CreatePayment: vi.fn(() => of(SUCCEEDED_PAYMENT)),
    } as unknown as PaymentsGrpcService;
    const { client, getService } = makeClientGrpc(service);
    const payments = new PaymentsClient(client);

    const payment = await payments.createPayment({
      order_id: 'order-1',
      amount_cents: 8900,
      currency: 'USD',
      idempotency_key: 'order-1',
    });

    expect(payment).toEqual(SUCCEEDED_PAYMENT);
    expect(service.CreatePayment).toHaveBeenCalledWith({
      order_id: 'order-1',
      amount_cents: 8900,
      currency: 'USD',
      idempotency_key: 'order-1',
    });
    expect(getService).toHaveBeenCalledWith('Payments');
  });

  it('propagates gRPC errors and supports shutdown', async () => {
    const error = { code: 14, details: 'No connection established', message: '14 UNAVAILABLE: No connection established' };
    const service = { CreatePayment: vi.fn(() => throwError(() => error)) } as unknown as PaymentsGrpcService;
    const { client, close } = makeClientGrpc(service);
    const payments = new PaymentsClient(client);
    await expect(
      payments.createPayment({ order_id: 'o', amount_cents: 1, currency: 'USD', idempotency_key: 'o' }),
    ).rejects.toMatchObject({ code: 14 });
    payments.onModuleDestroy();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('gRPC channel load balancing options', () => {
  it('uses round_robin across resolved pod IPs and re-resolves DNS every 2s', () => {
    expect(JSON.parse(GRPC_CHANNEL_OPTIONS['grpc.service_config'])).toEqual({
      loadBalancingConfig: [{ round_robin: {} }],
    });
    expect(GRPC_CHANNEL_OPTIONS['grpc.dns_min_time_between_resolutions_ms']).toBe(2000);
  });
});

describe('unaryCall', () => {
  it('uses a 5 second default deadline', () => {
    expect(RPC_TIMEOUT_MS).toBe(5000);
  });

  it('rejects with a TimeoutError when the RPC never completes', async () => {
    const never = NEVER as Observable<never>;
    await expect(unaryCall(never, 20)).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('resolves the first value and propagates errors', async () => {
    await expect(unaryCall(of(42))).resolves.toBe(42);
    const error = { code: 9, details: 'INSUFFICIENT_STOCK' };
    await expect(unaryCall(throwError(() => error))).rejects.toBe(error);
  });

  it('cancels a client call that exceeds the default deadline', async () => {
    vi.useFakeTimers();
    try {
      const service = { GetStock: vi.fn(() => NEVER) } as unknown as InventoryGrpcService;
      const inventory = new InventoryClient(makeClientGrpc(service).client);
      const promise = inventory.getStock({ product_ids: ['p1'] });
      const assertion = expect(promise).rejects.toMatchObject({ name: 'TimeoutError' });
      await vi.advanceTimersByTimeAsync(RPC_TIMEOUT_MS + 10);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});
