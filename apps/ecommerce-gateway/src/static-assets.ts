import { statSync } from 'node:fs';
import path from 'node:path';

// Static serving for the React storefront + ops SPA. The built bundle lives in
// apps/ecommerce-web/dist (Vite base './', so its asset URLs are relative). It is served at the
// root and, for the /ops dashboard route, under the /ops/ prefix as well. API, health, and metrics
// paths are never intercepted so their JSON responses and 404s stay intact.

export interface StaticRequestLike {
  method?: string;
  url?: string;
}

export interface StaticResponseLike {
  sendFile(filePath: string, callback?: (error?: unknown) => void): unknown;
}

export type NextFunctionLike = (error?: unknown) => void;

export type StorefrontMiddleware = (
  req: StaticRequestLike,
  res: StaticResponseLike,
  next: NextFunctionLike,
) => void;

const OPS_PREFIX = '/ops';
const BACKEND_PATHS = ['/api', '/healthz', '/metrics'];

// The gateway compiles to apps/ecommerce-gateway/dist/main.js and runs from source via tsx in
// apps/ecommerce-gateway/src/main.ts; both sit one directory below apps/ecommerce-gateway, so
// ../../ecommerce-web/dist resolves to apps/ecommerce-web/dist in dev, tests, and the image.
export function resolveWebDistDir(baseDir: string = __dirname, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.WEB_DIST_DIR?.trim();
  return override ? path.resolve(override) : path.resolve(baseDir, '..', '..', 'ecommerce-web', 'dist');
}

export function isBackendPath(pathname: string): boolean {
  return BACKEND_PATHS.some((prefix) => pathname === prefix || pathname.startsWith(prefix + '/'));
}

function isOpsPath(pathname: string): boolean {
  return pathname === OPS_PREFIX || pathname.startsWith(OPS_PREFIX + '/');
}

function parsePathname(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== 'string' || rawUrl === '') return null;
  try {
    return new URL(rawUrl, 'http://storefront.local').pathname;
  } catch {
    return null;
  }
}

function decodePathname(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function isFileWithin(rootDir: string, relativePath: string): boolean {
  if (!relativePath.startsWith('/') || relativePath.includes('\0')) return false;
  const root = path.resolve(rootDir);
  const target = path.resolve(root, '.' + relativePath);
  if (target !== root && !target.startsWith(root + path.sep)) return false;
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

// Candidate root-relative paths for a /ops URL. The direct mapping covers /ops/assets/* and
// /ops/config.js; the additional candidates let relative assets still resolve for a direct deep
// link such as /ops/nodes/ip-10 (the browser would request /ops/nodes/assets/*).
function opsAssetCandidates(pathname: string): string[] {
  const rest = pathname.slice(OPS_PREFIX.length) || '/';
  const candidates = [rest];
  if (rest.endsWith('/config.js')) candidates.push('/config.js');
  const assetsIndex = rest.indexOf('/assets/');
  if (assetsIndex > 0) candidates.push(rest.slice(assetsIndex));
  return candidates;
}

// Rewrites /ops asset/config requests to their real file under dist so the root static
// middleware can serve the SPA's relative assets at /ops/, /ops/<route>, and deeper paths.
export function createOpsAssetRewrite(distDir: string): StorefrontMiddleware {
  return (req, _res, next) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return next();
    const rawUrl = req.url ?? '';
    const rawPath = parsePathname(rawUrl);
    if (!rawPath) return next();
    const pathname = decodePathname(rawPath);
    if (pathname === null || isBackendPath(pathname) || !isOpsPath(pathname)) return next();
    const target = opsAssetCandidates(pathname).find((candidate) => isFileWithin(distDir, candidate));
    if (!target) return next();
    const queryIndex = rawUrl.indexOf('?');
    req.url = target + (queryIndex >= 0 ? rawUrl.slice(queryIndex) : '');
    next();
  };
}

// Serves index.html for extensionless GET/HEAD requests under /ops (including /ops and /ops/).
// Missing files with an extension (for example a stale hashed bundle) fall through to the normal
// 404 instead of returning HTML. /api/*, /healthz, and /metrics are explicitly excluded.
export function createSpaFallback(distDir: string): StorefrontMiddleware {
  const indexFile = path.join(path.resolve(distDir), 'index.html');
  return (req, res, next) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return next();
    const rawPath = parsePathname(req.url);
    if (!rawPath) return next();
    const pathname = decodePathname(rawPath);
    if (pathname === null || isBackendPath(pathname) || !isOpsPath(pathname)) return next();
    if (pathname !== OPS_PREFIX && pathname !== OPS_PREFIX + '/') {
      const lastSegment = pathname.slice(pathname.lastIndexOf('/') + 1);
      if (lastSegment.includes('.')) return next();
    }
    res.sendFile(indexFile, (error?: unknown) => {
      if (error) next(error);
    });
  };
}
