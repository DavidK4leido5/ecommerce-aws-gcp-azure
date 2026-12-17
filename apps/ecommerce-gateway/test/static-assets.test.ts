import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOpsAssetRewrite,
  createSpaFallback,
  isBackendPath,
  resolveWebDistDir,
} from '../src/static-assets';
import type { NextFunctionLike, StaticRequestLike, StaticResponseLike } from '../src/static-assets';

// pnpm runs each package's tests from its own directory; also allow a repo-root invocation.
function locateRepoRoot(): string {
  for (const candidate of [process.cwd(), path.join(process.cwd(), '..', '..')]) {
    if (existsSync(path.join(candidate, 'apps', 'ecommerce-web', 'package.json'))) return path.resolve(candidate);
  }
  throw new Error('Could not locate the repository root from ' + process.cwd());
}

const REPO_ROOT = locateRepoRoot();
const noopResponse: StaticResponseLike = { sendFile: () => undefined };
const tempDirs: string[] = [];

function makeDist(): { dir: string; indexFile: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'northstar-static-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'assets'), { recursive: true });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Northstar Supply</title>');
  writeFileSync(path.join(dir, 'config.js'), "window.__NORTHSTAR_CONFIG__ = { apiBaseUrl: '', basename: '' };");
  writeFileSync(path.join(dir, 'assets', 'index-abc.js'), 'console.log("app");');
  return { dir, indexFile: path.join(dir, 'index.html') };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function nextSpy() {
  return vi.fn<NextFunctionLike>();
}

describe('resolveWebDistDir', () => {
  it('resolves apps/ecommerce-web/dist from both the gateway src and dist directories', () => {
    const expected = path.join(REPO_ROOT, 'apps', 'ecommerce-web', 'dist');
    expect(resolveWebDistDir(path.join(REPO_ROOT, 'apps', 'ecommerce-gateway', 'src'), {})).toBe(expected);
    expect(resolveWebDistDir(path.join(REPO_ROOT, 'apps', 'ecommerce-gateway', 'dist'), {})).toBe(expected);
  });

  it('honors WEB_DIST_DIR when set and ignores blank values', () => {
    const override = path.join(REPO_ROOT, 'custom', 'web-dist');
    expect(resolveWebDistDir('/unused', { WEB_DIST_DIR: override })).toBe(path.resolve(override));
    expect(resolveWebDistDir('/unused', { WEB_DIST_DIR: '   ' })).toBe(path.resolve('/unused', '..', '..', 'ecommerce-web', 'dist'));
    expect(resolveWebDistDir('/unused', {})).toBe(path.resolve('/unused', '..', '..', 'ecommerce-web', 'dist'));
  });
});

describe('isBackendPath', () => {
  it('protects /api, /healthz, and /metrics without matching sibling prefixes', () => {
    for (const pathname of ['/api', '/api/products', '/api/ops/overview', '/healthz', '/metrics']) {
      expect(isBackendPath(pathname), pathname).toBe(true);
    }
    for (const pathname of ['/apiary', '/metrics-x', '/healthz2', '/ops', '/ops/api/overview', '/']) {
      expect(isBackendPath(pathname), pathname).toBe(false);
    }
  });
});

