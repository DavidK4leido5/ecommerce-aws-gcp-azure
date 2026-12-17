// Shared helpers for the AWS live QA scripts (smoke, watch, browser check).
// Zero dependencies: Node 24 built-in fetch only. Never prints credentials.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const GENERATED_DIR = path.join(REPO_ROOT, 'infra', 'aws', 'generated');
export const DEFAULT_OUTPUTS_FILE = path.join(GENERATED_DIR, 'aws-outputs.env');
export const DEFAULT_AUTH_FILE = path.join(GENERATED_DIR, 'ops-basic-auth.txt');
export const DEFAULT_PAGES_URL = 'https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/';

export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

export function readEnvFile(file, { required = false } = {}) {
  try {
    return parseEnvFile(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (required) throw new Error(`Cannot read ${file}: ${error.message}`);
    return {};
  }
}

export function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export function withTrailingSlash(url) {
  const value = String(url || '').trim();
  return value.endsWith('/') ? value : `${value}/`;
}

/**
 * Resolve API URL, Pages URL and ops credentials. Precedence: explicit flags > environment > generated files.
 * The password is read from OPS_AUTH_PASSWORD or the generated ops-basic-auth.txt, never from a CLI flag.
 */
export function resolveAwsConfig({ apiUrl, pagesUrl, authFile } = {}) {
  const env = process.env;
  const outputs = readEnvFile(DEFAULT_OUTPUTS_FILE);
  const resolvedApiUrl = normalizeBaseUrl(apiUrl || env.API_BASE_URL || outputs.API_BASE_URL || '');
  const resolvedPagesUrl = withTrailingSlash(pagesUrl || env.PAGES_URL || DEFAULT_PAGES_URL);
  const resolvedAuthFile = authFile || env.OPS_AUTH_FILE || DEFAULT_AUTH_FILE;
  const fileAuth = readEnvFile(resolvedAuthFile);
  const user = env.OPS_AUTH_USER || fileAuth.OPS_AUTH_USER || '';
  const password = env.OPS_AUTH_PASSWORD || fileAuth.OPS_AUTH_PASSWORD || '';
  const authSource = env.OPS_AUTH_PASSWORD ? 'environment' : resolvedAuthFile;
  return {
    apiUrl: resolvedApiUrl,
    pagesUrl: resolvedPagesUrl,
    authFile: resolvedAuthFile,
    user,
    password,
    authSource,
  };
}

export function basicAuth(user, password) {
  return 'Basic ' + Buffer.from(`${user}:${password}`, 'utf8').toString('base64');
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Fetch a URL without throwing. Network errors come back as { status: 0, error }. */
export async function request(url, options = {}) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body,
      redirect: options.redirect || 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(options.timeoutMs ?? 12000),
    });
    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      headers: response.headers,
      text,
      durationMs: Date.now() - started,
      url: response.url || url,
    };
  } catch (error) {
    const reason =
      error && (error.name === 'TimeoutError' || error.name === 'AbortError')
        ? 'request timed out'
        : (error && error.cause && error.cause.code) || (error && error.message) || String(error);
    return { ok: false, status: 0, headers: new Headers(), text: '', durationMs: Date.now() - started, url, error: String(reason) };
  }
}

export function seconds(n) {
  return `${(Math.round(n * 10) / 10).toFixed(1)}s`;
}

export function formatClock(date = new Date()) {
  return date.toTimeString().slice(0, 8);
}
