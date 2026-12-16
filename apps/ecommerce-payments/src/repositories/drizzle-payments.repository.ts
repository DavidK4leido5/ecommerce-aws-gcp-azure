import { eq } from 'drizzle-orm';
import type { Database } from '../db/database.service';
import { payments } from '../db/schema';
import type { InsertPendingResult, NewPayment, PaymentUpdate, PaymentsRepository } from './payments.repository';

export class DrizzlePaymentsRepository implements PaymentsRepository {
  constructor(private readonly db: Database) {}

  async findByOrderId(orderId: string) {
    const rows = await this.db.select().from(payments).where(eq(payments.orderId, orderId)).limit(1);
    return rows[0] ?? null;
  }

  async findByIdempotencyKey(idempotencyKey: string) {
    const rows = await this.db.select().from(payments).where(eq(payments.idempotencyKey, idempotencyKey)).limit(1);
    return rows[0] ?? null;
  }

  async insertPending(input: NewPayment): Promise<InsertPendingResult> {
    const inserted = await this.db
      .insert(payments)
      .values({
        orderId: input.orderId,
        amountCents: input.amountCents,
        currency: input.currency,
        provider: input.provider,
        providerReference: '',
        status: 'pending',
        failureReason: '',
        idempotencyKey: input.idempotencyKey,
      })
      .onConflictDoNothing()
      .returning();
    if (inserted[0]) {
      return { payment: inserted[0], created: true };
    }
    const existing =
      (await this.findByOrderId(input.orderId)) ?? (await this.findByIdempotencyKey(input.idempotencyKey));
    if (!existing) {
      throw new Error('Payment insert conflicted but no existing payment was found');
    }
    return { payment: existing, created: false };
  }

  async updateStatus(id: string, update: PaymentUpdate) {
    const updated = await this.db
      .update(payments)
      .set({
        status: update.status,
        providerReference: update.providerReference,
        failureReason: update.failureReason,
        updatedAt: new Date(),
      })
      .where(eq(payments.id, id))
      .returning();
    if (!updated[0]) {
      throw new Error(`Payment ${id} not found while updating status`);
    }
    return updated[0];
  }
}
