import { status as GrpcStatus } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

const SERVICE_NAME = 'payments';

export const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry });

export const grpcRequestsTotal = new Counter({
  name: 'ecommerce_grpc_requests_total',
  help: 'Total number of gRPC requests handled',
  labelNames: ['service', 'method', 'status'],
  registers: [metricsRegistry],
});

export const grpcRequestDurationSeconds = new Histogram({
  name: 'ecommerce_grpc_request_duration_seconds',
  help: 'Duration of gRPC requests in seconds',
  labelNames: ['service', 'method', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

export function grpcStatusName(error: unknown): string {
  if (error instanceof RpcException) {
    const rpcError = error.getError();
    if (rpcError && typeof rpcError === 'object' && 'code' in rpcError) {
      const code = (rpcError as { code?: unknown }).code;
      if (typeof code === 'number') {
        const name = GrpcStatus[code];
        if (typeof name === 'string') {
          return name;
        }
      }
    }
  }
  return 'INTERNAL';
}

export async function observeGrpcCall<T>(method: string, handler: () => Promise<T>): Promise<T> {
  const startedAt = process.hrtime.bigint();
  let status = 'OK';
  try {
    return await handler();
  } catch (error) {
    status = grpcStatusName(error);
    throw error;
  } finally {
    const labels = { service: SERVICE_NAME, method, status };
    grpcRequestsTotal.inc(labels);
    grpcRequestDurationSeconds.observe(labels, Number(process.hrtime.bigint() - startedAt) / 1e9);
  }
}
