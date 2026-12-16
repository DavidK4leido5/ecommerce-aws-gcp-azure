import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { RpcException } from '@nestjs/microservices';
import {
  classifyInventoryReserveError,
  classifyPaymentError,
  extractGrpcError,
  formatGrpcError,
  statusName,
} from '../src/grpc/grpc-errors';

describe('extractGrpcError', () => {
  it('reads a raw @grpc/grpc-js ServiceError', () => {
    const error = {
      code: 9,
      details: 'INSUFFICIENT_STOCK: product p1 available 1, requested 2',
      message: '9 FAILED_PRECONDITION: INSUFFICIENT_STOCK: product p1 available 1, requested 2',
    };
    const info = extractGrpcError(error);
    expect(info.code).toBe(9);
    expect(info.message).toContain('INSUFFICIENT_STOCK');
    expect(info.message).toContain('9 FAILED_PRECONDITION');
  });

  it('unwraps a Nest RpcException to its original error', () => {
    const inner = { code: 9, details: 'INSUFFICIENT_STOCK: nope', message: '9 FAILED_PRECONDITION: INSUFFICIENT_STOCK: nope' };
    const info = extractGrpcError(new RpcException(inner));
    expect(info.code).toBe(9);
    expect(info.message).toContain('INSUFFICIENT_STOCK');
  });

  it('handles a hand-rolled RpcException-like object with getError()', () => {
    const info = extractGrpcError({ getError: () => ({ code: 5, details: 'PRODUCT_NOT_FOUND' }) });
    expect(info.code).toBe(5);
    expect(info.message).toContain('PRODUCT_NOT_FOUND');
  });

  it('reads a nested cause chain', () => {
    const info = extractGrpcError({ message: 'wrapper failed', cause: { code: 9, details: 'INSUFFICIENT_STOCK' } });
    expect(info.code).toBe(9);
    expect(info.message).toContain('wrapper failed');
    expect(info.message).toContain('INSUFFICIENT_STOCK');
  });

  it('accepts string status names', () => {
    expect(extractGrpcError({ code: 'FAILED_PRECONDITION', message: 'no' }).code).toBe(9);
    expect(extractGrpcError({ code: 'unavailable', message: 'down' }).code).toBe(14);
  });

  it('returns null code and a message for transport and timeout errors', () => {
    const timeout = Object.assign(new Error('Timeout has occurred'), { name: 'TimeoutError' });
    expect(extractGrpcError(timeout)).toEqual({ code: null, message: 'Timeout has occurred' });
    expect(extractGrpcError(new Error('socket hang up'))).toEqual({ code: null, message: 'socket hang up' });
    expect(extractGrpcError(null)).toEqual({ code: null, message: '' });
  });
});

describe('classifyInventoryReserveError', () => {
  it('maps FAILED_PRECONDITION to insufficient_stock regardless of message', () => {
    expect(classifyInventoryReserveError({ code: 9, details: 'not enough stock' })).toBe('insufficient_stock');
  });

  it('maps an INSUFFICIENT_STOCK message to insufficient_stock even without a code', () => {
    expect(classifyInventoryReserveError(new Error('INSUFFICIENT_STOCK: product x'))).toBe('insufficient_stock');
    expect(classifyInventoryReserveError({ message: '9 FAILED_PRECONDITION: INSUFFICIENT_STOCK: product x' })).toBe('insufficient_stock');
  });

  it('maps NOT_FOUND and PRODUCT_NOT_FOUND messages to product_not_found', () => {
    expect(classifyInventoryReserveError({ code: 5, details: 'unknown' })).toBe('product_not_found');
    expect(classifyInventoryReserveError(new Error('PRODUCT_NOT_FOUND: x'))).toBe('product_not_found');
  });

  it('maps INVALID_ARGUMENT, UNAVAILABLE, INTERNAL, and timeouts to service_error', () => {
    expect(classifyInventoryReserveError({ code: 3, details: 'order_id must be a UUID' })).toBe('service_error');
    expect(classifyInventoryReserveError({ code: 14, details: 'No connection established' })).toBe('service_error');
    expect(classifyInventoryReserveError({ code: 13, details: 'boom' })).toBe('service_error');
    expect(classifyInventoryReserveError(new Error('Timeout has occurred'))).toBe('service_error');
  });
});

describe('classifyPaymentError', () => {
  it('maps explicit DECLINED messages to declined', () => {
    expect(classifyPaymentError(new Error('PAYMENT_DECLINED: issuer declined'))).toBe('declined');
    expect(classifyPaymentError({ code: 3, details: 'card declined by issuer', message: '3 INVALID_ARGUMENT: card declined by issuer' })).toBe('declined');
  });

  it('maps gRPC rejections and transport failures to service_error', () => {
    expect(classifyPaymentError({ code: 3, details: 'amount_cents must be positive' })).toBe('service_error');
    expect(classifyPaymentError({ code: 6, details: 'idempotency key reused' })).toBe('service_error');
    expect(classifyPaymentError({ code: 14, details: 'No connection established' })).toBe('service_error');
    expect(classifyPaymentError(new Error('Timeout has occurred'))).toBe('service_error');
  });
});

describe('formatGrpcError / statusName', () => {
  it('prefers details over the raw grpc-js message to avoid duplication', () => {
    const error = {
      code: 9,
      details: 'INSUFFICIENT_STOCK: product p1 available 1, requested 2',
      message: '9 FAILED_PRECONDITION: INSUFFICIENT_STOCK: product p1 available 1, requested 2',
    };
    expect(formatGrpcError(error)).toBe(
      'FAILED_PRECONDITION: INSUFFICIENT_STOCK: product p1 available 1, requested 2',
    );
  });

  it('formats RpcException-wrapped errors from their inner details', () => {
    const inner = { code: 5, details: 'reservation not found', message: '5 NOT_FOUND: reservation not found' };
    expect(formatGrpcError(new RpcException(inner))).toBe('NOT_FOUND: reservation not found');
  });

  it('returns a plain message for transport errors without a code', () => {
    expect(formatGrpcError(new Error('Timeout has occurred'))).toBe('Timeout has occurred');
    expect(formatGrpcError({ message: 'socket hang up' })).toBe('socket hang up');
  });

  it('names known and unknown status codes', () => {
    expect(statusName(9)).toBe('FAILED_PRECONDITION');
    expect(statusName(14)).toBe('UNAVAILABLE');
    expect(statusName(99)).toBe('STATUS_99');
    expect(statusName(null)).toBe('TRANSPORT_ERROR');
  });
});
