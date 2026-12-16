import 'reflect-metadata';
import {
  ArgumentsHost,
  BadRequestException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/common/api-error';
import { ApiExceptionFilter } from '../src/common/api-exception.filter';
import { CheckoutMetrics } from '../src/metrics/metrics.types';

interface FakeResponse {
  headersSent: boolean;
  statusCode: number;
  body: unknown;
  statusCalls: number;
  jsonCalls: number;
  status(code: number): FakeResponse;
  json(body: unknown): FakeResponse;
}

function makeResponse(headersSent = false): FakeResponse {
  const response: FakeResponse = {
    headersSent,
    statusCode: 0,
    body: undefined,
    statusCalls: 0,
    jsonCalls: 0,
    status(code: number) {
      this.statusCode = code;
      this.statusCalls += 1;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      this.jsonCalls += 1;
      return this;
    },
  };
  return response;
}

function run(exception: unknown, request: Record<string, unknown> = {}, headersSent = false) {
  const metrics: CheckoutMetrics = { recordCheckout: vi.fn() };
  const filter = new ApiExceptionFilter(metrics);
  const response = makeResponse(headersSent);
  const host = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ArgumentsHost;
  filter.catch(exception, host);
  return { response, request, metrics };
}

describe('ApiExceptionFilter', () => {
  it('normalizes Nest default 404s to { error, message }', () => {
    const { response } = run(new NotFoundException('Cannot GET /nope'), { method: 'GET', path: '/nope', originalUrl: '/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.body).toEqual({ error: 'NOT_FOUND', message: 'Cannot GET /nope' });
  });

  it('passes ApiError bodies through unchanged', () => {
    const notFound = run(new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.'), { method: 'GET', path: '/api/orders/x' });
    expect(notFound.response.statusCode).toBe(404);
    expect(notFound.response.body).toEqual({ error: 'ORDER_NOT_FOUND', message: 'Order not found.' });
    expect(notFound.metrics.recordCheckout).not.toHaveBeenCalled();

    const upstream = run(new ApiError(502, 'INVENTORY_SERVICE_ERROR', 'Inventory service is unavailable.'), {
      method: 'GET',
      path: '/api/products',
    });
    expect(upstream.response.statusCode).toBe(502);
    expect(upstream.response.body).toEqual({ error: 'INVENTORY_SERVICE_ERROR', message: 'Inventory service is unavailable.' });
  });

  it('maps malformed checkout JSON bodies to VALIDATION_ERROR and counts validation_error', () => {
    const request: Record<string, unknown> = { method: 'POST', path: '/api/checkout', originalUrl: '/api/checkout' };
    const exception = new BadRequestException({
      message: "Expected property name or '}' in JSON at position 1",
      error: 'Bad Request',
      statusCode: 400,
    });
    const { response, metrics } = run(exception, request);
    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({ error: 'VALIDATION_ERROR', message: 'Request body must be valid JSON.' });
    expect(metrics.recordCheckout).toHaveBeenCalledWith('validation_error');
    expect((request.route as { path?: string }).path).toBe('/api/checkout');
  });

  it('does not treat other 400s as checkout validation errors', () => {
    const otherPath = run(new BadRequestException('bad input'), { method: 'POST', path: '/api/other' });
    expect(otherPath.response.statusCode).toBe(400);
    expect(otherPath.response.body).toEqual({ error: 'BAD_REQUEST', message: 'bad input' });
    expect(otherPath.metrics.recordCheckout).not.toHaveBeenCalled();

    const getCheckout = run(new BadRequestException({ message: 'nope', error: 'Bad Request', statusCode: 400 }), {
      method: 'GET',
      path: '/api/checkout',
    });
    expect(getCheckout.response.body).toEqual({ error: 'BAD_REQUEST', message: 'nope' });
    expect(getCheckout.metrics.recordCheckout).not.toHaveBeenCalled();
  });

  it('maps 413 and array messages', () => {
    const tooLarge = run(new PayloadTooLargeException('too big'), { method: 'POST', path: '/api/checkout' });
    expect(tooLarge.response.statusCode).toBe(413);
    expect(tooLarge.response.body).toEqual({ error: 'PAYLOAD_TOO_LARGE', message: 'too big' });

    const arrayMessage = run(new BadRequestException(['first', 'second']), { method: 'POST', path: '/api/other' });
    expect(arrayMessage.response.statusCode).toBe(400);
    expect(arrayMessage.response.body).toEqual({ error: 'BAD_REQUEST', message: 'first; second' });
  });

  it('maps 5xx HttpExceptions with their status and a canonical error code', () => {
    const { response } = run(new ServiceUnavailableException('dependency down'), { method: 'GET', path: '/api/products' });
    expect(response.statusCode).toBe(503);
    expect(response.body).toEqual({ error: 'SERVICE_UNAVAILABLE', message: 'dependency down' });
  });

  it('hides unexpected errors behind 500 INTERNAL_ERROR', () => {
    const { response } = run(new Error('kaboom: secret db detail'), { method: 'GET', path: '/api/products' });
    expect(response.statusCode).toBe(500);
    expect(response.body).toEqual({ error: 'INTERNAL_ERROR', message: 'Unexpected error.' });
  });

  it('does nothing when headers were already sent', () => {
    const { response } = run(new Error('late'), { method: 'GET', path: '/api/products' }, true);
    expect(response.statusCalls).toBe(0);
    expect(response.jsonCalls).toBe(0);
  });
});