describe('createOpsAssetRewrite', () => {
  it('rewrites existing /ops files to their root-relative dist path and preserves the query', () => {
    const { dir } = makeDist();
    const middleware = createOpsAssetRewrite(dir);

    const cases: Array<[string, string]> = [
      ['/ops/assets/index-abc.js', '/assets/index-abc.js'],
      ['/ops/config.js', '/config.js'],
      ['/ops/index.html', '/index.html'],
      ['/ops/assets/index-abc.js?v=1', '/assets/index-abc.js?v=1'],
      // Direct deep links under /ops resolve the SPA's relative assets too.
      ['/ops/nodes/ip-10/assets/index-abc.js', '/assets/index-abc.js'],
      ['/ops/nodes/config.js', '/config.js'],
    ];
    for (const [incoming, expected] of cases) {
      const req: StaticRequestLike = { method: 'GET', url: incoming };
      const next = nextSpy();
      middleware(req, noopResponse, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith();
      expect(req.url, incoming).toBe(expected);
      expect(existsSync(path.join(dir, req.url!.split('?')[0]))).toBe(true);
    }
  });

  it('leaves non-file, missing, traversal, and non-ops requests untouched', () => {
    const { dir } = makeDist();
    const middleware = createOpsAssetRewrite(dir);

    for (const url of [
      '/ops',
      '/ops/',
      '/ops/nodes/n-1',
      '/ops/assets/missing.js',
      '/ops/../package.json',
      '/ops/assets/%2e%2e/%2e%2e/package.json',
      '/assets/index-abc.js',
      '/api/ops/overview',
      '/healthz',
      '/metrics',
    ]) {
      const req: StaticRequestLike = { method: 'GET', url };
      const next = nextSpy();
      middleware(req, noopResponse, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(req.url, url).toBe(url);
    }
  });

  it('does not rewrite non-GET/HEAD requests', () => {
    const { dir } = makeDist();
    const middleware = createOpsAssetRewrite(dir);

    for (const method of ['POST', 'PUT', 'DELETE']) {
      const req: StaticRequestLike = { method, url: '/ops/config.js' };
      const next = nextSpy();
      middleware(req, noopResponse, next);
      expect(req.url).toBe('/ops/config.js');
      expect(next).toHaveBeenCalledWith();
    }
  });
});

describe('createSpaFallback', () => {
  function runFallback(dir: string, req: StaticRequestLike) {
    const sendFile = vi.fn<StaticResponseLike['sendFile']>();
    const res: StaticResponseLike = { sendFile };
    const next = nextSpy();
    createSpaFallback(dir)(req, res, next);
    return { sendFile, next };
  }

  it('serves index.html for GET /ops, /ops/, and extensionless /ops/* routes', () => {
    const { dir, indexFile } = makeDist();
    for (const url of ['/ops', '/ops/', '/ops/nodes', '/ops/nodes/ip-10-30-0-12', '/ops?tab=overview']) {
      const { sendFile, next } = runFallback(dir, { method: 'GET', url });
      expect(sendFile, url).toHaveBeenCalledTimes(1);
      expect(sendFile.mock.calls[0][0], url).toBe(indexFile);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('also handles HEAD requests for SPA routes', () => {
    const { dir, indexFile } = makeDist();
    const { sendFile } = runFallback(dir, { method: 'HEAD', url: '/ops/' });
    expect(sendFile).toHaveBeenCalledWith(indexFile, expect.any(Function));
  });

  it('passes through file-like /ops paths, API paths, health, metrics, root, and non-GET requests', () => {
    const { dir } = makeDist();
    for (const [method, url] of [
      ['GET', '/ops/assets/missing.js'],
      ['GET', '/ops/favicon.ico'],
      ['GET', '/ops/manifest.webmanifest'],
      ['GET', '/api/ops/overview'],
      ['GET', '/api/ops/metrics?window=15'],
      ['GET', '/api/products'],
      ['GET', '/api/does-not-exist'],
      ['GET', '/healthz'],
      ['GET', '/metrics'],
      ['GET', '/'],
      ['GET', '/assets/index-abc.js'],
      ['GET', '/index.html'],
      ['POST', '/ops'],
      ['PUT', '/ops/nodes'],
    ] as const) {
      const { sendFile, next } = runFallback(dir, { method, url });
      expect(sendFile, method + ' ' + url).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it('forwards sendFile errors to next()', () => {
    const { dir } = makeDist();
    const error = new Error('disk gone');
    const sendFile = vi.fn((_file: string, callback?: (err?: unknown) => void) => {
      callback?.(error);
    });
    const next = nextSpy();
    createSpaFallback(dir)({ method: 'GET', url: '/ops/' }, { sendFile }, next);
    expect(next).toHaveBeenCalledWith(error);
  });
});

describe('storefront build output contract (when built)', () => {
  it('has relative asset references so the same dist works at / and /ops/', () => {
    const dist = path.join(REPO_ROOT, 'apps', 'ecommerce-web', 'dist');
    if (!existsSync(path.join(dist, 'index.html'))) return; // pnpm test can run before the web build
    const html = readFileSync(path.join(dist, 'index.html'), 'utf8');
    expect(html).toContain('src="./config.js"');
    expect(html).not.toMatch(/(?:href|src)="\/(?!\/)/);
    expect(html).toMatch(/src="\.\/assets\/index-[^"]+\.js"/);
    expect(html).toMatch(/href="\.\/assets\/index-[^"]+\.css"/);
    expect(existsSync(path.join(dist, 'config.js'))).toBe(true);
  });
});
