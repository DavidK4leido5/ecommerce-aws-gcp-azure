import type { MockPaymentOutcome } from '../config';
import type { PaymentProvider, PaymentProviderRequest, PaymentProviderResult } from './payment-provider';

export const MOCK_DECLINED_REASON = 'mock_payment_declined';

export class MockPaymentProvider implements PaymentProvider {
  readonly name = 'mock';

  constructor(private readonly outcome: MockPaymentOutcome = 'success') {}

  async createPayment(input: PaymentProviderRequest): Promise<PaymentProviderResult> {
    if (this.outcome === 'fail') {
      return { status: 'failed', provider_reference: '', failure_reason: MOCK_DECLINED_REASON };
    }
    return { status: 'succeeded', provider_reference: `mock_${input.order_id}` };
  }
}
