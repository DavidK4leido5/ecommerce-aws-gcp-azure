import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { Controller, Get, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildCorsOptions, CORS_ALLOWED_HEADERS, CORS_METHODS, parseCorsOrigins } from '../src/cors';

describe('parseCorsOrigins', () => {
  it('returns an empty list for unset, blank, or comma-only values', () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins(null)).toEqual([]);
    expect(parseCorsOrigins('')).toEqual([]);
    expect(parseCorsOrigins('   ')).toEqual([]);
    expect(parseCorsOrigins(' , , ')).toEqual([]);
  });

  it('parses a single origin and comma-separated lists, trimming, normalizing, and deduplicating', () => {
    expect(parseCorsOrigins('https://davidk4leido5.github.io')).toEqual(['https://davidk4leido5.github.io']);
    expect(
      parseCorsOrigins(' https://davidk4leido5.github.io/ , http://localhost:3000 , https://davidk4leido5.github.io '),
    ).toEqual(['https://davidk4leido5.github.io', 'http://localhost:3000']);
    expect(parseCorsOrigins('HTTPS://Example.COM:443/')).toEqual(['https://example.com']);
    expect(parseCorsOrigins('http://127.0.0.1:8080/')).toEqual(['http://127.0.0.1:8080']);
  });

  it('rejects entries that are not exact http(s) origins', () => {
    for (const invalid of [
      'not-an-origin',
      'ftp://example.com',
      'https://user:pass@example.com',
      '*',
      'https://*.example.com',
      'https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/',
      'https://example.com?x=1',
      'https://example.com#hash',
      'javascript:alert(1)',
    ]) {
      expect(() => parseCorsOrigins(invalid), invalid).toThrow('CORS_ORIGINS');
    }
  });
});

describe('buildCorsOptions', () => {
  it('returns null when no origins are configured so CORS stays disabled', () => {
    expect(buildCorsOptions([])).toBeNull();
    expect(buildCorsOptions(['', '   '])).toBeNull();
  });

  it('allows GET/POST/OPTIONS with Content-Type/Accept and no credentials', () => {
    const options = buildCorsOptions(['https://davidk4leido5.github.io', ' https://davidk4leido5.github.io ', 'http://localhost:3000']);
    expect(options).toEqual({
      origin: ['https://davidk4leido5.github.io', 'http://localhost:3000'],
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Accept'],
      credentials: false,
    });
    expect(CORS_METHODS).toEqual(['GET', 'POST', 'OPTIONS']);
    expect(CORS_ALLOWED_HEADERS).toEqual(['Content-Type', 'Accept']);
  });
});

/* ------------------------------------------------------------------ */
/* Behavioral checks: apply our options through Nest's enableCors and  */
/* inspect real HTTP responses. No DB or external network involved.     */
/* ------------------------------------------------------------------ */

@Controller()
class CorsProbeController {
  @Get('/healthz')
  health(): { status: string } {
    return { status: 'ok' };
  }

  @Get('/api/products')
  products(): { products: unknown[] } {
    return { products: [] };
  }

  @Post('/api/checkout')
  checkout(): { order: { id: string } } {
    return { order: { id: 'probe-order' } };
  }
}

@Module({ controllers: [CorsProbeController] })
class CorsProbeModule {}

interface RunningApp {
  baseUrl: string;
  close(): Promise<void>;
}

async function startProbeApp(origins: readonly string[]): Promise<RunningApp> {
  const app = await NestFactory.create<NestExpressApplication>(CorsProbeModule, { logger: false });
  const options = buildCorsOptions(origins);
  if (options) {
    app.enableCors(options);
  }
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await app.close();
    },
  };
}

const PAGES_ORIGIN = 'https://davidk4leido5.github.io';

describe('Nest enableCors behavior with buildCorsOptions', () => {
  let corsApp: RunningApp;
  let sameOriginApp: RunningApp;

  beforeAll(async () => {
    corsApp = await startProbeApp([PAGES_ORIGIN]);
    sameOriginApp = await startProbeApp([]);
  });

  afterAll(async () => {
    await corsApp.close();
    await sameOriginApp.close();
  });

  it('allows the configured Pages origin on GET with Vary: Origin and no credentials', async () => {
    const response = await fetch(`${corsApp.baseUrl}/api/products`, { headers: { Origin: PAGES_ORIGIN } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ products: [] });
    expect(response.headers.get('access-control-allow-origin')).toBe(PAGES_ORIGIN);
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
    expect(response.headers.get('vary')).toContain('Origin');
  });

  it('answers the checkout preflight with GET/POST/OPTIONS, Content-Type/Accept, and no credentials', async () => {
    const response = await fetch(`${corsApp.baseUrl}/api/checkout`, {
      method: 'OPTIONS',
      headers: {
        Origin: PAGES_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, accept',
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(PAGES_ORIGIN);
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
    const methods = (response.headers.get('access-control-allow-methods') ?? '').toUpperCase().split(',');
    expect(methods).toEqual(expect.arrayContaining(['GET', 'POST', 'OPTIONS']));
    const allowedHeaders = (response.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(',');
    expect(allowedHeaders).toEqual(expect.arrayContaining(['content-type', 'accept']));
    expect(response.headers.get('vary')).toContain('Origin');
  });

  it('does not grant CORS headers to unlisted origins', async () => {
    const getResponse = await fetch(`${corsApp.baseUrl}/api/products`, { headers: { Origin: 'https://evil.example' } });
    expect(getResponse.status).toBe(200);
    expect(getResponse.headers.get('access-control-allow-origin')).toBeNull();

    const preflight = await fetch(`${corsApp.baseUrl}/api/checkout`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('keeps same-origin requests working (with and without CORS enabled)', async () => {
    for (const app of [corsApp, sameOriginApp]) {
      const getResponse = await fetch(`${app.baseUrl}/api/products`);
      expect(getResponse.status).toBe(200);
      expect(await getResponse.json()).toEqual({ products: [] });
      expect(getResponse.headers.get('access-control-allow-origin')).toBeNull();

      const postResponse = await fetch(`${app.baseUrl}/api/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ productId: 'p', quantity: 1 }] }),
      });
      expect(postResponse.status).toBe(201);
      expect(await postResponse.json()).toEqual({ order: { id: 'probe-order' } });
    }
  });

  it('does not enable cross-origin access at all when CORS_ORIGINS is empty', async () => {
    const getResponse = await fetch(`${sameOriginApp.baseUrl}/api/products`, { headers: { Origin: PAGES_ORIGIN } });
    expect(getResponse.status).toBe(200);
    expect(getResponse.headers.get('access-control-allow-origin')).toBeNull();
    expect(getResponse.headers.get('access-control-allow-credentials')).toBeNull();

    const preflight = await fetch(`${sameOriginApp.baseUrl}/api/checkout`, {
      method: 'OPTIONS',
      headers: { Origin: PAGES_ORIGIN, 'Access-Control-Request-Method': 'POST' },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
  });
});
