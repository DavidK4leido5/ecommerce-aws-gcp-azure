/**
 * CORS support for the storefront when it is hosted away from the gateway
 * (for example on GitHub Pages). Same-origin deployments need no CORS at all;
 * cross-origin browser access is opt-in through CORS_ORIGINS.
 */

export const CORS_METHODS = ['GET', 'POST', 'OPTIONS'] as const;
export const CORS_ALLOWED_HEADERS = ['Content-Type', 'Accept'] as const;

export interface GatewayCorsOptions {
  origin: string[];
  methods: string[];
  allowedHeaders: string[];
  credentials: false;
}

/**
 * Parses CORS_ORIGINS: a comma-separated list of browser origins such as
 * `https://davidk4leido5.github.io, http://localhost:3000`.
 *
 * Entries are trimmed, normalized to `scheme://host[:port]` and deduplicated;
 * empty/unset means no cross-origin access. Paths, wildcards, credentials,
 * and non-http(s) schemes are rejected with a clear startup error so an
 * operator typo cannot silently leave CORS misconfigured.
 */
export function parseCorsOrigins(raw: string | undefined | null): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return [];
  }

  const origins: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (entry === '') {
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error(
        `CORS_ORIGINS entry "${entry}" is not a valid origin. Use comma-separated http(s) origins, e.g. https://davidk4leido5.github.io`,
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`CORS_ORIGINS entry "${entry}" must use http:// or https://`);
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new Error(`CORS_ORIGINS entry "${entry}" must not include credentials`);
    }
    if (entry.includes('*') || parsed.hostname.includes('*')) {
      throw new Error(`CORS_ORIGINS entry "${entry}" must be an exact origin; wildcards are not supported`);
    }
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
      throw new Error(
        `CORS_ORIGINS entry "${entry}" must be an origin without a path or query (e.g. https://davidk4leido5.github.io, not https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/)`,
      );
    }
    const origin = parsed.origin;
    if (!seen.has(origin)) {
      seen.add(origin);
      origins.push(origin);
    }
  }
  return origins;
}

/**
 * Builds the Nest `enableCors` options for the configured origins, or returns
 * null when none are configured (so the app does not enable CORS at all).
 * Only GET/POST/OPTIONS with Content-Type/Accept are allowed, without
 * credentials; the storefront keeps its session state in localStorage only.
 */
export function buildCorsOptions(origins: readonly string[]): GatewayCorsOptions | null {
  const allowed = [...new Set(origins.map((origin) => origin.trim()).filter((origin) => origin !== ''))];
  if (allowed.length === 0) {
    return null;
  }
  return {
    origin: allowed,
    methods: [...CORS_METHODS],
    allowedHeaders: [...CORS_ALLOWED_HEADERS],
    credentials: false,
  };
}
