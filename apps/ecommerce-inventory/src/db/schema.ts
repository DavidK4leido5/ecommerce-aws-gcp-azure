import { sql } from 'drizzle-orm';
import { check, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const RESERVATION_STATUSES = ['reserved', 'confirmed', 'released'] as const;
export type ReservationStatusValue = (typeof RESERVATION_STATUSES)[number];

export const stock = pgTable(
  'stock',
  {
    productId: uuid('product_id').primaryKey(),
    available: integer('available').notNull(),
    reserved: integer('reserved').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('stock_available_non_negative', sql`${table.available} >= 0`),
    check('stock_reserved_non_negative', sql`${table.reserved} >= 0`),
  ],
);

export const reservations = pgTable(
  'reservations',
  {
    id: uuid('id').primaryKey(),
    orderId: uuid('order_id').notNull().unique('reservations_order_id_unique'),
    status: text('status', { enum: RESERVATION_STATUSES }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'reservations_status_check',
      sql`${table.status} in ('reserved', 'confirmed', 'released')`,
    ),
  ],
);

export const reservationItems = pgTable(
  'reservation_items',
  {
    reservationId: uuid('reservation_id')
      .notNull()
      .references(() => reservations.id, { onDelete: 'cascade' }),
    productId: uuid('product_id').notNull(),
    quantity: integer('quantity').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.reservationId, table.productId] }),
    check('reservation_items_quantity_positive', sql`${table.quantity} > 0`),
  ],
);

export type StockRow = typeof stock.$inferSelect;
export type ReservationRow = typeof reservations.$inferSelect;
export type ReservationItemRow = typeof reservationItems.$inferSelect;

export const schema = { stock, reservations, reservationItems };
