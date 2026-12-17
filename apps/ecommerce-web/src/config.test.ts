import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  apiUrl,
  buildApiUrl,
  readApiBaseUrl,
  readConfig,
  readOpsLink,
  resolveApiBaseUrl,
  resolveBasename,
  resolveOpsLink,
} from './config';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('resolveApiBaseUrl', () => {
  it.each([
    ['missing config object', undefined, ''],
    ['empty object', {}, ''],
    ['empty string', { apiBaseUrl: '' }, ''],
    ['blank string', { apiBaseUrl: '   ' }, ''],
    ['root slash', { apiBaseUrl: '/' }, ''],
    ['only slashes', { apiBaseUrl: '///' }, ''],
    ['non-string value', { apiBaseUrl: 42 }, ''],
    ['null value', { apiBaseUrl: null }, ''],
    ['https origin', { apiBaseUrl: 'https://api.example.com/' }, 'https://api.example.com'],
    ['http origin with port', { apiBaseUrl: ' http://localhost:3000/ ' }, 'http://localhost:3000'],
    ['path prefix', { apiBaseUrl: 'https://api.example.com/base//' }, 'https://api.example.com/base'],
  ])('handles %s', (_label, config, expected) => {
    expect(resolveApiBaseUrl(config)).toBe(expected);
  });
});

describe('buildApiUrl and same-origin defaults', () => {
  it('keeps relative /api paths when no apiBaseUrl is configured', () => {
    expect(readConfig()).toBeUndefined();
    expect(readApiBaseUrl()).toBe('');
    expect(buildApiUrl('/api/products', readApiBaseUrl())).toBe('/api/products');
    expect(apiUrl('/api/checkout')).toBe('/api/checkout');
  });

  it('joins paths with or without a leading slash and optional base', () => {
    expect(buildApiUrl('/api/products', '')).toBe('/api/products');
    expect(buildApiUrl('/api/products', undefined)).toBe('/api/products');
    expect(buildApiUrl('api/products', 'https://api.example.com')).toBe('https://api.example.com/api/products');
    expect(buildApiUrl('/api/checkout', 'https://api.example.com/')).toBe('https://api.example.com/api/checkout');
    expect(buildApiUrl('/api/checkout', 'https://api.example.com/base')).toBe(
      'https://api.example.com/base/api/checkout',
    );
  });

  it('reads the Pages config from window.__NORTHSTAR_CONFIG__', async () => {
    vi.stubGlobal('window', {
      __NORTHSTAR_CONFIG__: { apiBaseUrl: 'https://api.example.test/', basename: '/ecommerce-aws-gcp-azure/' },
    });
    vi.resetModules();
    const fresh = await import('./config');
    expect(fresh.readApiBaseUrl()).toBe('https://api.example.test');
    expect(fresh.apiUrl('/api/products')).toBe('https://api.example.test/api/products');
    expect(fresh.apiUrl('/api/checkout')).toBe('https://api.example.test/api/checkout');
    expect(fresh.readOpsLink()).toEqual({ external: true, href: 'https://api.example.test/ops/' });
  });
});

describe('resolveBasename', () => {
  it.each([
    [undefined, ''],
    [{}, ''],
    [{ basename: '' }, ''],
    [{ basename: '   ' }, ''],
    [{ basename: '/' }, ''],
    [{ basename: '/ecommerce-aws-gcp-azure' }, '/ecommerce-aws-gcp-azure'],
    [{ basename: 'ecommerce-aws-gcp-azure' }, '/ecommerce-aws-gcp-azure'],
    [{ basename: '/ecommerce-aws-gcp-azure/' }, '/ecommerce-aws-gcp-azure'],
    [{ basename: 42 }, ''],
  ])('normalizes %j', (config, expected) => {
    expect(resolveBasename(config)).toBe(expected);
  });
});

describe('ops link target', () => {
  it('uses the gateway origin when apiBaseUrl is set (GitHub Pages)', () => {
    expect(resolveOpsLink({ apiBaseUrl: 'https://api.example.test/', basename: '/ecommerce-aws-gcp-azure' })).toEqual({
      external: true,
      href: 'https://api.example.test/ops/',
    });
  });

  it('uses the internal /ops/ route for same-origin gateway hosting', () => {
    expect(resolveOpsLink({ apiBaseUrl: '', basename: '' })).toEqual({ external: false, href: '/ops/' });
    expect(resolveOpsLink(undefined)).toEqual({ external: false, href: '/ops/' });
    expect(readOpsLink()).toEqual({ external: false, href: '/ops/' });
  });
});
