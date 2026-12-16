import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Payment, Reservation } from '@ecommerce/contracts';
import { CATALOG_LOOKUP, CatalogLookup } from '../catalog/catalog.service';
import { CatalogProduct } from '../catalog/catalog.repository';
import { classifyInventoryReserveError, classifyPaymentError, formatGrpcError } from '../grpc/grpc-errors';
import { INVENTORY_CLIENT, InventoryClientApi } from '../grpc/inventory.client';
import { PAYMENTS_CLIENT, PaymentsClientApi } from '../grpc/payments.client';
import { CHECKOUT_METRICS, CheckoutMetrics, CheckoutResult } from '../metrics/metrics.types';
import { OrderResponse, toOrderResponse } from './order.mapper';
import { DuplicateIdempotencyKeyError, ORDER_REPOSITORY, OrderRepository } from './order.repository';
import { OrderItemRecord, OrderRecord } from './order.types';
import { parseCheckoutRequest } from './checkout.schema';

export type CheckoutErrorCode =
  | 'VALIDATION_ERROR'
  | 'PRODUCT_NOT_FOUND'
  | 'INSUFFICIENT_STOCK'
  | 'PAYMENT_DECLINED'
  | 'PAYMENT_SERVICE_ERROR'
  | 'INVENTORY_SERVICE_ERROR'
  | 'INVENTORY_CONFIRM_ERROR'
  | 'INTERNAL_ERROR';

export interface CheckoutSuccessOutcome {
  result: 'success';
  httpStatus: 200 | 201;
  body: { order: OrderResponse };
}

export interface CheckoutFailureOutcome {
  result: Exclude<CheckoutResult, 'success'>;
  httpStatus: number;
  body: { error: CheckoutErrorCode; message: string };
}

export type CheckoutOutcome = CheckoutSuccessOutcome | CheckoutFailureOutcome;

const MAX_FAILURE_REASON_LENGTH = 500;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Checkout saga:
 *   1. validate + aggregate, replay an existing idempotencyKey
 *   2. load products and compute totals server-side
 *   3. persist pending_payment order + items atomically
 *   4. inventory.ReserveStock
 *   5. payments.CreatePayment
 *   6. on succeeded: inventory.ConfirmStock, mark order paid, return 201
 *   7. insufficient stock -> mark failed, 409, never call payments
 *   8. declined / payment gRPC error -> release stock best-effort, mark failed, 402 / 502
 *   9. inventory reserve error -> mark failed, 502
 *  10. confirm error after successful payment -> mark failed, 502; no release or refund in v1
 */
