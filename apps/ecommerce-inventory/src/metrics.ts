import { Counter, Histogram, collectDefaultMetrics, register } from 'prom-client';

export const METRICS_SERVICE = 'inventory';

const GRPC_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const GRPC_LABEL_NAMES = ['service', 'method', 'status'] as const;
type GrpcLabelName = (typeof GRPC_LABEL_NAMES)[number];
type GrpcStatusLabel = 'ok' | 'error';

export const grpcRequestsTotal = new Counter<GrpcLabelName>({
  name: 'ecommerce_grpc_requests_total',
  help: 'Total gRPC requests handled by the inventory service',
  labelNames: GRPC_LABEL_NAMES,
});

export const grpcRequestDuration = new Histogram<GrpcLabelName>({
  name: 'ecommerce_grpc_request_duration_seconds',
  help: 'Duration of gRPC requests handled by the inventory service, in seconds',
  labelNames: GRPC_LABEL_NAMES,
  buckets: GRPC_DURATION_BUCKETS,
});

// This module is evaluated once per process, so default metrics are collected exactly once.
collectDefaultMetrics({ register });

function recordGrpcRequest(
  method: string,
  status: GrpcStatusLabel,
  startedAt: bigint,
): void {
  const labels = { service: METRICS_SERVICE, method, status };
  grpcRequestsTotal.inc(labels);
  grpcRequestDuration.observe(labels, Number(process.hrtime.bigint() - startedAt) / 1e9);
}

/** Counts and times one gRPC handler call; failures are recorded with status="error" and rethrown. */
export async function trackGrpcRequest<T>(method: string, handler: () => Promise<T>): Promise<T> {
  const startedAt = process.hrtime.bigint();
  try {
    const result = await handler();
    recordGrpcRequest(method, 'ok', startedAt);
    return result;
  } catch (error) {
    recordGrpcRequest(method, 'error', startedAt);
    throw error;
  }
}

export async function renderMetrics(): Promise<{ contentType: string; body: string }> {
  return { contentType: register.contentType, body: await register.metrics() };
}
