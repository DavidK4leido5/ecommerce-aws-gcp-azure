import { describe, expect, it, vi } from 'vitest';
import type { PaymentProviderRequest } from '../src/providers/payment-provider';
import {
  STRIPE_PAYMENT_INTENTS_URL,
  StripePaymentProvider,
  type StripeFetchResponse,
} from '../src/providers/stripe-payment.provider';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const SECRET_KEY = 'sk_test_51secret';
const input: PaymentProviderRequest = {
  order_id: ORDER_ID,
  amount_cents: 2599,
  currency: 'USD',
  idempotency_key: 'idem-1',
};

function stubFetch(status: number, body: unknown) {
  return vi.fn(
    async (_url: string, _init: RequestInit): Promise<StripeFetchResponse> => ({
      status,
      json: async () => body,
    }),
  );
}

describe('StripePaymentProvider', () => {
  it('creates a PaymentIntent and returns succeeded with the provider reference', async () => {
    const fetchImpl = stubFetch(200, { id: 'pi_3Nabc123', status: 'succeeded' });
    const provider = new StripePaymentProvider({ secretKey: SECRET_KEY, fetchImpl });

    const result = await provider.createPayment(input);

    expect(result).toEqual({ status: 'succeeded', provider_reference: 'pi_3Nabc123' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(STRIPE_PAYMENT_INTENTS_URL);
    expect(url).toBe('https://api.stripe.com/v1/payment_intents');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: `Bearer ${SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': 'idem-1',
    });
    const body = new URLSearchParams(String(init.body));
    expect(body.get('amount')).toBe('2599');
    expect(body.get('currency')).toBe('usd');
    expect(body.get('confirm')).toBe('true');
    expect(body.get('payment_method')).toBe('pm_card_visa');
    expect(body.get('metadata[order_id]')).toBe(ORDER_ID);
  });

  it('uses the configured Stripe test payment method', async () => {
    const fetchImpl = stubFetch(200, { id: 'pi_3Ncustom', status: 'succeeded' });
    const provider = new StripePaymentProvider({
      secretKey: SECRET_KEY,
      paymentMethod: 'pm_card_mastercard',
      fetchImpl,
    });

    await provider.createPayment(input);

    const body = new URLSearchParams(String(fetchImpl.mock.calls[0][1].body));
    expect(body.get('payment_method')).toBe('pm_card_mastercard');
  });

  it('maps a Stripe card decline error response to failed with the error message', async () => {
    const fetchImpl = stubFetch(402, {
      error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined.' },
    });
    const provider = new StripePaymentProvider({ secretKey: SECRET_KEY, fetchImpl });

    const result = await provider.createPayment(input);

    expect(result).toEqual({
      status: 'failed',
      provider_reference: '',
      failure_reason: 'Your card was declined.',
    });
  });

  it('maps a non-succeeded PaymentIntent to failed using last_payment_error.message', async () => {
    const fetchImpl = stubFetch(200, {
      id: 'pi_3Ndeclined',
      status: 'requires_payment_method',
      last_payment_error: { message: 'Your card has insufficient funds.' },
    });
    const provider = new StripePaymentProvider({ secretKey: SECRET_KEY, fetchImpl });

    const result = await provider.createPayment(input);

    expect(result).toEqual({
      status: 'failed',
      provider_reference: 'pi_3Ndeclined',
      failure_reason: 'Your card has insufficient funds.',
    });
  });

  it('falls back to the PaymentIntent status when no Stripe error message is present', async () => {
    const fetchImpl = stubFetch(200, { id: 'pi_3N3ds', status: 'requires_action' });
    const provider = new StripePaymentProvider({ secretKey: SECRET_KEY, fetchImpl });

    const result = await provider.createPayment(input);

    expect(result).toEqual({
      status: 'failed',
      provider_reference: 'pi_3N3ds',
      failure_reason: 'requires_action',
    });
  });

  it('throws a clear error when the Stripe request fails at the network layer', async () => {
    const fetchImpl = vi.fn(async (): Promise<StripeFetchResponse> => {
      throw new TypeError('fetch failed');
    });
    const provider = new StripePaymentProvider({ secretKey: SECRET_KEY, fetchImpl });

    await expect(provider.createPayment(input)).rejects.toThrow('Stripe request failed: fetch failed');
  });

  it('throws a clear error when Stripe returns a non-JSON body', async () => {
    const fetchImpl = vi.fn(async (): Promise<StripeFetchResponse> => ({
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    }));
    const provider = new StripePaymentProvider({ secretKey: SECRET_KEY, fetchImpl });

    await expect(provider.createPayment(input)).rejects.toThrow(
      'Stripe returned an invalid JSON response (HTTP 502)',
    );
  });

  it('throws a clear error when STRIPE_SECRET_KEY is missing', () => {
    expect(() => new StripePaymentProvider({ secretKey: '' })).toThrow(/STRIPE_SECRET_KEY/);
    expect(() => new StripePaymentProvider({ secretKey: '   ' })).toThrow(/STRIPE_SECRET_KEY/);
  });
});
