import { firstValueFrom, Observable, timeout } from 'rxjs';

export const RPC_TIMEOUT_MS = 5000;

/** Runs a unary gRPC call as a Promise; the timeout cancels the call on expiry. */
export function unaryCall<T>(source: Observable<T>, timeoutMs: number = RPC_TIMEOUT_MS): Promise<T> {
  return firstValueFrom(source.pipe(timeout(timeoutMs)));
}
