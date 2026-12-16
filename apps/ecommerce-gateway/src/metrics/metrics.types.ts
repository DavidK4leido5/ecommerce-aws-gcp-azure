export type CheckoutResult =
  | 'success'
  | 'payment_declined'
  | 'insufficient_stock'
  | 'product_not_found'
  | 'validation_error'
  | 'service_error';

export interface CheckoutMetrics {
  recordCheckout(result: CheckoutResult): void;
}

export const CHECKOUT_METRICS = Symbol('CHECKOUT_METRICS');

export interface HttpMetricsRecorder {
  observeHttp(method: string, route: string, status: number, durationSeconds: number): void;
}