@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  constructor(
    @Inject(ORDER_REPOSITORY) private readonly orders: OrderRepository,
    @Inject(CATALOG_LOOKUP) private readonly catalog: CatalogLookup,
    @Inject(INVENTORY_CLIENT) private readonly inventory: InventoryClientApi,
    @Inject(PAYMENTS_CLIENT) private readonly payments: PaymentsClientApi,
    @Inject(CHECKOUT_METRICS) private readonly metrics: CheckoutMetrics,
  ) {}

  async checkout(rawBody: unknown): Promise<CheckoutOutcome> {
    const parsed = parseCheckoutRequest(rawBody);
    if (!parsed.ok) {
      return this.failure('validation_error', 400, 'VALIDATION_ERROR', parsed.message);
    }
    const request = parsed.value;

    // (1) Idempotent replay: return the existing order without any side effects.
    if (request.idempotencyKey) {
      let existing: OrderRecord | null;
      try {
        existing = await this.orders.findByIdempotencyKey(request.idempotencyKey);
      } catch (error) {
        this.logger.error(`idempotency lookup failed: ${errorMessage(error)}`);
        return this.failure('service_error', 500, 'INTERNAL_ERROR', 'Could not check the previous order. Please try again.');
      }
      if (existing) {
        this.logger.log(`idempotent replay for key ${request.idempotencyKey} -> order ${existing.id} (${existing.status})`);
        return this.success(existing, 200);
      }
    }

    // (2) Load products; unknown product ids end the flow before any order exists.
    let products: CatalogProduct[];
    try {
      products = await this.catalog.findProductsByIds(request.items.map((item) => item.productId));
    } catch (error) {
      this.logger.error(`product lookup failed: ${errorMessage(error)}`);
      return this.failure('service_error', 500, 'INTERNAL_ERROR', 'Could not load the catalog. Please try again.');
    }
    const productsById = new Map(products.map((product) => [product.id.toLowerCase(), product]));
    const missingProductIds = request.items
      .map((item) => item.productId)
      .filter((productId) => !productsById.has(productId));
    if (missingProductIds.length > 0) {
      return this.failure(
        'product_not_found',
        400,
        'PRODUCT_NOT_FOUND',
        `Unknown product${missingProductIds.length > 1 ? 's' : ''}: ${missingProductIds.join(', ')}.`,
      );
    }

    // Totals and line prices always come from the catalog, never from the client.
    const orderItems: OrderItemRecord[] = request.items.map((item) => {
      const product = productsById.get(item.productId) as CatalogProduct;
      return {
        productId: product.id,
        name: product.name,
        unitPriceCents: product.priceCents,
        quantity: item.quantity,
      };
    });
    const totalCents = orderItems.reduce((sum, item) => sum + item.unitPriceCents * item.quantity, 0);
    // ponytail: catalog is single-currency (USD); a mixed-currency catalog would need per-currency orders.
    const currency = (productsById.get(request.items[0].productId) as CatalogProduct).currency;
    const orderId = randomUUID();

    // (3) Create the pending_payment order and items atomically.
    let order: OrderRecord;
    try {
      order = await this.orders.create({
        id: orderId,
        customerEmail: request.customerEmail,
        totalCents,
        currency,
        idempotencyKey: request.idempotencyKey,
        items: orderItems,
      });
    } catch (error) {
      if (error instanceof DuplicateIdempotencyKeyError && request.idempotencyKey) {
        // Concurrent request with the same key won the insert; return its order.
        try {
          const existing = await this.orders.findByIdempotencyKey(request.idempotencyKey);
          if (existing) return this.success(existing, 200);
        } catch (lookupError) {
          this.logger.error(`idempotency lookup after duplicate key failed: ${errorMessage(lookupError)}`);
        }
        this.logger.error(`duplicate idempotency key ${request.idempotencyKey} but no existing order was found`);
        return this.failure('service_error', 500, 'INTERNAL_ERROR', 'Could not reconcile the previous order. Please try again.');
      }
      this.logger.error(`order create failed: ${errorMessage(error)}`);
      return this.failure('service_error', 500, 'INTERNAL_ERROR', 'Could not create the order. Please try again.');
    }

    // (4) Reserve stock.
    let reservation: Reservation;
    try {
      reservation = await this.inventory.reserveStock({
        order_id: order.id,
        items: orderItems.map((item) => ({ product_id: item.productId, quantity: item.quantity })),
      });
    } catch (error) {
      const kind = classifyInventoryReserveError(error);
      const detail = formatGrpcError(error);
      this.logger.warn(`reserve stock failed for order ${order.id}: ${detail}`);
      if (kind === 'insufficient_stock') {
        await this.markFailed(order.id, `INSUFFICIENT_STOCK: ${detail}`);
        return this.failure(
          'insufficient_stock',
          409,
          'INSUFFICIENT_STOCK',
          'Not enough stock for one or more items in your cart.',
        );
      }
      if (kind === 'product_not_found') {
        await this.markFailed(order.id, `PRODUCT_NOT_FOUND: ${detail}`);
        return this.failure('product_not_found', 400, 'PRODUCT_NOT_FOUND', 'One or more items are no longer available.');
      }
      await this.markFailed(order.id, `INVENTORY_SERVICE_ERROR: ${detail}`);
      return this.failure(
        'service_error',
        502,
        'INVENTORY_SERVICE_ERROR',
        'Inventory service is unavailable. Please try again shortly.',
      );
    }
    const reservationId = typeof reservation?.id === 'string' ? reservation.id.trim() : '';
    if (!reservationId) {
      const detail = 'ReserveStock returned no reservation id';
      this.logger.error(`inventory reserve failed for order ${order.id}: ${detail}`);
      await this.markFailed(order.id, `INVENTORY_SERVICE_ERROR: ${detail}`);
      return this.failure(
        'service_error',
        502,
        'INVENTORY_SERVICE_ERROR',
        'Inventory service returned an invalid reservation. Please try again shortly.',
      );
    }

    // (5) Create the payment. Any failure after reservation releases the stock first.
    let payment: Payment;
    try {
      payment = await this.payments.createPayment({
        order_id: order.id,
        amount_cents: totalCents,
        currency,
        idempotency_key: order.id,
      });
    } catch (error) {
      const detail = formatGrpcError(error);
      const kind = classifyPaymentError(error);
      this.logger.warn(`payment call failed for order ${order.id}: ${detail}`);
      await this.releaseReservation(order.id, reservationId);
      if (kind === 'declined') {
        await this.markFailed(order.id, `PAYMENT_DECLINED: ${detail}`);
        return this.failure('payment_declined', 402, 'PAYMENT_DECLINED', 'Payment was declined. No charge was made.');
      }
      await this.markFailed(order.id, `PAYMENT_SERVICE_ERROR: ${detail}`);
      return this.failure(
        'service_error',
        502,
        'PAYMENT_SERVICE_ERROR',
        'Payment service is unavailable. Please try again shortly.',
      );
    }

    // (8a) Provider decline arrives as a normal Payment with status !== 'succeeded'.
    if (payment?.status !== 'succeeded') {
      const reason = payment?.failure_reason?.trim() || `payment status ${payment?.status ?? 'missing'}`;
      this.logger.warn(`payment declined for order ${order.id}: ${reason}`);
      await this.releaseReservation(order.id, reservationId);
      await this.markFailed(order.id, `PAYMENT_DECLINED: ${reason}`);
      return this.failure('payment_declined', 402, 'PAYMENT_DECLINED', 'Payment was declined. No charge was made.');
    }

    // (6)/(10) Confirm stock. A failure here happens after a successful payment.
    try {
      const confirmed = await this.inventory.confirmStock({ reservation_id: reservationId });
      if (confirmed?.status && confirmed.status !== 'confirmed') {
        throw new Error(`unexpected reservation status "${confirmed.status}"`);
      }
    } catch (error) {
      const detail = formatGrpcError(error);
      this.logger.error(
        `confirm stock failed after payment for order ${order.id} (payment ${payment.provider_reference || payment.id || 'unknown'}): ${detail}`,
      );
      // v1: no refund or release here; stock is confirmed/unknown and the payment is captured.
      await this.markFailed(order.id, `INVENTORY_CONFIRM_ERROR: ${detail}`);
      return this.failure(
        'service_error',
        502,
        'INVENTORY_CONFIRM_ERROR',
        'Payment was processed, but the order could not be confirmed. Please contact support before retrying.',
      );
    }

    // Mark paid and store the provider reference (fallback to the payment id for receipts).
    const paymentReference = payment.provider_reference?.trim() || payment.id?.trim() || null;
    try {
      await this.orders.markPaid(order.id, paymentReference);
    } catch (error) {
      const detail = errorMessage(error);
      this.logger.error(
        `mark paid failed for order ${order.id} after payment ${paymentReference ?? 'unknown'}: ${detail}`,
      );
      await this.markFailed(order.id, `INTERNAL_ERROR: paid order could not be persisted (payment ${paymentReference ?? 'unknown'})`);
      return this.failure(
        'service_error',
        500,
        'INTERNAL_ERROR',
        'Payment succeeded, but the order could not be finalized. Please contact support before retrying.',
      );
    }

    const paidOrder: OrderRecord = { ...order, status: 'paid', paymentReference, failureReason: null };
    return this.success(paidOrder, 201);
  }

  private success(order: OrderRecord, httpStatus: 200 | 201): CheckoutSuccessOutcome {
    this.metrics.recordCheckout('success');
    return { result: 'success', httpStatus, body: { order: toOrderResponse(order) } };
  }

  private failure(
    result: Exclude<CheckoutResult, 'success'>,
    httpStatus: number,
    error: CheckoutErrorCode,
    message: string,
  ): CheckoutFailureOutcome {
    this.metrics.recordCheckout(result);
    return { result, httpStatus, body: { error, message } };
  }

  /** Best-effort: a release failure is logged but never changes the HTTP outcome. */
  private async releaseReservation(orderId: string, reservationId: string): Promise<void> {
    try {
      await this.inventory.releaseStock({ reservation_id: reservationId });
    } catch (error) {
      this.logger.warn(
        `release stock failed for order ${orderId} (reservation ${reservationId}): ${formatGrpcError(error)}`,
      );
    }
  }

  /** Best-effort: the original checkout error is still returned if the status update fails. */
  private async markFailed(orderId: string, failureReason: string): Promise<void> {
    try {
      await this.orders.markFailed(orderId, failureReason.slice(0, MAX_FAILURE_REASON_LENGTH));
    } catch (error) {
      this.logger.error(
        `could not mark order ${orderId} failed (${failureReason.slice(0, 120)}): ${errorMessage(error)}`,
      );
    }
  }
}
