import { Inject, Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { status as GrpcStatus } from '@grpc/grpc-js';
import type { CreatePaymentRequest, GetPaymentRequest, Payment } from '@ecommerce/contracts';
import type { PaymentRow } from './db/schema';
import { PAYMENT_PROVIDER, type PaymentProvider, type PaymentProviderRequest, type PaymentProviderResult } from './providers/payment-provider';
import { PAYMENTS_REPOSITORY, type PaymentsRepository } from './repositories/payments.repository';

const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const MAX_FAILURE_REASON_LENGTH = 500;

type NormalizedCreatePayment = PaymentProviderRequest;

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function invalidArgument(message: string): never {
  throw new RpcException({ code: GrpcStatus.INVALID_ARGUMENT, message });
}

function normalizeCreatePayment(request: CreatePaymentRequest): NormalizedCreatePayment {
  const orderId = readTrimmedString(request?.order_id);
  if (!orderId) {
    invalidArgument('order_id is required');
  }
  const amountCents = request?.amount_cents;
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) {
    invalidArgument('amount_cents must be an integer greater than 0');
  }
  const currency = readTrimmedString(request?.currency).toUpperCase();
  if (!CURRENCY_PATTERN.test(currency)) {
    invalidArgument('currency must be a 3-letter ISO 4217 code');
  }
  const idempotencyKey = readTrimmedString(request?.idempotency_key) || orderId;
  return { order_id: orderId, amount_cents: amountCents, currency, idempotency_key: idempotencyKey };
}

function failureReasonFromError(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return (message.trim() || 'provider_error').slice(0, MAX_FAILURE_REASON_LENGTH);
}

function failureReasonFromResult(result: PaymentProviderResult): string {
  return (result.failure_reason ?? '').trim().slice(0, MAX_FAILURE_REASON_LENGTH) || 'payment_failed';
}

function toIsoString(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function toPayment(row: PaymentRow): Payment {
  return {
    id: row.id,
    order_id: row.orderId,
    amount_cents: row.amountCents,
    currency: row.currency,
    status: row.status,
    provider: row.provider,
    provider_reference: row.providerReference,
    failure_reason: row.failureReason,
    created_at: toIsoString(row.createdAt),
    updated_at: toIsoString(row.updatedAt),
  };
}

@Injectable()
export class PaymentsService {
  constructor(
    @Inject(PAYMENTS_REPOSITORY) private readonly repository: PaymentsRepository,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  async createPayment(request: CreatePaymentRequest): Promise<Payment> {
    const input = normalizeCreatePayment(request);
    const existing = await this.findExisting(input);
    if (existing) {
      return toPayment(existing);
    }

    const insert = await this.repository.insertPending({
      orderId: input.order_id,
      amountCents: input.amount_cents,
      currency: input.currency,
      provider: this.provider.name,
      idempotencyKey: input.idempotency_key,
    });
    if (!insert.created) {
      return toPayment(this.ensureConsistent(insert.payment, input));
    }

    const pending = insert.payment;
    let result: PaymentProviderResult;
    try {
      result = await this.provider.createPayment(input);
    } catch (error) {
      const failed = await this.repository.updateStatus(pending.id, {
        status: 'failed',
        providerReference: '',
        failureReason: failureReasonFromError(error),
      });
      return toPayment(failed);
    }

    if (result.status === 'succeeded') {
      const succeeded = await this.repository.updateStatus(pending.id, {
        status: 'succeeded',
        providerReference: result.provider_reference,
        failureReason: '',
      });
      return toPayment(succeeded);
    }

    const failed = await this.repository.updateStatus(pending.id, {
      status: 'failed',
      providerReference: result.provider_reference,
      failureReason: failureReasonFromResult(result),
    });
    return toPayment(failed);
  }

  async getPayment(request: GetPaymentRequest): Promise<Payment> {
    const orderId = readTrimmedString(request?.order_id);
    if (!orderId) {
      invalidArgument('order_id is required');
    }
    const row = await this.repository.findByOrderId(orderId);
    if (!row) {
      throw new RpcException({ code: GrpcStatus.NOT_FOUND, message: `Payment not found for order ${orderId}` });
    }
    return toPayment(row);
  }

  private async findExisting(input: NormalizedCreatePayment): Promise<PaymentRow | null> {
    const [byOrder, byKey] = await Promise.all([
      this.repository.findByOrderId(input.order_id),
      this.repository.findByIdempotencyKey(input.idempotency_key),
    ]);
    if (byOrder && byKey && byOrder.id !== byKey.id) {
      throw new RpcException({
        code: GrpcStatus.ALREADY_EXISTS,
        message: 'order_id and idempotency_key match different payments',
      });
    }
    const existing = byOrder ?? byKey;
    return existing ? this.ensureConsistent(existing, input) : null;
  }

  private ensureConsistent(existing: PaymentRow, input: NormalizedCreatePayment): PaymentRow {
    if (existing.orderId !== input.order_id) {
      throw new RpcException({
        code: GrpcStatus.ALREADY_EXISTS,
        message: 'idempotency_key has already been used for a different order',
      });
    }
    if (existing.amountCents !== input.amount_cents || existing.currency !== input.currency) {
      throw new RpcException({
        code: GrpcStatus.FAILED_PRECONDITION,
        message: 'a payment already exists for this order with a different amount or currency',
      });
    }
    return existing;
  }
}
