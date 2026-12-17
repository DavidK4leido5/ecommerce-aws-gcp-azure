import { MetricsRequestLike, MetricsResponseLike, resolveRouteLabel } from '../metrics/http-metrics.middleware';

export const ACCESS_LOG_MAX_SAMPLED_PER_SECOND = 5;
const SAMPLE_WINDOW_MS = 1_000;

export interface AccessLogOptions {
  /** Sampled non-5xx lines allowed per rolling second (5xx lines are never dropped). */
  maxPerSecond?: number;
  /** Clock used for durations and sampling. Defaults to Date.now. */
  now?: () => number;
  /** Output sink. Defaults to console.log (stdout). */
  write?: (line: string) => void;
}

export function formatAccessLog(method: string, route: string, status: number, durationMs: number): string {
  return `[access] ${method} ${route} ${status} ${durationMs}ms`;
}

function isSkippedRoute(route: string): boolean {
  return route === '/metrics' || route === '/api/ops' || route.startsWith('/api/ops/');
}

/**
 * Concise, sampled stdout access log for live ops logs.
 *
 * - Uses the matched Express route pattern, never the raw URL, query string or body.
 * - Skips /metrics, static assets and /api/ops itself.
 * - Logs at most `maxPerSecond` non-5xx lines per rolling second; every 5xx is logged.
 * - Unmatched non-5xx requests (for example static 404s) are skipped.
 */
export function createAccessLogMiddleware(options: AccessLogOptions = {}) {
  const maxPerSecond = Math.max(1, Math.floor(options.maxPerSecond ?? ACCESS_LOG_MAX_SAMPLED_PER_SECOND));
  const now = options.now ?? Date.now;
  const write = options.write ?? ((line: string): void => { console.log(line); });
  const sampledAt: number[] = [];

  function allowSample(at: number): boolean {
    while (sampledAt.length > 0 && at - sampledAt[0] >= SAMPLE_WINDOW_MS) sampledAt.shift();
    if (sampledAt.length >= maxPerSecond) return false;
    sampledAt.push(at);
    return true;
  }

  return (request: MetricsRequestLike, response: MetricsResponseLike, next: () => void): void => {
    const startedAt = now();
    response.on('finish', () => {
      const status = response.statusCode;
      const method = (request.method ?? 'UNKNOWN').toUpperCase();
      const route = resolveRouteLabel(request, status);
      if (route === 'static' || isSkippedRoute(route)) return;
      const isServerError = status >= 500;
      if (!isServerError && route === 'unmatched') return;
      const finishedAt = now();
      if (!isServerError && !allowSample(finishedAt)) return;
      const durationMs = Math.max(0, Math.round(finishedAt - startedAt));
      write(formatAccessLog(method, route, status, durationMs));
    });
    next();
  };
}
