import { describe, expect, it } from 'vitest';
import {
  configureHttpServerTimeouts,
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
} from '../src/http-server';

describe('configureHttpServerTimeouts', () => {
  it('keeps idle sockets open longer than NGF upstream keepalive', () => {
    expect(HTTP_KEEP_ALIVE_TIMEOUT_MS).toBe(65_000);
    expect(HTTP_HEADERS_TIMEOUT_MS).toBe(66_000);
    expect(HTTP_HEADERS_TIMEOUT_MS).toBeGreaterThan(HTTP_KEEP_ALIVE_TIMEOUT_MS);
  });

  it('sets keepAliveTimeout and headersTimeout while leaving requestTimeout at the Node default', () => {
    const server = {
      keepAliveTimeout: 5_000,
      headersTimeout: 60_000,
      requestTimeout: 300_000,
    };

    configureHttpServerTimeouts(server);

    expect(server.keepAliveTimeout).toBe(65_000);
    expect(server.headersTimeout).toBe(66_000);
    // Untouched: Node's default requestTimeout (5 minutes) stays in effect.
    expect(server.requestTimeout).toBe(300_000);
  });
});
