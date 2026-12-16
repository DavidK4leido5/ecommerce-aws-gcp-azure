import { vi } from 'vitest';
import {
  ConfirmStockRequest,
  CreatePaymentRequest,
  GetStockRequest,
  GetStockResponse,
  Payment,
  ReleaseStockRequest,
  Reservation,
  ReserveStockRequest,
} from '@ecommerce/contracts';
import { CatalogLookup } from '../src/catalog/catalog.service';
import { CatalogProduct } from '../src/catalog/catalog.repository';
import { InventoryClientApi } from '../src/grpc/inventory.client';
import { PaymentsClientApi } from '../src/grpc/payments.client';
import { CheckoutMetrics, CheckoutResult } from '../src/metrics/metrics.types';
import { CheckoutService } from '../src/orders/checkout.service';
import { DuplicateIdempotencyKeyError, OrderRepository } from '../src/orders/order.repository';
import { CreateOrderInput, OrderRecord } from '../src/orders/order.types';

export const PRODUCT_A: CatalogProduct = {
  id: '11111111-1111-4111-8111-111111111101',
  name: 'Studio Headphones',
  description: 'Closed-back wireless headphones tuned for long listening sessions.',
  priceCents: 8900,
  currency: 'USD',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

export const PRODUCT_B: CatalogProduct = {
  id: '11111111-1111-4111-8111-111111111102',
  name: 'Mechanical Keyboard',
  description: 'Compact hot-swappable keyboard with tactile switches and a walnut frame.',
  priceCents: 12900,
  currency: 'USD',
  createdAt: new Date('2026-01-01T00:00:01.000Z'),
};

export const PRODUCT_C: CatalogProduct = {
  id: '11111111-1111-4111-8111-111111111103',
  name: 'Ceramic Pour-Over Set',
  description: 'Hand-glazed dripper and carafe for a slower morning routine.',
  priceCents: 4200,
  currency: 'USD',
  createdAt: new Date('2026-01-01T00:00:02.000Z'),
};

export const FIXED_CREATED_AT = new Date('2026-01-02T03:04:05.000Z');

export function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    status: 'paid',
    customerEmail: 'ada@example.com',
    totalCents: 8900,
    currency: 'USD',
    idempotencyKey: null,
    paymentReference: 'mock_ref_existing',
    failureReason: null,
    createdAt: FIXED_CREATED_AT,
    items: [{ productId: PRODUCT_A.id, name: PRODUCT_A.name, unitPriceCents: PRODUCT_A.priceCents, quantity: 1 }],
    ...overrides,
  };
}

export const GRPC_INSUFFICIENT_STOCK = {
  code: 9,
  details: 'INSUFFICIENT_STOCK: product 11111111-1111-4111-8111-111111111101 available 1, requested 2',
  message: '9 FAILED_PRECONDITION: INSUFFICIENT_STOCK: product 11111111-1111-4111-8111-111111111101 available 1, requested 2',
};

export const GRPC_UNAVAILABLE = {
  code: 14,
  details: 'No connection established',
  message: '14 UNAVAILABLE: No connection established',
};

export const RESERVATION: Reservation = {
  id: 'reservation-1',
  order_id: 'order-1',
  status: 'reserved',
  items: [],
  created_at: '2026-01-02T03:04:05.000Z',
  updated_at: '2026-01-02T03:04:05.000Z',
};

export const SUCCEEDED_PAYMENT: Payment = {
  id: 'payment-1',
  order_id: 'order-1',
  amount_cents: 8900,
  currency: 'USD',
  status: 'succeeded',
  provider: 'mock',
  provider_reference: 'mock_ref_123',
  failure_reason: '',
  created_at: '2026-01-02T03:04:05.000Z',
  updated_at: '2026-01-02T03:04:05.000Z',
};

export const DECLINED_PAYMENT: Payment = {
  ...SUCCEEDED_PAYMENT,
  id: 'payment-declined',
  status: 'failed',
  provider_reference: '',
  failure_reason: 'mock_payment_declined',
};

