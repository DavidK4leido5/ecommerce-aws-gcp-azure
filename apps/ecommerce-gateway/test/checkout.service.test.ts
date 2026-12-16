import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { DuplicateIdempotencyKeyError } from '../src/orders/order.repository';
import {
  createCheckoutHarness,
  DECLINED_PAYMENT,
  FIXED_CREATED_AT,
  GRPC_INSUFFICIENT_STOCK,
  GRPC_UNAVAILABLE,
  makeOrder,
  PRODUCT_A,
  PRODUCT_B,
  PRODUCT_C,
} from './fakes';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('CheckoutService', () => {
  it('reserves, pays, confirms, marks paid and returns 201 with server-side totals', async () => {
    const h = createCheckoutHarness();
    const outcome = await h.service.checkout({
      items: [
        { productId: PRODUCT_A.id, quantity: 2 },
        { productId: PRODUCT_B.id, quantity: 1 },
      ],
      customerEmail: 'ada@example.com',
      idempotencyKey: 'key-success-1',
    });

    expect(outcome.httpStatus).toBe(201);
    expect(outcome.result).toBe('success');
    expect(outcome.body).toEqual({
      order: {
        id: expect.stringMatching(UUID_RE),
        status: 'paid',
        customerEmail: 'ada@example.com',
        totalCents: 8900 * 2 + 12900,
        currency: 'USD',
        items: [
          { productId: PRODUCT_A.id, name: 'Studio Headphones', unitPriceCents: 8900, quantity: 2 },
          { productId: PRODUCT_B.id, name: 'Mechanical Keyboard', unitPriceCents: 12900, quantity: 1 },
        ],
        paymentReference: 'mock_ref_123',
        failureReason: null,
        createdAt: FIXED_CREATED_AT.toISOString(),
      },
    });

    const order = h.orders.lastOrder();
    expect(order).toBeDefined();
    const orderId = order!.id;
    expect(orderId).toMatch(UUID_RE);
    expect(orderId).toBe((outcome.body as { order: { id: string } }).order.id);

    expect(h.catalog.findProductsByIds).toHaveBeenCalledWith([PRODUCT_A.id, PRODUCT_B.id]);
    expect(h.orders.create).toHaveBeenCalledWith({
      id: orderId,
      customerEmail: 'ada@example.com',
      totalCents: 30700,
      currency: 'USD',
      idempotencyKey: 'key-success-1',
      items: [
        { productId: PRODUCT_A.id, name: 'Studio Headphones', unitPriceCents: 8900, quantity: 2 },
        { productId: PRODUCT_B.id, name: 'Mechanical Keyboard', unitPriceCents: 12900, quantity: 1 },
      ],
    });
    expect(h.inventory.reserveStock).toHaveBeenCalledWith({
      order_id: orderId,
      items: [
        { product_id: PRODUCT_A.id, quantity: 2 },
        { product_id: PRODUCT_B.id, quantity: 1 },
      ],
    });
    expect(h.payments.createPayment).toHaveBeenCalledWith({
      order_id: orderId,
      amount_cents: 30700,
      currency: 'USD',
      idempotency_key: orderId,
    });
    expect(h.inventory.confirmStock).toHaveBeenCalledWith({ reservation_id: 'res-' + orderId });
    expect(h.orders.markPaid).toHaveBeenCalledWith(orderId, 'mock_ref_123');
    expect(h.orders.markFailed).not.toHaveBeenCalled();
    expect(h.inventory.releaseStock).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['success']);

    // Saga order: create -> reserve -> pay -> confirm -> mark paid.
    const callOrder = (mock: { mock: { invocationCallOrder: number[] } }) => mock.mock.invocationCallOrder[0];
    expect(callOrder(h.orders.create)).toBeLessThan(callOrder(h.inventory.reserveStock));
    expect(callOrder(h.inventory.reserveStock)).toBeLessThan(callOrder(h.payments.createPayment));
    expect(callOrder(h.payments.createPayment)).toBeLessThan(callOrder(h.inventory.confirmStock));
    expect(callOrder(h.inventory.confirmStock)).toBeLessThan(callOrder(h.orders.markPaid));
  });

  it('aggregates duplicate productIds before reserving and charges the aggregated total', async () => {
    const h = createCheckoutHarness();
    const outcome = await h.service.checkout({
      items: [
        { productId: PRODUCT_A.id, quantity: 2 },
        { productId: PRODUCT_C.id, quantity: 1 },
        { productId: PRODUCT_A.id.toUpperCase(), quantity: 3 },
      ],
    });

    expect(outcome.httpStatus).toBe(201);
    const order = outcome.body as { order: { id: string; totalCents: number; customerEmail: string; items: unknown[] } };
    expect(order.order.customerEmail).toBe('guest@example.com');
    expect(order.order.totalCents).toBe(8900 * 5 + 4200);
    expect(order.order.items).toEqual([
      { productId: PRODUCT_A.id, name: 'Studio Headphones', unitPriceCents: 8900, quantity: 5 },
      { productId: PRODUCT_C.id, name: 'Ceramic Pour-Over Set', unitPriceCents: 4200, quantity: 1 },
    ]);
    expect(h.inventory.reserveStock).toHaveBeenCalledWith({
      order_id: order.order.id,
      items: [
        { product_id: PRODUCT_A.id, quantity: 5 },
        { product_id: PRODUCT_C.id, quantity: 1 },
      ],
    });
    expect(h.payments.createPayment).toHaveBeenCalledWith(expect.objectContaining({ amount_cents: 48700 }));
    expect(h.orders.markPaid).toHaveBeenCalledWith(order.order.id, 'mock_ref_123');
  });

  it('ignores client-supplied prices and computes totals from the catalog', async () => {
    const h = createCheckoutHarness();
    const outcome = await h.service.checkout({
      items: [{ productId: PRODUCT_A.id, quantity: 2, unitPriceCents: 1, priceCents: 1 }],
      totalCents: 1,
      currency: 'EUR',
    });

    expect(outcome.httpStatus).toBe(201);
    expect((outcome.body as { order: { totalCents: number; currency: string } }).order).toMatchObject({
      totalCents: 17800,
      currency: 'USD',
    });
    expect(h.payments.createPayment).toHaveBeenCalledWith(expect.objectContaining({ amount_cents: 17800, currency: 'USD' }));
  });

  it('returns 409 INSUFFICIENT_STOCK, marks the order failed, and never calls payments', async () => {
    const h = createCheckoutHarness();
    h.inventory.reserveStock.mockRejectedValueOnce(GRPC_INSUFFICIENT_STOCK);

    const outcome = await h.service.checkout({
      items: [{ productId: PRODUCT_A.id, quantity: 2 }],
      idempotencyKey: 'key-stock',
    });

    expect(outcome.httpStatus).toBe(409);
    expect(outcome.result).toBe('insufficient_stock');
    expect(outcome.body).toEqual({
      error: 'INSUFFICIENT_STOCK',
      message: 'Not enough stock for one or more items in your cart.',
    });
    const order = h.orders.lastOrder()!;
    expect(order.status).toBe('failed');
    expect(order.failureReason).toContain('INSUFFICIENT_STOCK');
    expect(h.orders.markFailed).toHaveBeenCalledWith(order.id, expect.stringContaining('INSUFFICIENT_STOCK'));
    expect(h.orders.markPaid).not.toHaveBeenCalled();
    expect(h.payments.createPayment).not.toHaveBeenCalled();
    expect(h.inventory.confirmStock).not.toHaveBeenCalled();
    expect(h.inventory.releaseStock).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['insufficient_stock']);
  });

  it('maps FAILED_PRECONDITION without an INSUFFICIENT_STOCK message to 409', async () => {
    const h = createCheckoutHarness();
    h.inventory.reserveStock.mockRejectedValueOnce({ code: 9, details: 'not enough stock', message: '9 FAILED_PRECONDITION: not enough stock' });

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome.httpStatus).toBe(409);
    expect((outcome.body as { error: string }).error).toBe('INSUFFICIENT_STOCK');
    expect(h.payments.createPayment).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['insufficient_stock']);
  });

  it('returns 402 PAYMENT_DECLINED, releases the reservation, and marks the order failed', async () => {
    const h = createCheckoutHarness();
    h.payments.createPayment.mockResolvedValueOnce({ ...DECLINED_PAYMENT });

    const outcome = await h.service.checkout({
      items: [{ productId: PRODUCT_A.id, quantity: 1 }],
      customerEmail: 'ada@example.com',
      idempotencyKey: 'key-decline',
    });

    const order = h.orders.lastOrder()!;
    expect(outcome).toMatchObject({
      result: 'payment_declined',
      httpStatus: 402,
      body: { error: 'PAYMENT_DECLINED', message: 'Payment was declined. No charge was made.' },
    });
    expect(h.inventory.releaseStock).toHaveBeenCalledTimes(1);
    expect(h.inventory.releaseStock).toHaveBeenCalledWith({ reservation_id: 'res-' + order.id });
    expect(h.inventory.confirmStock).not.toHaveBeenCalled();
    expect(h.orders.markPaid).not.toHaveBeenCalled();
    expect(h.orders.markFailed).toHaveBeenCalledWith(order.id, expect.stringContaining('mock_payment_declined'));
    expect(order.status).toBe('failed');
    expect(order.failureReason).toContain('PAYMENT_DECLINED');
    expect(h.metrics.results).toEqual(['payment_declined']);
  });

  it('treats any non-succeeded payment status as declined and releases stock', async () => {
    const h = createCheckoutHarness();
    h.payments.createPayment.mockResolvedValueOnce({ ...DECLINED_PAYMENT, status: 'pending', failure_reason: '' });

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome.httpStatus).toBe(402);
    expect(h.inventory.releaseStock).toHaveBeenCalledTimes(1);
    expect(h.orders.markFailed).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('PAYMENT_DECLINED'));
    expect(h.metrics.results).toEqual(['payment_declined']);
  });

  it('returns 502 PAYMENT_SERVICE_ERROR and releases stock when the payment RPC fails', async () => {
    const h = createCheckoutHarness();
    h.payments.createPayment.mockRejectedValueOnce(GRPC_UNAVAILABLE);

    const outcome = await h.service.checkout({
      items: [{ productId: PRODUCT_A.id, quantity: 1 }],
      idempotencyKey: 'key-pay-err',
    });

    const order = h.orders.lastOrder()!;
    expect(outcome).toMatchObject({
      result: 'service_error',
      httpStatus: 502,
      body: { error: 'PAYMENT_SERVICE_ERROR', message: 'Payment service is unavailable. Please try again shortly.' },
    });
    expect(h.inventory.releaseStock).toHaveBeenCalledTimes(1);
    expect(h.inventory.releaseStock).toHaveBeenCalledWith({ reservation_id: 'res-' + order.id });
    expect(h.inventory.confirmStock).not.toHaveBeenCalled();
    expect(h.orders.markPaid).not.toHaveBeenCalled();
    expect(h.orders.markFailed).toHaveBeenCalledWith(order.id, expect.stringContaining('UNAVAILABLE'));
    expect(order.status).toBe('failed');
    expect(order.failureReason).toContain('PAYMENT_SERVICE_ERROR');
    expect(h.metrics.results).toEqual(['service_error']);
  });

  it('still returns the decline when releasing stock fails', async () => {
    const h = createCheckoutHarness();
    h.payments.createPayment.mockResolvedValueOnce({ ...DECLINED_PAYMENT });
    h.inventory.releaseStock.mockRejectedValueOnce({ code: 9, details: 'cannot release a confirmed reservation' });

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome.httpStatus).toBe(402);
    expect(h.inventory.releaseStock).toHaveBeenCalledTimes(1);
    expect(h.orders.markFailed).toHaveBeenCalledTimes(1);
    expect(h.metrics.results).toEqual(['payment_declined']);
  });

  it('maps a payment gRPC error that explicitly says declined to 402', async () => {
    const h = createCheckoutHarness();
    h.payments.createPayment.mockRejectedValueOnce({ code: 3, details: 'PAYMENT_DECLINED: issuer declined', message: '3 INVALID_ARGUMENT: PAYMENT_DECLINED: issuer declined' });

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome.httpStatus).toBe(402);
    expect(h.inventory.releaseStock).toHaveBeenCalledTimes(1);
    expect(h.metrics.results).toEqual(['payment_declined']);
  });

  it('returns 502 INVENTORY_CONFIRM_ERROR after a successful payment when confirm fails, without releasing or refunding', async () => {
    const h = createCheckoutHarness();
    h.inventory.confirmStock.mockRejectedValueOnce({ code: 5, details: 'reservation not found', message: '5 NOT_FOUND: reservation not found' });

    const outcome = await h.service.checkout({
      items: [{ productId: PRODUCT_A.id, quantity: 1 }],
      idempotencyKey: 'key-confirm-err',
    });

    const order = h.orders.lastOrder()!;
    expect(outcome).toMatchObject({
      result: 'service_error',
      httpStatus: 502,
      body: { error: 'INVENTORY_CONFIRM_ERROR', message: expect.stringContaining('Payment was processed') },
    });
    expect(h.payments.createPayment).toHaveBeenCalledTimes(1);
    expect(h.inventory.releaseStock).not.toHaveBeenCalled();
    expect(h.orders.markPaid).not.toHaveBeenCalled();
    expect(h.orders.markFailed).toHaveBeenCalledWith(order.id, expect.stringContaining('INVENTORY_CONFIRM_ERROR'));
    expect(order.status).toBe('failed');
    expect(h.metrics.results).toEqual(['service_error']);
  });

  it('treats a confirm response with a non-confirmed status as a confirm failure', async () => {
    const h = createCheckoutHarness();
    h.inventory.confirmStock.mockResolvedValueOnce({
      id: 'res-x', order_id: 'x', status: 'reserved', items: [], created_at: '', updated_at: '',
    });

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome.httpStatus).toBe(502);
    expect((outcome.body as { error: string }).error).toBe('INVENTORY_CONFIRM_ERROR');
    expect(h.orders.markPaid).not.toHaveBeenCalled();
    expect(h.inventory.releaseStock).not.toHaveBeenCalled();
  });

  it('replays an existing order for an idempotency key without side effects', async () => {
    const h = createCheckoutHarness();
    const existing = makeOrder({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      status: 'paid',
      idempotencyKey: 'key-replay',
      paymentReference: 'mock_ref_existing',
      totalCents: 8900,
    });
    h.orders.seed(existing);

    const outcome = await h.service.checkout({
      items: [{ productId: PRODUCT_B.id, quantity: 4 }],
      customerEmail: 'someone-else@example.com',
      idempotencyKey: 'key-replay',
    });

    expect(outcome).toMatchObject({
      result: 'success',
      httpStatus: 200,
      body: {
        order: {
          id: existing.id,
          status: 'paid',
          customerEmail: 'ada@example.com',
          totalCents: 8900,
          paymentReference: 'mock_ref_existing',
          createdAt: FIXED_CREATED_AT.toISOString(),
        },
      },
    });
    expect(h.catalog.findProductsByIds).not.toHaveBeenCalled();
    expect(h.orders.create).not.toHaveBeenCalled();
    expect(h.orders.markPaid).not.toHaveBeenCalled();
    expect(h.orders.markFailed).not.toHaveBeenCalled();
    expect(h.inventory.reserveStock).not.toHaveBeenCalled();
    expect(h.inventory.confirmStock).not.toHaveBeenCalled();
    expect(h.inventory.releaseStock).not.toHaveBeenCalled();
    expect(h.payments.createPayment).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['success']);
  });

  it('replays an existing failed order as 200 with its failed shape and no side effects', async () => {
    const h = createCheckoutHarness();
    const existing = makeOrder({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      status: 'failed',
      idempotencyKey: 'key-failed-replay',
      paymentReference: null,
      failureReason: 'INSUFFICIENT_STOCK: ...',
    });
    h.orders.seed(existing);

    const outcome = await h.service.checkout({
      items: [{ productId: PRODUCT_A.id, quantity: 1 }],
      idempotencyKey: 'key-failed-replay',
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toMatchObject({
      order: { id: existing.id, status: 'failed', paymentReference: null, failureReason: 'INSUFFICIENT_STOCK: ...' },
    });
    expect(h.orders.create).not.toHaveBeenCalled();
    expect(h.inventory.reserveStock).not.toHaveBeenCalled();
    expect(h.payments.createPayment).not.toHaveBeenCalled();
  });

  it('recovers from an idempotency key race by returning the winner order without downstream calls', async () => {
    const h = createCheckoutHarness();
    const winner = makeOrder({
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      status: 'paid',
      idempotencyKey: 'key-race',
      paymentReference: 'mock_ref_winner',
      totalCents: 8900,
    });
    h.orders.findByIdempotencyKey
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(winner);
    h.orders.create.mockRejectedValueOnce(new DuplicateIdempotencyKeyError('key-race'));

    const outcome = await h.service.checkout({
      items: [{ productId: PRODUCT_A.id, quantity: 1 }],
      idempotencyKey: 'key-race',
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toMatchObject({ order: { id: winner.id, status: 'paid' } });
    expect(h.orders.findByIdempotencyKey).toHaveBeenCalledTimes(2);
    expect(h.inventory.reserveStock).not.toHaveBeenCalled();
    expect(h.payments.createPayment).not.toHaveBeenCalled();
    expect(h.orders.markPaid).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['success']);
  });

  it('returns 400 PRODUCT_NOT_FOUND without creating an order when a product is unknown', async () => {
    const h = createCheckoutHarness();
    const unknown = '99999999-9999-4999-8999-999999999999';

    const outcome = await h.service.checkout({
      items: [
        { productId: PRODUCT_A.id, quantity: 1 },
        { productId: unknown, quantity: 1 },
      ],
      idempotencyKey: 'key-missing',
    });

    expect(outcome).toMatchObject({
      result: 'product_not_found',
      httpStatus: 400,
      body: { error: 'PRODUCT_NOT_FOUND', message: expect.stringContaining(unknown) },
    });
    expect(h.orders.create).not.toHaveBeenCalled();
    expect(h.inventory.reserveStock).not.toHaveBeenCalled();
    expect(h.payments.createPayment).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['product_not_found']);
  });

  it('rejects invalid payloads with 400 VALIDATION_ERROR and no side effects', async () => {
    const h = createCheckoutHarness();

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 0 }] });

    expect(outcome).toMatchObject({
      result: 'validation_error',
      httpStatus: 400,
      body: { error: 'VALIDATION_ERROR', message: expect.stringContaining('quantity') },
    });
    expect(h.catalog.findProductsByIds).not.toHaveBeenCalled();
    expect(h.orders.findByIdempotencyKey).not.toHaveBeenCalled();
    expect(h.orders.create).not.toHaveBeenCalled();
    expect(h.inventory.reserveStock).not.toHaveBeenCalled();
    expect(h.payments.createPayment).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['validation_error']);
  });

  it('returns 502 INVENTORY_SERVICE_ERROR for reserve transport errors and marks the order failed', async () => {
    const h = createCheckoutHarness();
    h.inventory.reserveStock.mockRejectedValueOnce(GRPC_UNAVAILABLE);

    const outcome = await h.service.checkout({
      items: [{ productId: PRODUCT_A.id, quantity: 1 }],
      idempotencyKey: 'key-reserve-err',
    });

    const order = h.orders.lastOrder()!;
    expect(outcome).toMatchObject({
      result: 'service_error',
      httpStatus: 502,
      body: { error: 'INVENTORY_SERVICE_ERROR', message: 'Inventory service is unavailable. Please try again shortly.' },
    });
    expect(order.status).toBe('failed');
    expect(h.orders.markFailed).toHaveBeenCalledWith(order.id, expect.stringContaining('INVENTORY_SERVICE_ERROR'));
    expect(h.payments.createPayment).not.toHaveBeenCalled();
    expect(h.inventory.releaseStock).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['service_error']);
  });

  it('maps INVALID_ARGUMENT on reserve to 502 INVENTORY_SERVICE_ERROR', async () => {
    const h = createCheckoutHarness();
    h.inventory.reserveStock.mockRejectedValueOnce({ code: 3, details: 'order_id must be a UUID', message: '3 INVALID_ARGUMENT: order_id must be a UUID' });

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome.httpStatus).toBe(502);
    expect((outcome.body as { error: string }).error).toBe('INVENTORY_SERVICE_ERROR');
    expect(h.payments.createPayment).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['service_error']);
  });

  it('maps NOT_FOUND on reserve to 400 PRODUCT_NOT_FOUND', async () => {
    const h = createCheckoutHarness();
    h.inventory.reserveStock.mockRejectedValueOnce({ code: 5, details: 'PRODUCT_NOT_FOUND: unknown product', message: '5 NOT_FOUND' });

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome.httpStatus).toBe(400);
    expect((outcome.body as { error: string }).error).toBe('PRODUCT_NOT_FOUND');
    expect(h.orders.markFailed).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('PRODUCT_NOT_FOUND'));
    expect(h.metrics.results).toEqual(['product_not_found']);
  });

  it('returns 502 INVENTORY_SERVICE_ERROR when reserve yields no reservation id', async () => {
    const h = createCheckoutHarness();
    h.inventory.reserveStock.mockResolvedValueOnce({ id: '', order_id: 'x', status: 'reserved', items: [], created_at: '', updated_at: '' });

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome.httpStatus).toBe(502);
    expect((outcome.body as { error: string }).error).toBe('INVENTORY_SERVICE_ERROR');
    expect(h.orders.markFailed).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('no reservation id'));
    expect(h.payments.createPayment).not.toHaveBeenCalled();
  });

  it('returns 500 INTERNAL_ERROR when the order cannot be created', async () => {
    const h = createCheckoutHarness();
    h.orders.create.mockRejectedValueOnce(new Error('connection terminated'));

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome).toMatchObject({
      result: 'service_error',
      httpStatus: 500,
      body: { error: 'INTERNAL_ERROR', message: 'Could not create the order. Please try again.' },
    });
    expect(h.inventory.reserveStock).not.toHaveBeenCalled();
    expect(h.payments.createPayment).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['service_error']);
  });

  it('returns 500 INTERNAL_ERROR when the catalog lookup fails', async () => {
    const h = createCheckoutHarness();
    h.catalog.findProductsByIds.mockRejectedValueOnce(new Error('db down'));

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome.httpStatus).toBe(500);
    expect((outcome.body as { error: string }).error).toBe('INTERNAL_ERROR');
    expect(h.orders.create).not.toHaveBeenCalled();
    expect(h.metrics.results).toEqual(['service_error']);
  });

  it('still returns the original failure when markFailed throws', async () => {
    const h = createCheckoutHarness();
    h.inventory.reserveStock.mockRejectedValueOnce(GRPC_INSUFFICIENT_STOCK);
    h.orders.markFailed.mockRejectedValueOnce(new Error('db down'));

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect(outcome.httpStatus).toBe(409);
    expect((outcome.body as { error: string }).error).toBe('INSUFFICIENT_STOCK');
    expect(h.metrics.results).toEqual(['insufficient_stock']);
  });

  it('returns 500 INTERNAL_ERROR and marks failed when markPaid fails after confirm', async () => {
    const h = createCheckoutHarness();
    h.orders.markPaid.mockRejectedValueOnce(new Error('db down'));

    const outcome = await h.service.checkout({
      items: [{ productId: PRODUCT_A.id, quantity: 1 }],
      idempotencyKey: 'key-markpaid-err',
    });

    const order = h.orders.lastOrder()!;
    expect(outcome).toMatchObject({
      result: 'service_error',
      httpStatus: 500,
      body: { error: 'INTERNAL_ERROR', message: expect.stringContaining('Payment succeeded') },
    });
    expect(h.inventory.confirmStock).toHaveBeenCalledTimes(1);
    expect(h.inventory.releaseStock).not.toHaveBeenCalled();
    expect(h.orders.markFailed).toHaveBeenCalledWith(order.id, expect.stringContaining('paid order could not be persisted'));
    expect(h.metrics.results).toEqual(['service_error']);
  });

  it('falls back to the payment id for paymentReference when provider_reference is blank', async () => {
    const h = createCheckoutHarness();
    h.payments.createPayment.mockResolvedValueOnce({
      ...SUCCEEDED_PAYMENT_PLACEHOLDER(),
    });

    const outcome = await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });

    expect((outcome.body as { order: { paymentReference: string } }).order.paymentReference).toBe('payment-1');
    expect(h.orders.markPaid).toHaveBeenCalledWith(expect.any(String), 'payment-1');
  });

  it('records exactly one checkout metric per attempt', async () => {
    const h = createCheckoutHarness();
    h.inventory.reserveStock.mockRejectedValueOnce(GRPC_INSUFFICIENT_STOCK);
    await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });
    await h.service.checkout({ items: [] });
    await h.service.checkout({ items: [{ productId: PRODUCT_A.id, quantity: 1 }] });
    expect(h.metrics.recordCheckout).toHaveBeenCalledTimes(3);
    expect(h.metrics.results).toEqual(['insufficient_stock', 'validation_error', 'success']);
  });
});

function SUCCEEDED_PAYMENT_PLACEHOLDER() {
  return {
    id: 'payment-1',
    order_id: 'order-1',
    amount_cents: 8900,
    currency: 'USD',
    status: 'succeeded' as const,
    provider: 'mock',
    provider_reference: '',
    failure_reason: '',
    created_at: '2026-01-02T03:04:05.000Z',
    updated_at: '2026-01-02T03:04:05.000Z',
  };
}