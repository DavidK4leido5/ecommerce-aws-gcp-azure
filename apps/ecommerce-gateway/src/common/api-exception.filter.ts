import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Inject, Logger } from '@nestjs/common';
import { CHECKOUT_METRICS, CheckoutMetrics } from '../metrics/metrics.types';

const DEFAULT_ERROR_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  408: 'REQUEST_TIMEOUT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'TOO_MANY_REQUESTS',
  500: 'INTERNAL_ERROR',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
};

interface HttpRequestLike {
  method?: string;
  path?: string;
  originalUrl?: string;
  route?: { path?: unknown };
}

interface HttpResponseLike {
  headersSent?: boolean;
  status(code: number): HttpResponseLike;
  json(body: unknown): unknown;
}

function defaultCodeFor(status: number): string {
  return DEFAULT_ERROR_CODES[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'HTTP_ERROR');
}

function isCheckoutPost(request: HttpRequestLike): boolean {
  const path = (request.path ?? request.originalUrl ?? '').split('?')[0];
  return (request.method ?? '').toUpperCase() === 'POST' && path === '/api/checkout';
}

function parseHttpExceptionPayload(payload: unknown, status: number): { error: string; message: string } {
  const fallback = {
    error: defaultCodeFor(status),
    message: status === 404 ? 'Resource not found.' : 'Request failed.',
  };
  if (typeof payload === 'string') {
    return { error: fallback.error, message: payload };
  }
  if (payload === null || typeof payload !== 'object') {
    return fallback;
  }
  const record = payload as { error?: unknown; message?: unknown; statusCode?: unknown };
  let message = fallback.message;
  if (Array.isArray(record.message)) {
    message = record.message.map(String).join('; ');
  } else if (typeof record.message === 'string') {
    message = record.message;
  }
  // Nest's built-in exceptions carry statusCode; ApiError bodies are exactly { error, message }.
  const isNestDefault = typeof record.statusCode === 'number';
  if (!isNestDefault && typeof record.error === 'string' && typeof record.message === 'string') {
    return { error: record.error, message: record.message };
  }
  return { error: fallback.error, message };
}

/**
 * Normalizes every unhandled error to JSON `{ error, message }`. Also maps
 * malformed checkout JSON bodies to VALIDATION_ERROR and counts the checkout
 * outcome, since those requests never reach CheckoutService.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  constructor(@Inject(CHECKOUT_METRICS) private readonly checkoutMetrics: CheckoutMetrics) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<HttpRequestLike>();
    const response = ctx.getResponse<HttpResponseLike>();
    if (response.headersSent) return;

    let status = 500;
    let error = 'INTERNAL_ERROR';
    let message = 'Unexpected error.';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const parsed = parseHttpExceptionPayload(exception.getResponse(), status);
      error = parsed.error;
      message = parsed.message;
      if (status === 400 && error === 'BAD_REQUEST' && isCheckoutPost(request)) {
        // Body parser rejected the JSON before the controller ran.
        error = 'VALIDATION_ERROR';
        message = 'Request body must be valid JSON.';
        request.route = { path: '/api/checkout' };
        this.checkoutMetrics.recordCheckout('validation_error');
      }
      if (status >= 500) {
        this.logger.error(
          `HTTP ${status} ${error} on ${request.method ?? '?'} ${request.originalUrl ?? request.path ?? '?'}: ${message}`,
        );
      }
    } else {
      const err = exception instanceof Error ? exception : new Error(String(exception));
      this.logger.error(
        `Unhandled error on ${request.method ?? '?'} ${request.originalUrl ?? request.path ?? '?'}: ${err.message}`,
        err.stack,
      );
    }

    response.status(status).json({ error, message });
  }
}
