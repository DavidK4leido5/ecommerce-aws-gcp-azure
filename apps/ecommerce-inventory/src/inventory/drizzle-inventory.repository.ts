import { randomUUID } from 'node:crypto';
import { asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { ReservationStatus } from '@ecommerce/contracts';
import { reservationItems, reservations, schema, stock } from '../db/schema';
import type {
  InventoryRepository,
  ReserveStockInput,
  ReserveStockResult,
  ReservationRecord,
  StockRecord,
  StockTransitionResult,
} from './inventory.repository';
import { isUuid } from './uuid';

export type InventoryDatabase = NodePgDatabase<typeof schema>;
type DbReader = Pick<InventoryDatabase, 'select'>;

const ORDER_ID_UNIQUE_CONSTRAINT = 'reservations_order_id_unique';

class InsufficientStockError extends Error {
  constructor(
    readonly productId: string,
    readonly available: number,
    readonly requested: number,
  ) {
    super(`Insufficient stock for product ${productId}`);
    this.name = 'InsufficientStockError';
  }
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function selectReservation(reader: DbReader, where: SQL): Promise<ReservationRecord | null> {
  const [row] = await reader.select().from(reservations).where(where).limit(1);
  if (!row) return null;
  const items = await reader
    .select({ productId: reservationItems.productId, quantity: reservationItems.quantity })
    .from(reservationItems)
    .where(eq(reservationItems.reservationId, row.id))
    .orderBy(asc(reservationItems.productId));
  return {
    id: row.id,
    order_id: row.orderId,
    status: row.status as ReservationStatus,
    items: items.map((item) => ({ product_id: item.productId, quantity: item.quantity })),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function findPgError(error: unknown): { code?: string; constraint?: string } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string') {
      return {
        code: candidate.code,
        constraint: typeof candidate.constraint === 'string' ? candidate.constraint : undefined,
      };
    }
    current = candidate.cause;
  }
  return undefined;
}

/** Another request won the race to create this order's reservation; retries read the winner. */
function isOrderIdUniqueViolation(error: unknown): boolean {
  const pgError = findPgError(error);
  return (
    pgError?.code === '23505' &&
    (pgError.constraint === undefined || pgError.constraint === ORDER_ID_UNIQUE_CONSTRAINT)
  );
}

export class DrizzleInventoryRepository implements InventoryRepository {
  constructor(private readonly db: InventoryDatabase) {}

  async getStock(productIds: string[]): Promise<StockRecord[]> {
    const ids = [
      ...new Set(productIds.filter(isUuid).map((productId) => productId.toLowerCase())),
    ];
    if (ids.length === 0) return [];
    const rows = await this.db.select().from(stock).where(inArray(stock.productId, ids));
    return rows.map((row) => ({
      product_id: row.productId,
      available: row.available,
      reserved: row.reserved,
    }));
  }

  async reserveStock(input: ReserveStockInput): Promise<ReserveStockResult> {
    const existing = await selectReservation(this.db, eq(reservations.orderId, input.order_id));
    if (existing) return { kind: 'reserved', reservation: existing };

    try {
      return await this.db.transaction(async (tx) => {
        const reservationId = randomUUID();
        const now = new Date();

        // Insert the reservation before locking stock: concurrent attempts for the same
        // order_id serialize on the unique index before they hold any stock locks, and the
        // insert is rolled back with the transaction if stock turns out to be insufficient.
        await tx.insert(reservations).values({
          id: reservationId,
          orderId: input.order_id,
          status: 'reserved',
          createdAt: now,
          updatedAt: now,
        });

        const demand = new Map<string, { productId: string; quantity: number }>();
        for (const item of input.items) {
          const key = item.product_id.toLowerCase();
          const current = demand.get(key);
          if (current) current.quantity += item.quantity;
          else demand.set(key, { productId: item.product_id, quantity: item.quantity });
        }
        const entries = [...demand.entries()].sort(([a], [b]) => compareIds(a, b));

        // Lock every stock row in product_id order so concurrent reservations cannot deadlock.
        const stockIds = entries.map(([key]) => key).filter(isUuid);
        const stockRows =
          stockIds.length === 0
            ? []
            : await tx
                .select()
                .from(stock)
                .where(inArray(stock.productId, stockIds))
                .orderBy(asc(stock.productId))
                .for('update');
        const stockById = new Map(stockRows.map((row) => [row.productId, row]));

        for (const [key, entry] of entries) {
          const row = isUuid(key) ? stockById.get(key) : undefined;
          if (!row || row.available < entry.quantity) {
            throw new InsufficientStockError(entry.productId, row?.available ?? 0, entry.quantity);
          }
        }

        await tx.insert(reservationItems).values(
          entries.map(([productId, entry]) => ({
            reservationId,
            productId,
            quantity: entry.quantity,
          })),
        );

        for (const [productId, entry] of entries) {
          await tx
            .update(stock)
            .set({
              available: sql`${stock.available} - ${entry.quantity}`,
              reserved: sql`${stock.reserved} + ${entry.quantity}`,
              updatedAt: now,
            })
            .where(eq(stock.productId, productId));
        }

        const created = await selectReservation(tx, eq(reservations.id, reservationId));
        if (!created) throw new Error(`Reservation ${reservationId} was not persisted`);
        return { kind: 'reserved', reservation: created } satisfies ReserveStockResult;
      });
    } catch (error) {
      if (error instanceof InsufficientStockError) {
        return {
          kind: 'insufficient_stock',
          product_id: error.productId,
          available: error.available,
          requested: error.requested,
        };
      }
      if (isOrderIdUniqueViolation(error)) {
        const winner = await selectReservation(this.db, eq(reservations.orderId, input.order_id));
        if (winner) return { kind: 'reserved', reservation: winner };
      }
      throw error;
    }
  }

  confirmStock(reservationId: string): Promise<StockTransitionResult> {
    return this.transitionReservation(reservationId, 'confirmed');
  }

  releaseStock(reservationId: string): Promise<StockTransitionResult> {
    return this.transitionReservation(reservationId, 'released');
  }

  private async transitionReservation(
    reservationId: string,
    target: 'confirmed' | 'released',
  ): Promise<StockTransitionResult> {
    if (!isUuid(reservationId)) return { kind: 'not_found' };
    const id = reservationId.toLowerCase();

    return this.db.transaction(async (tx) => {
      // Lock the reservation first: concurrent confirm/release attempts for the same
      // reservation serialize here, so a transition is applied exactly once.
      const [row] = await tx
        .select()
        .from(reservations)
        .where(eq(reservations.id, id))
        .limit(1)
        .for('update');
      if (!row) return { kind: 'not_found' } satisfies StockTransitionResult;

      if (row.status === target) {
        const existing = await selectReservation(tx, eq(reservations.id, id));
        if (!existing) throw new Error(`Reservation ${id} disappeared while locked`);
        return { kind: 'ok', reservation: existing } satisfies StockTransitionResult;
      }
      if (row.status !== 'reserved') {
        return { kind: 'invalid_state', status: row.status } satisfies StockTransitionResult;
      }

      const items = await tx
        .select({ productId: reservationItems.productId, quantity: reservationItems.quantity })
        .from(reservationItems)
        .where(eq(reservationItems.reservationId, id))
        .orderBy(asc(reservationItems.productId));

      if (items.length > 0) {
        // Same lock order as reserveStock keeps the two paths deadlock free.
        await tx
          .select({ productId: stock.productId })
          .from(stock)
          .where(inArray(stock.productId, items.map((item) => item.productId)))
          .orderBy(asc(stock.productId))
          .for('update');
      }

      const now = new Date();
      for (const item of items) {
        const changes =
          target === 'confirmed'
            ? { reserved: sql`${stock.reserved} - ${item.quantity}`, updatedAt: now }
            : {
                available: sql`${stock.available} + ${item.quantity}`,
                reserved: sql`${stock.reserved} - ${item.quantity}`,
                updatedAt: now,
              };
        const updatedStock = await tx
          .update(stock)
          .set(changes)
          .where(eq(stock.productId, item.productId))
          .returning({ productId: stock.productId });
        if (updatedStock.length !== 1) {
          throw new Error(`Stock row ${item.productId} is missing for reservation ${id}`);
        }
      }

      const updatedReservation = await tx
        .update(reservations)
        .set({ status: target, updatedAt: now })
        .where(eq(reservations.id, id))
        .returning({ id: reservations.id });
      if (updatedReservation.length !== 1) {
        throw new Error(`Reservation ${id} could not be updated from reserved to ${target}`);
      }

      const reservation = await selectReservation(tx, eq(reservations.id, id));
      if (!reservation) throw new Error(`Reservation ${id} disappeared after update`);
      return { kind: 'ok', reservation } satisfies StockTransitionResult;
    });
  }
}
