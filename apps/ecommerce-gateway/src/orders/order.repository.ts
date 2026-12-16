import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { normalizeUuid } from '../common/uuid';
import { DatabaseConnection } from '../db/client';
import { OrderItemRow, orderItems, OrderRow, orders } from '../db/schema';
import { CreateOrderInput, OrderRecord, OrderStatus } from './order.types';

export const ORDER_REPOSITORY = Symbol('ORDER_REPOSITORY');

export class DuplicateIdempotencyKeyError extends Error {
  constructor(idempotencyKey: string) {
    super(`An order already exists for idempotency key "${idempotencyKey}"`);
    this.name = 'DuplicateIdempotencyKeyError';
  }
}

export interface OrderRepository {
  findById(id: string): Promise<OrderRecord | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<OrderRecord | null>;
  /** Inserts the pending_payment order and its items atomically. */
  create(input: CreateOrderInput): Promise<OrderRecord>;
  markPaid(id: string, paymentReference: string | null): Promise<void>;
  markFailed(id: string, failureReason: string): Promise<void>;
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === '23505') return true;
    current = candidate.cause;
  }
  return false;
}

function toOrderItemRecord(row: OrderItemRow): { productId: string; name: string; unitPriceCents: number; quantity: number } {
  return {
    productId: row.productId,
    name: row.name,
    unitPriceCents: row.unitPriceCents,
    quantity: row.quantity,
  };
}

@Injectable()
export class DrizzleOrderRepository implements OrderRepository {
  constructor(@Inject(DatabaseConnection) private readonly database: DatabaseConnection) {}

  async findById(id: string): Promise<OrderRecord | null> {
    const orderId = normalizeUuid(id);
    if (!orderId) return null;
    const [order] = await this.database.db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) return null;
    return this.withItems(order);
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<OrderRecord | null> {
    const key = idempotencyKey.trim();
    if (!key) return null;
    const [order] = await this.database.db
      .select()
      .from(orders)
      .where(eq(orders.idempotencyKey, key))
      .limit(1);
    if (!order) return null;
    return this.withItems(order);
  }

  async create(input: CreateOrderInput): Promise<OrderRecord> {
    const createdAt = new Date();
    try {
      await this.database.db.transaction(async (tx) => {
        await tx.insert(orders).values({
          id: input.id,
          status: 'pending_payment',
          customerEmail: input.customerEmail,
          totalCents: input.totalCents,
          currency: input.currency,
          idempotencyKey: input.idempotencyKey,
          paymentReference: null,
          failureReason: null,
          createdAt,
          updatedAt: createdAt,
        });
        if (input.items.length > 0) {
          await tx.insert(orderItems).values(
            input.items.map((item) => ({
              id: randomUUID(),
              orderId: input.id,
              productId: item.productId,
              name: item.name,
              unitPriceCents: item.unitPriceCents,
              quantity: item.quantity,
            })),
          );
        }
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DuplicateIdempotencyKeyError(input.idempotencyKey ?? '');
      }
      throw error;
    }
    return {
      id: input.id,
      status: 'pending_payment',
      customerEmail: input.customerEmail,
      totalCents: input.totalCents,
      currency: input.currency,
      idempotencyKey: input.idempotencyKey,
      paymentReference: null,
      failureReason: null,
      createdAt,
      items: input.items.map((item) => ({ ...item })),
    };
  }

  async markPaid(id: string, paymentReference: string | null): Promise<void> {
    await this.database.db
      .update(orders)
      .set({ status: 'paid', paymentReference, failureReason: null, updatedAt: new Date() })
      .where(eq(orders.id, id));
  }

  async markFailed(id: string, failureReason: string): Promise<void> {
    await this.database.db
      .update(orders)
      .set({ status: 'failed', failureReason: failureReason.slice(0, 500), updatedAt: new Date() })
      .where(eq(orders.id, id));
  }

  private async withItems(order: OrderRow): Promise<OrderRecord> {
    const items = await this.database.db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, order.id))
      .orderBy(asc(orderItems.name), asc(orderItems.id));
    return {
      id: order.id,
      status: order.status as OrderStatus,
      customerEmail: order.customerEmail,
      totalCents: order.totalCents,
      currency: order.currency,
      idempotencyKey: order.idempotencyKey,
      paymentReference: order.paymentReference,
      failureReason: order.failureReason,
      createdAt: order.createdAt,
      items: items.map(toOrderItemRecord),
    };
  }
}
