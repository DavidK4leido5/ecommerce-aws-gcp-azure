import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ClientGrpc } from '@nestjs/microservices';
import { Observable } from 'rxjs';
import { CreatePaymentRequest, Payment } from '@ecommerce/contracts';
import { unaryCall } from './rpc';

export const PAYMENTS_GRPC = 'PAYMENTS_GRPC';
export const PAYMENTS_CLIENT = Symbol('PAYMENTS_CLIENT');

export interface PaymentsGrpcService {
  CreatePayment(request: CreatePaymentRequest): Observable<Payment>;
}

export interface PaymentsClientApi {
  createPayment(request: CreatePaymentRequest): Promise<Payment>;
}

@Injectable()
export class PaymentsClient implements PaymentsClientApi, OnModuleDestroy {
  private service: PaymentsGrpcService | null = null;

  constructor(@Inject(PAYMENTS_GRPC) private readonly client: ClientGrpc) {}

  private getService(): PaymentsGrpcService {
    if (!this.service) {
      this.service = this.client.getService<PaymentsGrpcService>('Payments');
    }
    return this.service;
  }

  createPayment(request: CreatePaymentRequest): Promise<Payment> {
    return unaryCall(
      this.getService().CreatePayment({
        order_id: request.order_id,
        amount_cents: request.amount_cents,
        currency: request.currency,
        idempotency_key: request.idempotency_key,
      }),
    );
  }

  onModuleDestroy(): void {
    (this.client as unknown as { close?: () => void }).close?.();
  }
}
