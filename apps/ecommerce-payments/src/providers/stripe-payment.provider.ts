import type { PaymentProvider, PaymentProviderRequest, PaymentProviderResult } from './payment-provider';

export const STRIPE_PAYMENT_INTENTS_URL = 'https://api.stripe.com/v1/payment_intents';

export interface StripeFetchResponse {
  status: number;
  json(): Promise<unknown>;
}

export type StripeFetch = (url: string, init: RequestInit) => Promise<StripeFetchResponse>;

export interface StripePaymentProviderOptions {
  secretKey: string;
  paymentMethod?: string;
  fetchImpl?: StripeFetch;
}

interface StripePaymentIntent {
  id?: unknown;
  status?: unknown;
  error?: { message?: unknown } | null;
  last_payment_error?: { message?: unknown } | null;
}

export class StripePaymentProvider implements PaymentProvider {
  readonly name = 'stripe';
  private readonly secretKey: string;
  private readonly paymentMethod: string;
  private readonly fetchImpl: StripeFetch;

  constructor(options: StripePaymentProviderOptions) {
    const secretKey = options?.secretKey?.trim() ?? '';
    if (!secretKey) {
      throw new Error('STRIPE_SECRET_KEY is required when PAYMENTS_PROVIDER=stripe');
    }
    this.secretKey = secretKey;
    this.paymentMethod = options.paymentMethod?.trim() || 'pm_card_visa';
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  async createPayment(input: PaymentProviderRequest): Promise<PaymentProviderResult> {
    const body = new URLSearchParams({
      amount: String(input.amount_cents),
      currency: input.currency.toLowerCase(),
      confirm: 'true',
      payment_method: this.paymentMethod,
      'metadata[order_id]': input.order_id,
    });

    let response: StripeFetchResponse;
    try {
      response = await this.fetchImpl(STRIPE_PAYMENT_INTENTS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': input.idempotency_key,
        },
        body: body.toString(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Stripe request failed: ${message}`);
    }

    let payload: StripePaymentIntent;
    try {
      const parsed: unknown = await response.json();
      payload = parsed !== null && typeof parsed === 'object' ? (parsed as StripePaymentIntent) : {};
    } catch {
      throw new Error(`Stripe returned an invalid JSON response (HTTP ${response.status})`);
    }

    const providerReference = typeof payload.id === 'string' ? payload.id : '';
    if (!payload.error && payload.status === 'succeeded') {
      return { status: 'succeeded', provider_reference: providerReference };
    }

    let failureReason = `stripe_http_${response.status}`;
    for (const candidate of [payload.error?.message, payload.last_payment_error?.message, payload.status]) {
      if (typeof candidate === 'string' && candidate.trim()) {
        failureReason = candidate.trim();
        break;
      }
    }
    return { status: 'failed', provider_reference: providerReference, failure_reason: failureReason };
  }
}
