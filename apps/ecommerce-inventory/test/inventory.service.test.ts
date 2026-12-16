import 'reflect-metadata';
import { beforeEach, describe, expect, it } from 'vitest';
import { status as grpcStatus } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import type {
  ConfirmStockRequest,
  GetStockRequest,
  ReserveStockRequest,
} from '@ecommerce/contracts';
import { InventoryService } from '../src/inventory/inventory.service';
import { InMemoryInventoryRepository } from './in-memory-inventory.repository';

const productA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const productB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const productC = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const productD = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';
const unknownProduct = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5';
const orderOne = '11111111-1111-4111-8111-111111111111';
const orderTwo = '22222222-2222-4222-8222-222222222222';
const unknownReservation = '99999999-9999-4999-8999-999999999999';
const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface RpcErrorPayload {
  code: number;
  message: string;
}

async function expectRpcError(promise: Promise<unknown>, expectedCode: number): Promise<RpcErrorPayload> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    const payload = (error as RpcException).getError() as Partial<RpcErrorPayload>;
    expect(payload.code).toBe(expectedCode);
    expect(typeof payload.message).toBe('string');
    return payload as RpcErrorPayload;
  }
  throw new Error(`Expected RpcException with code ${expectedCode}, but the call resolved`);
}

describe('InventoryService', () => {
  let repository: InMemoryInventoryRepository;
  let service: InventoryService;

  beforeEach(() => {
    repository = new InMemoryInventoryRepository();
    repository.seedStock(productA, 10);
    repository.seedStock(productB, 5);
    repository.seedStock(productC, 0);
    repository.seedStock(productD, 7, 2);
    service = new InventoryService(repository);
  });

  const reserve = (orderId: string, items: Array<{ product_id: string; quantity: number }>) =>
    service.reserveStock({ order_id: orderId, items });

  describe('getStock', () => {
    it('returns stock for known ids and zero rows for unknown or non-UUID ids', async () => {
      const result = await service.getStock({
        product_ids: [productA, productB, productD, unknownProduct, 'not-a-uuid'],
      });
      expect(result).toEqual({
        items: [
          { product_id: productA, available: 10, reserved: 0 },
          { product_id: productB, available: 5, reserved: 0 },
          { product_id: productD, available: 7, reserved: 2 },
          { product_id: unknownProduct, available: 0, reserved: 0 },
          { product_id: 'not-a-uuid', available: 0, reserved: 0 },
        ],
      });
    });

    it('deduplicates repeated ids and preserves request order', async () => {
      const result = await service.getStock({ product_ids: [productB, productA, productB] });
      expect(result).toEqual({
        items: [
          { product_id: productB, available: 5, reserved: 0 },
          { product_id: productA, available: 10, reserved: 0 },
        ],
      });
    });

    it('echoes the requested id for an uppercase UUID while matching stock case-insensitively', async () => {
      const result = await service.getStock({ product_ids: [productA.toUpperCase()] });
      expect(result).toEqual({
        items: [{ product_id: productA.toUpperCase(), available: 10, reserved: 0 }],
      });
    });

    it('returns empty items for an empty id list', async () => {
      await expect(service.getStock({ product_ids: [] })).resolves.toEqual({ items: [] });
    });

    it('rejects empty or whitespace-only product ids with INVALID_ARGUMENT', async () => {
      const empty = await expectRpcError(
        service.getStock({ product_ids: [''] }),
        grpcStatus.INVALID_ARGUMENT,
      );
      expect(empty.message).toContain('product_ids[0]');

      const blank = await expectRpcError(
        service.getStock({ product_ids: [productA, '   '] }),
        grpcStatus.INVALID_ARGUMENT,
      );
      expect(blank.message).toContain('product_ids[1]');
    });

    it('rejects a missing product_ids list with INVALID_ARGUMENT', async () => {
      const missing = await expectRpcError(
        service.getStock({} as GetStockRequest),
        grpcStatus.INVALID_ARGUMENT,
      );
      expect(missing.message).toContain('product_ids');
    });
  });

  describe('reserveStock', () => {
    it('reserves every item atomically and returns the reservation', async () => {
      const reservation = await reserve(orderOne, [
        { product_id: productA, quantity: 3 },
        { product_id: productB, quantity: 2 },
      ]);

      expect(reservation.id).toMatch(uuidShape);
      expect(reservation.order_id).toBe(orderOne);
      expect(reservation.status).toBe('reserved');
      expect(reservation.items).toEqual([
        { product_id: productA, quantity: 3 },
        { product_id: productB, quantity: 2 },
      ]);
      expect(Number.isNaN(Date.parse(reservation.created_at))).toBe(false);
      expect(Number.isNaN(Date.parse(reservation.updated_at))).toBe(false);

      expect(repository.stockOf(productA)).toEqual({ available: 7, reserved: 3 });
      expect(repository.stockOf(productB)).toEqual({ available: 3, reserved: 2 });
      expect(repository.stockOf(productD)).toEqual({ available: 7, reserved: 2 });
      expect(repository.reservationSnapshot()).toHaveLength(1);
      expect(repository.reservationSnapshot()[0].items).toEqual([
        { product_id: productA, quantity: 3 },
        { product_id: productB, quantity: 2 },
      ]);
    });

    it('returns reservation items ordered by product_id regardless of request order', async () => {
      const reservation = await reserve(orderOne, [
        { product_id: productB, quantity: 1 },
        { product_id: productA, quantity: 2 },
      ]);
      expect(reservation.items).toEqual([
        { product_id: productA, quantity: 2 },
        { product_id: productB, quantity: 1 },
      ]);
      expect(repository.stockOf(productA)).toEqual({ available: 8, reserved: 2 });
      expect(repository.stockOf(productB)).toEqual({ available: 4, reserved: 1 });
    });

    it('allows reserving exactly the available quantity and rejects one more', async () => {
      const exact = await reserve(orderOne, [{ product_id: productA, quantity: 10 }]);
      expect(exact.status).toBe('reserved');
      expect(repository.stockOf(productA)).toEqual({ available: 0, reserved: 10 });

      const payload = await expectRpcError(
        reserve(orderTwo, [{ product_id: productA, quantity: 1 }]),
        grpcStatus.FAILED_PRECONDITION,
      );
      expect(payload.message).toContain('INSUFFICIENT_STOCK');
      expect(repository.stockOf(productA)).toEqual({ available: 0, reserved: 10 });
      expect(repository.reservationSnapshot()).toHaveLength(1);
    });

    it('rolls back every item when one line is short (no partial reservation, no stock change)', async () => {
      const before = repository.stockSnapshot();
      const payload = await expectRpcError(
        reserve(orderOne, [
          { product_id: productA, quantity: 4 },
          { product_id: productB, quantity: 6 },
        ]),
        grpcStatus.FAILED_PRECONDITION,
      );
      expect(payload.message).toContain('INSUFFICIENT_STOCK');
      expect(payload.message).toContain(productB);
      expect(payload.message).toContain('5 available');
      expect(payload.message).toContain('requested 6');
      expect(repository.stockSnapshot()).toEqual(before);
      expect(repository.reservationSnapshot()).toHaveLength(0);
    });

    it('treats a product with zero available stock as insufficient without changing anything', async () => {
      const before = repository.stockSnapshot();
      const payload = await expectRpcError(
        reserve(orderOne, [{ product_id: productC, quantity: 1 }]),
        grpcStatus.FAILED_PRECONDITION,
      );
      expect(payload.message).toContain('INSUFFICIENT_STOCK');
      expect(payload.message).toContain(productC);
      expect(payload.message).toContain('0 available');
      expect(repository.stockSnapshot()).toEqual(before);
      expect(repository.reservationSnapshot()).toHaveLength(0);
    });

    it('treats an unknown product id as insufficient stock and leaves other items untouched', async () => {
      const before = repository.stockSnapshot();
      const payload = await expectRpcError(
        reserve(orderOne, [
          { product_id: productA, quantity: 2 },
          { product_id: unknownProduct, quantity: 1 },
        ]),
        grpcStatus.FAILED_PRECONDITION,
      );
      expect(payload.message).toContain('INSUFFICIENT_STOCK');
      expect(payload.message).toContain(unknownProduct);
      expect(repository.stockSnapshot()).toEqual(before);
      expect(repository.reservationSnapshot()).toHaveLength(0);
    });

    it('returns the existing reservation for a repeated order_id without deducting stock twice', async () => {
      const first = await reserve(orderOne, [{ product_id: productA, quantity: 3 }]);
      const second = await reserve(orderOne, [{ product_id: productA, quantity: 3 }]);

      expect(second.id).toBe(first.id);
      expect(second.created_at).toBe(first.created_at);
      expect(second.status).toBe('reserved');
      expect(second.items).toEqual(first.items);
      expect(repository.stockOf(productA)).toEqual({ available: 7, reserved: 3 });
      expect(repository.reservationSnapshot()).toHaveLength(1);
    });

    it('returns the existing reservation for a repeated order_id even when the new items would be insufficient', async () => {
      const first = await reserve(orderOne, [{ product_id: productA, quantity: 3 }]);
      const retry = await reserve(orderOne, [{ product_id: productB, quantity: 999 }]);

      expect(retry.id).toBe(first.id);
      expect(retry.items).toEqual([{ product_id: productA, quantity: 3 }]);
      expect(repository.stockOf(productA)).toEqual({ available: 7, reserved: 3 });
      expect(repository.stockOf(productB)).toEqual({ available: 5, reserved: 0 });
      expect(repository.reservationSnapshot()).toHaveLength(1);
    });

    it('deducts stock once when the same order_id is reserved concurrently', async () => {
      const results = await Promise.all([
        reserve(orderOne, [{ product_id: productA, quantity: 4 }]),
        reserve(orderOne, [{ product_id: productA, quantity: 4 }]),
        reserve(orderOne, [{ product_id: productA, quantity: 4 }]),
      ]);

      expect(new Set(results.map((reservation) => reservation.id)).size).toBe(1);
      expect(repository.stockOf(productA)).toEqual({ available: 6, reserved: 4 });
      expect(repository.reservationSnapshot()).toHaveLength(1);
    });

    it('never oversells shared stock across concurrent orders', async () => {
      const results = await Promise.allSettled([
        reserve(orderOne, [{ product_id: productA, quantity: 6 }]),
        reserve(orderTwo, [{ product_id: productA, quantity: 6 }]),
      ]);

      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result) => result.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const payload = (rejected[0] as PromiseRejectedResult).reason as RpcException;
      expect(payload.getError()).toMatchObject({
        code: grpcStatus.FAILED_PRECONDITION,
        message: expect.stringContaining('INSUFFICIENT_STOCK'),
      });
      expect(repository.stockOf(productA)).toEqual({ available: 4, reserved: 6 });
      expect(repository.reservationSnapshot()).toHaveLength(1);
    });

    it('rejects invalid input with INVALID_ARGUMENT and changes no state', async () => {
      const before = repository.stockSnapshot();
      const cases: Array<[string, unknown, string]> = [
        ['missing request', undefined, 'order_id'],
        ['empty order_id', { order_id: '', items: [{ product_id: productA, quantity: 1 }] }, 'order_id'],
        ['whitespace order_id', { order_id: '   ', items: [{ product_id: productA, quantity: 1 }] }, 'order_id'],
        ['non-UUID order_id', { order_id: 'order-123', items: [{ product_id: productA, quantity: 1 }] }, 'UUID'],
        ['empty items', { order_id: orderOne, items: [] }, 'items'],
        ['missing items', { order_id: orderOne }, 'items'],
        [
          'duplicate product_ids',
          {
            order_id: orderOne,
            items: [
              { product_id: productA, quantity: 1 },
              { product_id: productA, quantity: 2 },
            ],
          },
          'duplicate',
        ],
        [
          'duplicate product_ids in different case',
          {
            order_id: orderOne,
            items: [
              { product_id: productA, quantity: 1 },
              { product_id: productA.toUpperCase(), quantity: 2 },
            ],
          },
          'duplicate',
        ],
        ['zero quantity', { order_id: orderOne, items: [{ product_id: productA, quantity: 0 }] }, 'quantity'],
        ['negative quantity', { order_id: orderOne, items: [{ product_id: productA, quantity: -2 }] }, 'quantity'],
        ['fractional quantity', { order_id: orderOne, items: [{ product_id: productA, quantity: 1.5 }] }, 'quantity'],
        ['NaN quantity', { order_id: orderOne, items: [{ product_id: productA, quantity: Number.NaN }] }, 'quantity'],
        ['string quantity', { order_id: orderOne, items: [{ product_id: productA, quantity: '2' }] }, 'quantity'],
        ['empty product_id', { order_id: orderOne, items: [{ product_id: '', quantity: 1 }] }, 'product_id'],
        ['whitespace product_id', { order_id: orderOne, items: [{ product_id: '  ', quantity: 1 }] }, 'product_id'],
        ['non-object item', { order_id: orderOne, items: [null] }, 'items[0]'],
      ];

      for (const [label, request, needle] of cases) {
        const payload = await expectRpcError(
          service.reserveStock(request as ReserveStockRequest),
          grpcStatus.INVALID_ARGUMENT,
        );
        expect(payload.message, label).toContain(needle);
      }
      expect(repository.stockSnapshot()).toEqual(before);
      expect(repository.reservationSnapshot()).toHaveLength(0);
    });
  });

  describe('confirmStock', () => {
    it('moves reserved stock out of reserved without changing available', async () => {
      const reservation = await reserve(orderOne, [
        { product_id: productA, quantity: 3 },
        { product_id: productB, quantity: 2 },
      ]);
      expect(repository.stockOf(productA)).toEqual({ available: 7, reserved: 3 });
      expect(repository.stockOf(productB)).toEqual({ available: 3, reserved: 2 });

      const confirmed = await service.confirmStock({ reservation_id: reservation.id });

      expect(confirmed.id).toBe(reservation.id);
      expect(confirmed.order_id).toBe(orderOne);
      expect(confirmed.status).toBe('confirmed');
      expect(confirmed.items).toEqual(reservation.items);
      expect(Number.isNaN(Date.parse(confirmed.updated_at))).toBe(false);
      expect(repository.stockOf(productA)).toEqual({ available: 7, reserved: 0 });
      expect(repository.stockOf(productB)).toEqual({ available: 3, reserved: 0 });
      expect(repository.reservationSnapshot()[0].status).toBe('confirmed');
    });

    it('is idempotent: confirming an already confirmed reservation returns it and leaves stock alone', async () => {
      const reservation = await reserve(orderOne, [{ product_id: productA, quantity: 3 }]);
      const first = await service.confirmStock({ reservation_id: reservation.id });
      const second = await service.confirmStock({ reservation_id: reservation.id });

      expect(second.id).toBe(first.id);
      expect(second.status).toBe('confirmed');
      expect(second.updated_at).toBe(first.updated_at);
      expect(second.items).toEqual(first.items);
      expect(repository.stockOf(productA)).toEqual({ available: 7, reserved: 0 });
      expect(repository.reservationSnapshot()).toHaveLength(1);
    });

    it('returns NOT_FOUND for an unknown reservation id', async () => {
      const payload = await expectRpcError(
        service.confirmStock({ reservation_id: unknownReservation }),
        grpcStatus.NOT_FOUND,
      );
      expect(payload.message).toContain('not found');
      expect(payload.message).toContain(unknownReservation);
    });

    it('returns NOT_FOUND for a non-UUID reservation id', async () => {
      const payload = await expectRpcError(
        service.confirmStock({ reservation_id: 'not-a-uuid' }),
        grpcStatus.NOT_FOUND,
      );
      expect(payload.message).toContain('not found');
    });

    it('rejects an empty reservation_id with INVALID_ARGUMENT', async () => {
      for (const request of [
        { reservation_id: '' },
        { reservation_id: '   ' },
        undefined,
      ]) {
        const payload = await expectRpcError(
          service.confirmStock(request as ConfirmStockRequest),
          grpcStatus.INVALID_ARGUMENT,
        );
        expect(payload.message).toContain('reservation_id');
      }
    });

    it('rejects confirming a released reservation with FAILED_PRECONDITION and keeps stock restored', async () => {
      const reservation = await reserve(orderOne, [{ product_id: productA, quantity: 4 }]);
      await service.releaseStock({ reservation_id: reservation.id });
      expect(repository.stockOf(productA)).toEqual({ available: 10, reserved: 0 });

      const payload = await expectRpcError(
        service.confirmStock({ reservation_id: reservation.id }),
        grpcStatus.FAILED_PRECONDITION,
      );
      expect(payload.message).toContain('already released');
      expect(payload.message).toContain(reservation.id);
      expect(repository.stockOf(productA)).toEqual({ available: 10, reserved: 0 });
      expect(repository.reservationSnapshot()[0].status).toBe('released');
    });
  });

  describe('releaseStock', () => {
    it('restores available stock and clears reserved on a reserved reservation', async () => {
      const reservation = await reserve(orderOne, [
        { product_id: productA, quantity: 3 },
        { product_id: productB, quantity: 2 },
      ]);

      const released = await service.releaseStock({ reservation_id: reservation.id });

      expect(released.id).toBe(reservation.id);
      expect(released.order_id).toBe(orderOne);
      expect(released.status).toBe('released');
      expect(released.items).toEqual(reservation.items);
      expect(Number.isNaN(Date.parse(released.updated_at))).toBe(false);
      expect(repository.stockOf(productA)).toEqual({ available: 10, reserved: 0 });
      expect(repository.stockOf(productB)).toEqual({ available: 5, reserved: 0 });
      expect(repository.reservationSnapshot()[0].status).toBe('released');
    });

    it('is idempotent: releasing an already released reservation returns it and does not restore stock twice', async () => {
      const reservation = await reserve(orderOne, [{ product_id: productA, quantity: 4 }]);
      const first = await service.releaseStock({ reservation_id: reservation.id });
      const second = await service.releaseStock({ reservation_id: reservation.id });

      expect(second.id).toBe(first.id);
      expect(second.status).toBe('released');
      expect(second.updated_at).toBe(first.updated_at);
      expect(repository.stockOf(productA)).toEqual({ available: 10, reserved: 0 });
      expect(repository.reservationSnapshot()).toHaveLength(1);
    });

    it('returns NOT_FOUND for an unknown reservation id', async () => {
      const payload = await expectRpcError(
        service.releaseStock({ reservation_id: unknownReservation }),
        grpcStatus.NOT_FOUND,
      );
      expect(payload.message).toContain('not found');
      expect(payload.message).toContain(unknownReservation);
    });

    it('returns NOT_FOUND for a non-UUID reservation id', async () => {
      const payload = await expectRpcError(
        service.releaseStock({ reservation_id: 'not-a-uuid' }),
        grpcStatus.NOT_FOUND,
      );
      expect(payload.message).toContain('not found');
    });

    it('rejects an empty reservation_id with INVALID_ARGUMENT', async () => {
      const payload = await expectRpcError(
        service.releaseStock({ reservation_id: '' }),
        grpcStatus.INVALID_ARGUMENT,
      );
      expect(payload.message).toContain('reservation_id');
    });

    it('rejects releasing a confirmed reservation with FAILED_PRECONDITION and keeps stock sold', async () => {
      const reservation = await reserve(orderOne, [{ product_id: productA, quantity: 4 }]);
      await service.confirmStock({ reservation_id: reservation.id });
      expect(repository.stockOf(productA)).toEqual({ available: 6, reserved: 0 });

      const payload = await expectRpcError(
        service.releaseStock({ reservation_id: reservation.id }),
        grpcStatus.FAILED_PRECONDITION,
      );
      expect(payload.message).toContain('already confirmed');
      expect(payload.message).toContain(reservation.id);
      expect(repository.stockOf(productA)).toEqual({ available: 6, reserved: 0 });
      expect(repository.reservationSnapshot()[0].status).toBe('confirmed');
    });
  });

  describe('reservation lifecycle', () => {
    it('release then confirm: the released reservation stays released and stock stays restored', async () => {
      const reservation = await reserve(orderOne, [{ product_id: productA, quantity: 4 }]);
      const released = await service.releaseStock({ reservation_id: reservation.id });

      const payload = await expectRpcError(
        service.confirmStock({ reservation_id: reservation.id }),
        grpcStatus.FAILED_PRECONDITION,
      );
      expect(payload.message).toContain('already released');
      expect(repository.stockOf(productA)).toEqual({ available: 10, reserved: 0 });
      await expect(service.releaseStock({ reservation_id: reservation.id })).resolves.toEqual(released);
    });

    it('confirm then release: the confirmed reservation stays confirmed and stock stays sold', async () => {
      const reservation = await reserve(orderOne, [{ product_id: productA, quantity: 4 }]);
      const confirmed = await service.confirmStock({ reservation_id: reservation.id });

      const payload = await expectRpcError(
        service.releaseStock({ reservation_id: reservation.id }),
        grpcStatus.FAILED_PRECONDITION,
      );
      expect(payload.message).toContain('already confirmed');
      expect(repository.stockOf(productA)).toEqual({ available: 6, reserved: 0 });
      await expect(service.confirmStock({ reservation_id: reservation.id })).resolves.toEqual(confirmed);
    });

    it('keeps separate orders independent across confirm and release', async () => {
      const firstOrder = await reserve(orderOne, [{ product_id: productA, quantity: 6 }]);
      expect(repository.stockOf(productA)).toEqual({ available: 4, reserved: 6 });

      const shortage = await expectRpcError(
        reserve(orderTwo, [{ product_id: productA, quantity: 5 }]),
        grpcStatus.FAILED_PRECONDITION,
      );
      expect(shortage.message).toContain('INSUFFICIENT_STOCK');
      expect(repository.stockOf(productA)).toEqual({ available: 4, reserved: 6 });
      expect(repository.reservationSnapshot()).toHaveLength(1);

      const secondOrder = await reserve(orderTwo, [{ product_id: productA, quantity: 4 }]);
      expect(repository.stockOf(productA)).toEqual({ available: 0, reserved: 10 });

      await service.confirmStock({ reservation_id: firstOrder.id });
      expect(repository.stockOf(productA)).toEqual({ available: 0, reserved: 4 });

      await service.releaseStock({ reservation_id: secondOrder.id });
      expect(repository.stockOf(productA)).toEqual({ available: 4, reserved: 0 });

      const byId = Object.fromEntries(
        repository.reservationSnapshot().map((reservation) => [reservation.order_id, reservation.status]),
      );
      expect(byId).toEqual({ [orderOne]: 'confirmed', [orderTwo]: 'released' });
    });
  });
});
