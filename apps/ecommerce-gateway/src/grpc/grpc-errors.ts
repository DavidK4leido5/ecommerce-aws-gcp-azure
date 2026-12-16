import { status as GrpcStatus } from '@grpc/grpc-js';

export interface GrpcErrorInfo {
  code: number | null;
  message: string;
}

const CODE_BY_NAME: Record<string, number> = {
  CANCELLED: GrpcStatus.CANCELLED,
  UNKNOWN: GrpcStatus.UNKNOWN,
  INVALID_ARGUMENT: GrpcStatus.INVALID_ARGUMENT,
  DEADLINE_EXCEEDED: GrpcStatus.DEADLINE_EXCEEDED,
  NOT_FOUND: GrpcStatus.NOT_FOUND,
  ALREADY_EXISTS: GrpcStatus.ALREADY_EXISTS,
  PERMISSION_DENIED: GrpcStatus.PERMISSION_DENIED,
  RESOURCE_EXHAUSTED: GrpcStatus.RESOURCE_EXHAUSTED,
  FAILED_PRECONDITION: GrpcStatus.FAILED_PRECONDITION,
  ABORTED: GrpcStatus.ABORTED,
  OUT_OF_RANGE: GrpcStatus.OUT_OF_RANGE,
  UNIMPLEMENTED: GrpcStatus.UNIMPLEMENTED,
  INTERNAL: GrpcStatus.INTERNAL,
  UNAVAILABLE: GrpcStatus.UNAVAILABLE,
  DATA_LOSS: GrpcStatus.DATA_LOSS,
  UNAUTHENTICATED: GrpcStatus.UNAUTHENTICATED,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function unwrapError(error: unknown): unknown {
  // Nest RpcException exposes the original error through getError(); raw @grpc/grpc-js
  // ServiceError is passed through unchanged by the Nest gRPC client.
  if (isRecord(error) && typeof error.getError === 'function') {
    try {
      return (error as { getError(): unknown }).getError();
    } catch {
      return error;
    }
  }
  return error;
}

function extractCode(value: unknown, depth = 0, seen = new Set<unknown>()): number | null {
  if (depth > 4 || !isRecord(value) || seen.has(value)) return null;
  seen.add(value);
  if (typeof value.code === 'number' && Number.isInteger(value.code)) return value.code;
  if (typeof value.code === 'string') {
    const named = CODE_BY_NAME[value.code.toUpperCase()];
    if (named !== undefined) return named;
  }
  const unwrapped = unwrapError(value);
  if (unwrapped !== value) {
    const inner = extractCode(unwrapped, depth + 1, seen);
    if (inner !== null) return inner;
  }
  for (const key of ['error', 'cause'] as const) {
    const inner = extractCode(value[key], depth + 1, seen);
    if (inner !== null) return inner;
  }
  return null;
}

function collectMessages(value: unknown, depth: number, seen: Set<unknown>, parts: string[]): void {
  if (depth > 4 || value === null || value === undefined || seen.has(value)) return;
  if (typeof value === 'string') {
    if (value.trim() !== '') parts.push(value);
    return;
  }
  if (!isRecord(value)) return;
  seen.add(value);
  if (typeof value.message === 'string' && value.message.trim() !== '') parts.push(value.message);
  if (typeof value.details === 'string' && value.details.trim() !== '') parts.push(value.details);
  const unwrapped = unwrapError(value);
  if (unwrapped !== value) collectMessages(unwrapped, depth + 1, seen, parts);
  collectMessages(value.error, depth + 1, seen, parts);
  collectMessages(value.cause, depth + 1, seen, parts);
}

/** Normalizes raw gRPC ServiceErrors, Nest RpcExceptions, and transport errors. */
export function extractGrpcError(error: unknown): GrpcErrorInfo {
  const parts: string[] = [];
  collectMessages(error, 0, new Set(), parts);
  const unique = parts.filter((part, index) => parts.indexOf(part) === index);
  return { code: extractCode(error), message: unique.join(' | ') };
}

export function statusName(code: number | null): string {
  if (code === null) return 'TRANSPORT_ERROR';
  return Object.keys(CODE_BY_NAME).find((name) => CODE_BY_NAME[name] === code) ?? `STATUS_${code}`;
}

function preferredDetail(error: unknown): string {
  const raw = unwrapError(error);
  if (isRecord(raw)) {
    if (typeof raw.details === 'string' && raw.details.trim() !== '') return raw.details;
    if (isRecord(raw.error) && typeof raw.error.details === 'string' && raw.error.details.trim() !== '') {
      return raw.error.details;
    }
  }
  const info = extractGrpcError(error);
  if (info.message !== '') return info.message;
  return error instanceof Error ? error.message : String(error);
}

/** Human-readable one-line error for logs and order failure reasons. */
export function formatGrpcError(error: unknown): string {
  const info = extractGrpcError(error);
  const text = preferredDetail(error);
  return info.code === null ? text : `${statusName(info.code)}: ${text}`;
}

/**
 * Inventory signals insufficient stock as FAILED_PRECONDITION with an
 * INSUFFICIENT_STOCK message; INVALID_ARGUMENT is reserved for malformed
 * requests. The message check keeps the mapping working if an intermediary
 * strips the status code.
 */
export function classifyInventoryReserveError(error: unknown): 'insufficient_stock' | 'product_not_found' | 'service_error' {
  const info = extractGrpcError(error);
  if (info.code === GrpcStatus.FAILED_PRECONDITION || /INSUFFICIENT_STOCK/i.test(info.message)) {
    return 'insufficient_stock';
  }
  if (info.code === GrpcStatus.NOT_FOUND || /PRODUCT_NOT_FOUND|product not found/i.test(info.message)) {
    return 'product_not_found';
  }
  return 'service_error';
}

/**
 * Payments reports a declined card as a normal Payment with status 'failed'.
 * Any gRPC rejection is a service error, unless its message explicitly says
 * the payment was declined (defensive fallback).
 */
export function classifyPaymentError(error: unknown): 'declined' | 'service_error' {
  const info = extractGrpcError(error);
  if (/DECLINED/i.test(info.message)) return 'declined';
  return 'service_error';
}