// Tiny fetch client for the read-only ops endpoints. Same-origin relative URLs only: the /ops
// dashboard runs on the gateway origin behind HAProxy basic auth. Every request gets its own
// AbortController and timeout, and external aborts (unmount, tab hidden, service switch) are
// forwarded to the in-flight fetch.

import type { OpsLogsResponse, OpsMetricsResponse, OpsOverview, ServiceName } from './types';

export const OPS_PATHS = {
  overview: '/api/ops/overview',
  metrics: (windowMinutes: number) => `/api/ops/metrics?window=${windowMinutes}`,
  logs: (service: ServiceName, lines: number) =>
    `/api/ops/logs?service=${encodeURIComponent(service)}&lines=${lines}`,
} as const;

export const OPS_TIMEOUTS = {
  overviewMs: 9_000,
  metricsMs: 12_000,
  logsMs: 9_000,
} as const;

export const OPS_INTERVALS = {
  overviewMs: 2_000,
  metricsMs: 9_000,
  logsMs: 2_000,
} as const;

export const METRICS_WINDOW_MINUTES = 15;
export const LOG_LINES = 120;

export class OpsApiError extends Error {
  readonly status: number | null;
  readonly authRequired: boolean;
  readonly aborted: boolean;
  readonly timedOut: boolean;

  constructor(
    message: string,
    options: { status?: number | null; authRequired?: boolean; aborted?: boolean; timedOut?: boolean } = {},
  ) {
    super(message);
    this.name = 'OpsApiError';
    this.status = options.status ?? null;
    this.authRequired = options.authRequired ?? options.status === 401;
    this.aborted = options.aborted ?? false;
    this.timedOut = options.timedOut ?? false;
  }
}

export interface OpsErrorInfo {
  message: string;
  status: number | null;
  authRequired: boolean;
  aborted: boolean;
  timedOut: boolean;
}

/** Normalizes anything thrown by the client into a small, displayable shape. */
export function toOpsErrorInfo(error: unknown): OpsErrorInfo {
  if (error instanceof OpsApiError) {
    return {
      message: error.message,
      status: error.status,
      authRequired: error.authRequired,
      aborted: error.aborted,
      timedOut: error.timedOut,
    };
  }
  if (error instanceof Error) {
    return { message: error.message || 'Unexpected error', status: null, authRequired: false, aborted: false, timedOut: false };
  }
  return { message: 'Unexpected error', status: null, authRequired: false, aborted: false, timedOut: false };
}

interface RequestOptions {
  signal: AbortSignal;
  timeoutMs: number;
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return '';
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        const body = parsed as { message?: unknown; error?: unknown };
        if (typeof body.message === 'string' && body.message.trim() !== '') return body.message.trim();
        if (typeof body.error === 'string' && body.error.trim() !== '') return body.error.trim();
      }
    } catch {
      // Non-JSON error page (for example an HAProxy error): fall through to the status line.
    }
  } catch {
    // Ignore body read failures; the HTTP status still tells the story.
  }
  return '';
}

async function getJson<T>(path: string, options: RequestOptions): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const forwardAbort = () => controller.abort();
  if (options.signal.aborted) controller.abort();
  else options.signal.addEventListener('abort', forwardAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);

  try {
    let response: Response;
    try {
      response = await fetch(path, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
    } catch {
      if (options.signal.aborted) throw new OpsApiError('Request cancelled', { aborted: true });
      if (timedOut) throw new OpsApiError(`Request timed out after ${Math.round(options.timeoutMs / 1000)}s`, { timedOut: true });
      throw new OpsApiError('Network error: could not reach the gateway.');
    }

    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      throw new OpsApiError('Sign in required', { status: 401, authRequired: true });
    }
    if (!response.ok) {
      const detail = await readErrorDetail(response);
      throw new OpsApiError(detail || `Gateway returned HTTP ${response.status}`, { status: response.status });
    }
    try {
      return (await response.json()) as T;
    } catch {
      throw new OpsApiError('The gateway returned an unreadable response.', { status: response.status });
    }
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', forwardAbort);
  }
}

export function fetchOverview(signal: AbortSignal): Promise<OpsOverview> {
  return getJson<OpsOverview>(OPS_PATHS.overview, { signal, timeoutMs: OPS_TIMEOUTS.overviewMs });
}

export function fetchMetrics(signal: AbortSignal): Promise<OpsMetricsResponse> {
  return getJson<OpsMetricsResponse>(OPS_PATHS.metrics(METRICS_WINDOW_MINUTES), { signal, timeoutMs: OPS_TIMEOUTS.metricsMs });
}

export function fetchLogs(service: ServiceName, signal: AbortSignal): Promise<OpsLogsResponse> {
  return getJson<OpsLogsResponse>(OPS_PATHS.logs(service, LOG_LINES), { signal, timeoutMs: OPS_TIMEOUTS.logsMs });
}