export class FakeOrderRepository implements OrderRepository {
  readonly orders = new Map<string, OrderRecord>();
  readonly findById = vi.fn(async (id: string): Promise<OrderRecord | null> => this.orders.get(id) ?? null);
  readonly findByIdempotencyKey = vi.fn(async (key: string): Promise<OrderRecord | null> => {
    for (const order of this.orders.values()) {
      if (order.idempotencyKey === key) return order;
    }
    return null;
  });
  readonly create = vi.fn(async (input: CreateOrderInput): Promise<OrderRecord> => {
    for (const existing of this.orders.values()) {
      if (input.idempotencyKey !== null && existing.idempotencyKey === input.idempotencyKey) {
        throw new DuplicateIdempotencyKeyError(input.idempotencyKey);
      }
    }
    const record: OrderRecord = {
      id: input.id, status: 'pending_payment', customerEmail: input.customerEmail, totalCents: input.totalCents,
      currency: input.currency, idempotencyKey: input.idempotencyKey, paymentReference: null, failureReason: null,
      createdAt: FIXED_CREATED_AT, items: input.items.map((item) => ({ ...item })),
    };
    this.orders.set(record.id, record);
    return { ...record, items: record.items.map((item) => ({ ...item })) };
  });
  readonly markPaid = vi.fn(async (id: string, paymentReference: string | null): Promise<void> => {
    const order = this.orders.get(id);
    if (order) { order.status = 'paid'; order.paymentReference = paymentReference; order.failureReason = null; }
  });
  readonly markFailed = vi.fn(async (id: string, failureReason: string): Promise<void> => {
    const order = this.orders.get(id);
    if (order) { order.status = 'failed'; order.failureReason = failureReason; }
  });

  seed(order: OrderRecord): void { this.orders.set(order.id, order); }
  lastOrder(): OrderRecord | undefined { return [...this.orders.values()].at(-1); }
}

export class FakeCatalog implements CatalogLookup {
  readonly findProductsByIds = vi.fn(async (ids: string[]): Promise<CatalogProduct[]> =>
    this.products.filter((product) => ids.includes(product.id)),
  );
  constructor(readonly products: CatalogProduct[] = [PRODUCT_A, PRODUCT_B, PRODUCT_C]) {}
}

export class FakeInventory implements InventoryClientApi {
  readonly getStock = vi.fn(async (request: GetStockRequest): Promise<GetStockResponse> => ({
    items: request.product_ids.map((productId) => ({ product_id: productId, available: 5, reserved: 0 })),
  }));
  readonly reserveStock = vi.fn(async (request: ReserveStockRequest): Promise<Reservation> => ({
    ...RESERVATION, id: `res-${request.order_id}`, order_id: request.order_id, items: request.items,
  }));
  readonly confirmStock = vi.fn(async (request: ConfirmStockRequest): Promise<Reservation> => ({
    ...RESERVATION, id: request.reservation_id, status: 'confirmed',
  }));
  readonly releaseStock = vi.fn(async (request: ReleaseStockRequest): Promise<Reservation> => ({
    ...RESERVATION, id: request.reservation_id, status: 'released',
  }));
}

export class FakePayments implements PaymentsClientApi {
  readonly createPayment = vi.fn(async (request: CreatePaymentRequest): Promise<Payment> => ({
    ...SUCCEEDED_PAYMENT, order_id: request.order_id, amount_cents: request.amount_cents, currency: request.currency,
  }));
}

export class FakeCheckoutMetrics implements CheckoutMetrics {
  readonly results: CheckoutResult[] = [];
  readonly recordCheckout = vi.fn((result: CheckoutResult): void => { this.results.push(result); });
}

export interface CheckoutHarness {
  service: CheckoutService;
  orders: FakeOrderRepository;
  catalog: FakeCatalog;
  inventory: FakeInventory;
  payments: FakePayments;
  metrics: FakeCheckoutMetrics;
}

export function createCheckoutHarness(products?: CatalogProduct[]): CheckoutHarness {
  const orders = new FakeOrderRepository();
  const catalog = new FakeCatalog(products);
  const inventory = new FakeInventory();
  const payments = new FakePayments();
  const metrics = new FakeCheckoutMetrics();
  const service = new CheckoutService(orders, catalog, inventory, payments, metrics);
  return { service, orders, catalog, inventory, payments, metrics };
}
