import type { ReservationItem, ReservationStatus } from '@ecommerce/contracts';

export interface StockRecord {
  product_id: string;
  available: number;
  reserved: number;
}

export interface ReservationRecord {
  id: string;
  order_id: string;
  status: ReservationStatus;
  items: ReservationItem[];
  created_at: string;
  updated_at: string;
}

export interface ReserveStockInput {
  order_id: string;
  items: ReservationItem[];
}

export type ReserveStockResult =
  | { kind: 'reserved'; reservation: ReservationRecord }
  | {
      kind: 'insufficient_stock';
      product_id: string;
      available: number;
      requested: number;
    };

export type StockTransitionResult =
  | { kind: 'ok'; reservation: ReservationRecord }
  | { kind: 'not_found' }
  | { kind: 'invalid_state'; status: ReservationStatus };

/**
 * Persistence boundary for inventory. Implementations must make reserveStock atomic
 * across all items and make reserve/confirm/release idempotent and concurrency safe.
 */
export interface InventoryRepository {
  /** Returns rows for the requested product ids that exist; unknown ids are omitted. */
  getStock(productIds: string[]): Promise<StockRecord[]>;
  reserveStock(input: ReserveStockInput): Promise<ReserveStockResult>;
  confirmStock(reservationId: string): Promise<StockTransitionResult>;
  releaseStock(reservationId: string): Promise<StockTransitionResult>;
}

export const INVENTORY_REPOSITORY = Symbol('INVENTORY_REPOSITORY');
