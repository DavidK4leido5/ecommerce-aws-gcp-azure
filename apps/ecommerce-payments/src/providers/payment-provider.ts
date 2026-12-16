export interface PaymentProviderRequest {
  order_id: string;
  amount_cents: number;
  currency: string;
  idempotency_key: string;
}

export interface PaymentProviderResult {
  status: 'succeeded' | 'failed';
  provider_reference: string;
  failure_reason?: string;
}

export interface PaymentProvider {
  readonly name: string;
  createPayment(input: PaymentProviderRequest): Promise<PaymentProviderResult>;
}

export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');
