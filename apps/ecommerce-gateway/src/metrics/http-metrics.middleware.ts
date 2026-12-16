import { HttpMetricsRecorder } from './metrics.types';

export interface MetricsRequestLike {
  method?: string;
  route?: { path?: unknown };
}

export interface MetricsResponseLike {
  statusCode: number;
  on(event: 'finish', listener: () => void): unknown;
}

/**
 * Low-cardinality route label for metrics. Matched routes use their Express
 * pattern (e.g. /api/orders/:id); successful static GETs collapse to 'static';
 * everything else (unmatched 404s, body-parse failures) is 'unmatched'.
 */
export function resolveRouteLabel(request: MetricsRequestLike, statusCode: number): string {
  const routePath = request.route?.path;
  if (typeof routePath === 'string' && routePath.length > 0) return routePath;
  const method = (request.method ?? '').toUpperCase();
  if ((method === 'GET' || method === 'HEAD') && statusCode < 400) return 'static';
  return 'unmatched';
}

export function createHttpMetricsMiddleware(metrics: HttpMetricsRecorder) {
  return (request: MetricsRequestLike, response: MetricsResponseLike, next: () => void): void => {
    const startedAt = process.hrtime.bigint();
    response.on('finish', () => {
      const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      const method = (request.method ?? 'UNKNOWN').toUpperCase();
      const status = response.statusCode;
      metrics.observeHttp(method, resolveRouteLabel(request, status), status, durationSeconds);
    });
    next();
  };
}
