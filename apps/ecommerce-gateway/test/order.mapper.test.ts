import { describe, expect, it } from 'vitest';
import { toOrderResponse } from '../src/orders/order.mapper';
import { FIXED_CREATED_AT, makeOrder, PRODUCT_A, PRODUCT_B } from './fakes';

describe('toOrderResponse', () => {
  it('maps a paid order to the public camelCase shape', () => {
    const order = makeOrder({
      id: 'order-1',
      status: 'paid',
      customerEmail: 'ada@example.com',
      totalCents: 30700,
      currency: 'USD',
      idempotencyKey: 'internal-key-not-exposed',
      paymentReference: 'mock_ref_123',
      failureReason: null,
      createdAt: FIXED_CREATED_AT,
      items: [
        { productId: PRODUCT_A.id, name: 'Studio Headphones', unitPriceCents: 8900, quantity: 2 },
        { productId: PRODUCT_B.id, name: 'Mechanical Keyboard', unitPriceCents: 12900, quantity: 1 },
      ],
    });

    expect(toOrderResponse(order)).toEqual({
      id: 'order-1',
      status: 'paid',
      customerEmail: 'ada@example.com',
      totalCents: 30700,
      currency: 'USD',
      items: [
        { productId: PRODUCT_A.id, name: 'Studio Headphones', unitPriceCents: 8900, quantity: 2 },
        { productId: PRODUCT_B.id, name: 'Mechanical Keyboard', unitPriceCents: 12900, quantity: 1 },
      ],
      paymentReference: 'mock_ref_123',
      failureReason: null,
      createdAt: '2026-01-02T03:04:05.000Z',
    });
  });

  it('exposes only the documented keys and keeps nulls for failed orders', () => {
    const order = makeOrder({
      status: 'failed',
      paymentReference: null,
      failureReason: 'PAYMENT_DECLINED: mock_payment_declined',
      idempotencyKey: 'key-1',
    });
    const response = toOrderResponse(order);
    expect(response.status).toBe('failed');
    expect(response.paymentReference).toBeNull();
    expect(response.failureReason).toBe('PAYMENT_DECLINED: mock_payment_declined');
    expect(Object.keys(response).sort()).toEqual([
      'createdAt',
      'currency',
      'customerEmail',
      'failureReason',
      'id',
      'items',
      'paymentReference',
      'status',
      'totalCents',
    ]);
    expect(response).not.toHaveProperty('idempotencyKey');
    expect(Object.keys(response.items[0]).sort()).toEqual(['name', 'productId', 'quantity', 'unitPriceCents']);
  });

  it('supports pending_payment and does not mutate or alias the source record', () => {
    const order = makeOrder({ status: 'pending_payment', paymentReference: null, failureReason: null });
    const snapshot = JSON.stringify(order);
    const response = toOrderResponse(order);
    expect(response.status).toBe('pending_payment');
    expect(JSON.stringify(order)).toBe(snapshot);
    expect(response.items[0]).not.toBe(order.items[0]);
    expect(response.items).not.toBe(order.items);
  });
});
