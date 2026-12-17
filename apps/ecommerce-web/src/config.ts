// Runtime configuration comes from window.__NORTHSTAR_CONFIG__, set by config.js before the
// app module loads. The same bundle is served same-origin by the gateway (empty apiBaseUrl
// and basename) and under the GitHub Pages subpath (absolute apiBaseUrl + basename).

export function resolveApiBaseUrl(config: unknown): string {
  const raw =
    config && typeof config === 'object' && typeof (config as { apiBaseUrl?: unknown }).apiBaseUrl === 'string'
      ? (config as { apiBaseUrl: string }).apiBaseUrl.trim()
      : '';
  if (raw === '' || raw === '/') return '';
  return raw.replace(/\/+$/, '');
}

export function readConfig(): unknown {
  return typeof window !== 'undefined' ? window.__NORTHSTAR_CONFIG__ : undefined;
}

export function readApiBaseUrl(): string {
  return resolveApiBaseUrl(readConfig());
}

// React Router basename: '' or '/' means the app is mounted at the origin root.
export function resolveBasename(config: unknown): string {
  const raw =
    config && typeof config === 'object' && typeof (config as { basename?: unknown }).basename === 'string'
      ? (config as { basename: string }).basename.trim()
      : '';
  if (raw === '' || raw === '/') return '';
  return ('/' + raw.replace(/^\/+/, '')).replace(/\/+$/, '');
}

export function buildApiUrl(pathname: string, baseUrl?: string): string {
  let path = String(pathname || '');
  if (path.charAt(0) !== '/') path = '/' + path;
  const base = typeof baseUrl === 'string' ? baseUrl.replace(/\/+$/, '') : '';
  return base + path;
}

// Resolved once at module load, after config.js has run and before any API call.
const API_BASE_URL = readApiBaseUrl();

export function apiUrl(pathname: string): string {
  return buildApiUrl(pathname, API_BASE_URL);
}

export interface OpsLinkTarget {
  external: boolean;
  href: string;
}

// With an API origin configured (GitHub Pages) the ops dashboard lives on the gateway
// origin; same-origin gateway hosting links to the internal /ops/ route instead.
export function resolveOpsLink(config: unknown): OpsLinkTarget {
  const apiBaseUrl = resolveApiBaseUrl(config);
  if (apiBaseUrl) return { external: true, href: apiBaseUrl + '/ops/' };
  return { external: false, href: '/ops/' };
}

export function readOpsLink(): OpsLinkTarget {
  return resolveOpsLink(readConfig());
}

declare global {
  interface Window {
    __NORTHSTAR_CONFIG__?: unknown;
  }
}
