import type { PaymentStatus } from '@ecommerce/contracts';
import type { PaymentRow } from '../db/schema';

export interface NewPayment {
  orderId: string;
  amountCents: number;
  currency: string;
  provider: string;
  idempotencyKey: string;
}

export interface PaymentUpdate {
  status: PaymentStatus;
  providerReference: string;
  failureReason: string;
}

export interface InsertPendingResult {
  payment: PaymentRow;
  created: boolean;
}

export interface PaymentsRepository {
  findByOrderId(orderId: string): Promise<PaymentRow | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<PaymentRow | null>;
  /**
   * Inserts a pending payment. If the order_id or idempotency_key is already
   * taken (including by a concurrent request), returns the existing row with
   * created=false instead of throwing.
   */
  insertPending(input: NewPayment): Promise<InsertPendingResult>;
  updateStatus(id: string, update: PaymentUpdate): Promise<PaymentRow>;
}

export const PAYMENTS_REPOSITORY = Symbol('PAYMENTS_REPOSITORY');
