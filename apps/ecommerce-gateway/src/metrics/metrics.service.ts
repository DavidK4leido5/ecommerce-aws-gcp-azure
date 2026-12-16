import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Histogram, Registry } from 'prom-client';
import { CheckoutMetrics, CheckoutResult, HttpMetricsRecorder } from './metrics.types';

export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

@Injectable()
export class MetricsService implements CheckoutMetrics, HttpMetricsRecorder {
  readonly registry = new Registry();
  private readonly httpRequests: Counter<'method' | 'route' | 'status'>;
  private readonly httpDuration: Histogram<'method' | 'route' | 'status'>;
  private readonly checkoutTotal: Counter<'result'>;

  constructor() {
    this.registry.setDefaultLabels({ service: 'gateway' });
    this.httpRequests = new Counter({
      name: 'ecommerce_http_requests_total',
      help: 'Total HTTP requests handled by the gateway.',
      labelNames: ['method', 'route', 'status'],
      registers: [this.registry],
    });
    this.httpDuration = new Histogram({
      name: 'ecommerce_http_request_duration_seconds',
      help: 'HTTP request duration in seconds for the gateway.',
      labelNames: ['method', 'route', 'status'],
      buckets: HTTP_DURATION_BUCKETS,
      registers: [this.registry],
    });
    this.checkoutTotal = new Counter({
      name: 'ecommerce_checkout_total',
      help: 'Checkout outcomes by result.',
      labelNames: ['result'],
      registers: [this.registry],
    });
    // Default process/event-loop metrics are collected once per gateway process.
    collectDefaultMetrics({ register: this.registry });
  }

  observeHttp(method: string, route: string, status: number, durationSeconds: number): void {
    const labels = { method, route, status: String(status) };
    this.httpRequests.inc(labels);
    this.httpDuration.observe(labels, durationSeconds);
  }

  recordCheckout(result: CheckoutResult): void {
    this.checkoutTotal.inc({ result });
  }

  render(): Promise<string> {
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }
}
