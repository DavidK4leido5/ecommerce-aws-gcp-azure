import path from 'node:path';

export const INVENTORY_PACKAGE = 'ecommerce.inventory.v1';
export const PAYMENTS_PACKAGE = 'ecommerce.payments.v1';

export const INVENTORY_PROTO = 'inventory.proto';
export const PAYMENTS_PROTO = 'payments.proto';

export function getProtoDir(): string {
  return process.env.PROTO_DIR
    ? path.resolve(process.env.PROTO_DIR)
    : path.resolve(__dirname, '..', 'proto');
}

export function protoPath(file: string): string {
  return path.join(getProtoDir(), file);
}

export const GRPC_LOADER_OPTIONS = {
  keepCase: true,
  enums: String,
  defaults: true,
  oneofs: true,
};

/**
 * Server channel options that recycle long-lived HTTP/2 connections. @grpc/grpc-js only asks
 * its DNS resolver to re-resolve when a load balancer child leaves READY, and it does not
 * re-resolve an active channel on its own. Closing each connection after roughly 10s (with
 * +/-10% jitter, plus a 5s grace period matching the gateway RPC timeout so in-flight calls
 * can drain) makes gateways re-resolve and pick up newly scaled pods within about 16s.
 */
export const GRPC_SERVER_CHANNEL_OPTIONS = {
  'grpc.max_connection_age_ms': 10_000,
  'grpc.max_connection_age_grace_ms': 5_000,
} as const;
