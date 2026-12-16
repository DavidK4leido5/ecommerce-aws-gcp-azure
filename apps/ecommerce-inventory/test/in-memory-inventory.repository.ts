import { randomUUID } from 'node:crypto';
import type { ReservationStatus } from '@ecommerce/contracts';
import type {
  InventoryRepository,
  ReserveStockInput,
  ReserveStockResult,
  ReservationRecord,
  StockRecord,
  StockTransitionResult,
} from '../src/inventory/inventory.repository';

export interface StockSnapshot {
  available: number;
  reserved: number;
}

/**
 * In-memory stand-in for DrizzleInventoryRepository. It mirrors the repository's
 * observable contract (atomic multi-item reserves, order_id idempotency, state
 * transitions, idempotent confirm/release) without needing Postgres.
 */
export class InMemoryInventoryRepository implements InventoryRepository {
  private readonly stock = new Map<string, StockSnapshot>();
  private readonly reservations = new Map<string, ReservationRecord>();
  private readonly reservationIdByOrder = new Map<string, string>();

  seedStock(productId: string, available: number, reserved = 0): void {
    this.stock.set(productId.toLowerCase(), { available, reserved });
  }

  stockOf(productId: string): StockSnapshot {
    const row = this.stock.get(productId.toLowerCase());
    if (!row) throw new Error(`No stock seeded for ${productId}`);
    return { ...row };
  }

  stockSnapshot(): Record<string, StockSnapshot> {
    return Object.fromEntries(
      [...this.stock.entries()].map(([productId, row]) => [productId, { ...row }]),
    );
  }

  reservationSnapshot(): ReservationRecord[] {
    return [...this.reservations.values()].map((reservation) => structuredClone(reservation));
  }

  async getStock(productIds: string[]): Promise<StockRecord[]> {
    const rows: StockRecord[] = [];
    const seen = new Set<string>();
    for (const productId of productIds) {
      const key = productId.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const row = this.stock.get(key);
      if (row) rows.push({ product_id: key, available: row.available, reserved: row.reserved });
    }
    return rows;
  }

  async reserveStock(input: ReserveStockInput): Promise<ReserveStockResult> {
    const existingId = this.reservationIdByOrder.get(input.order_id.toLowerCase());
    if (existingId) {
      const existing = this.reservations.get(existingId);
      if (!existing) throw new Error(`In-memory reservation index is corrupt for ${existingId}`);
      return { kind: 'reserved', reservation: structuredClone(existing) };
    }

    const demand = new Map<string, { productId: string; quantity: number }>();
    for (const item of input.items) {
      const key = item.product_id.toLowerCase();
      const current = demand.get(key);
      if (current) current.quantity += item.quantity;
      else demand.set(key, { productId: item.product_id, quantity: item.quantity });
    }
    const entries = [...demand.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    // Check every line before mutating anything, like the SQL transaction does.
    for (const [key, entry] of entries) {
      const row = this.stock.get(key);
      if (!row || row.available < entry.quantity) {
        return {
          kind: 'insufficient_stock',
          product_id: entry.productId,
          available: row?.available ?? 0,
          requested: entry.quantity,
        };
      }
    }

    for (const [key, entry] of entries) {
      const row = this.stock.get(key);
      if (!row) throw new Error(`In-memory stock vanished for ${key}`);
      row.available -= entry.quantity;
      row.reserved += entry.quantity;
    }

    const now = new Date().toISOString();
    const orderId = input.order_id.toLowerCase();
    const reservation: ReservationRecord = {
      id: randomUUID(),
      order_id: orderId,
      status: 'reserved',
      items: entries.map(([productId, entry]) => ({ product_id: productId, quantity: entry.quantity })),
      created_at: now,
      updated_at: now,
    };
    this.reservations.set(reservation.id, reservation);
    this.reservationIdByOrder.set(orderId, reservation.id);
    return { kind: 'reserved', reservation: structuredClone(reservation) };
  }

  async confirmStock(reservationId: string): Promise<StockTransitionResult> {
    return this.transition(reservationId, 'confirmed');
  }

  async releaseStock(reservationId: string): Promise<StockTransitionResult> {
    return this.transition(reservationId, 'released');
  }

  private transition(reservationId: string, target: 'confirmed' | 'released'): StockTransitionResult {
    const reservation = this.reservations.get(reservationId.toLowerCase());
    if (!reservation) return { kind: 'not_found' };
    if (reservation.status === target) return { kind: 'ok', reservation: structuredClone(reservation) };
    if (reservation.status !== 'reserved') {
      return { kind: 'invalid_state', status: reservation.status as ReservationStatus };
    }

    // Validate every stock row before mutating, mirroring the locked SQL updates.
    for (const item of reservation.items) {
      const row = this.stock.get(item.product_id.toLowerCase());
      if (!row || row.reserved < item.quantity) {
        throw new Error(`In-memory stock invariant broken for ${item.product_id}`);
      }
    }
    for (const item of reservation.items) {
      const row = this.stock.get(item.product_id.toLowerCase());
      if (!row) throw new Error(`In-memory stock vanished for ${item.product_id}`);
      row.reserved -= item.quantity;
      if (target === 'released') row.available += item.quantity;
    }

    reservation.status = target;
    reservation.updated_at = new Date().toISOString();
    return { kind: 'ok', reservation: structuredClone(reservation) };
  }
}
