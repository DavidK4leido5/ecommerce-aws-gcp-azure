import type { AppConfig } from '../config';
import { MockPaymentProvider } from './mock-payment.provider';
import type { PaymentProvider } from './payment-provider';
import { StripePaymentProvider } from './stripe-payment.provider';

export function createPaymentProvider(
  config: Pick<AppConfig, 'paymentsProvider' | 'mockPaymentOutcome' | 'stripeSecretKey' | 'stripeTestPaymentMethod'>,
): PaymentProvider {
  if (config.paymentsProvider === 'stripe') {
    return new StripePaymentProvider({
      secretKey: config.stripeSecretKey,
      paymentMethod: config.stripeTestPaymentMethod,
    });
  }
  return new MockPaymentProvider(config.mockPaymentOutcome);
}
