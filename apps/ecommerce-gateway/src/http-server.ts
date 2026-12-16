import type { Server } from 'node:http';

/**
 * Node's default keepAliveTimeout is 5s. When NGINX Gateway Fabric keeps an
 * upstream keepalive pool to the gateway, Node closing an idle socket before
 * NGF's keepalive timeout looks like an upstream reset; with NGINX defaults
 * (max_fails=1, fail_timeout=10s) a single reset marks the endpoint down and
 * causes 502 bursts under load. Keep Node idle sockets open longer than NGF.
 */
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const HTTP_HEADERS_TIMEOUT_MS = 66_000;

type HttpServerTimeouts = Pick<Server, 'keepAliveTimeout' | 'headersTimeout'>;

/**
 * Aligns the Node HTTP server timeouts with NGF upstream keepalive.
 * requestTimeout is intentionally left at the Node default (5 minutes).
 */
export function configureHttpServerTimeouts(server: HttpServerTimeouts): void {
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
}
