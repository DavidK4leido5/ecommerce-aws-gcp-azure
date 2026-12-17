import { firstValueFrom, Observable, timeout } from 'rxjs';

export const RPC_TIMEOUT_MS = 5000;

/**
 * Channel options for gateway gRPC clients. round_robin is required: gRPC's default pick_first
 * pins one HTTP/2 connection to a single backend even when the Service has several ready pods.
 * With the headless inventory/payments Services the DNS resolver returns each pod IP, and
 * re-resolves every 2s so new replicas receive RPCs shortly after they become Ready.
 */
export const GRPC_CHANNEL_OPTIONS = {
  'grpc.service_config': JSON.stringify({ loadBalancingConfig: [{ round_robin: {} }] }),
  'grpc.dns_min_time_between_resolutions_ms': 2000,
} as const;

/** Runs a unary gRPC call as a Promise; the timeout cancels the call on expiry. */
export function unaryCall<T>(source: Observable<T>, timeoutMs: number = RPC_TIMEOUT_MS): Promise<T> {
  return firstValueFrom(source.pipe(timeout(timeoutMs)));
}
