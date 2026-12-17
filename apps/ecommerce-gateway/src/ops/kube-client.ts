import { readFile } from 'node:fs/promises';
import https from 'node:https';

export const KUBE_API = Symbol('KUBE_API');

const SERVICE_ACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_CHARS = 8_000_000;

/** Raised when the in-cluster Kubernetes API cannot be reached or rejects a read. */
export class KubeApiError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = 'KubeApiError';
  }
}

export interface KubeRequestOptions {
  timeoutMs?: number;
}

/** Minimal read-only client the ops endpoints need from the Kubernetes API. */
export interface KubeApi {
  getJson<T>(path: string, options?: KubeRequestOptions): Promise<T>;
  getText(path: string, options?: KubeRequestOptions): Promise<string>;
}

/**
 * Builds the API server base URL from the in-cluster service environment.
 * The API server always speaks HTTPS on the injected service port (443).
 */
export function resolveKubeBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const host = env.KUBERNETES_SERVICE_HOST?.trim();
  if (!host) {
    throw new KubeApiError('not running in a Kubernetes cluster (KUBERNETES_SERVICE_HOST is not set)');
  }
  const rawPort = env.KUBERNETES_SERVICE_PORT_HTTPS?.trim() || env.KUBERNETES_SERVICE_PORT?.trim() || '443';
  const port = /^\d+$/.test(rawPort) ? rawPort : '443';
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `https://${formattedHost}:${port}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeApiError(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object') {
      const message = (parsed as { message?: unknown }).message;
      if (typeof message === 'string' && message.trim() !== '') {
        return message.trim().slice(0, 300);
      }
    }
  } catch {
    // Non-JSON error bodies are summarized by status code only.
  }
  return '';
}

/**
 * Talks to the Kubernetes API through the pod's projected ServiceAccount
 * credentials. The token is re-read on every request (projected tokens rotate)
 * and is never logged or returned. Only fixed GET paths built by the ops
 * service are accepted.
 */
export class HttpKubeApi implements KubeApi {
  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly serviceAccountDir: string = SERVICE_ACCOUNT_DIR,
  ) {}

  async getJson<T>(path: string, options: KubeRequestOptions = {}): Promise<T> {
    const body = await this.request(path, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      return JSON.parse(body) as T;
    } catch {
      throw new KubeApiError('Kubernetes API returned invalid JSON');
    }
  }

  async getText(path: string, options: KubeRequestOptions = {}): Promise<string> {
    return this.request(path, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  private async request(path: string, timeoutMs: number): Promise<string> {
    if (!path.startsWith('/') || path.startsWith('//')) {
      throw new KubeApiError('Kubernetes API path must be absolute');
    }
    const baseUrl = resolveKubeBaseUrl(this.env);
    let token: string;
    let ca: Buffer;
    try {
      [token, ca] = await Promise.all([
        readFile(`${this.serviceAccountDir}/token`, 'utf8'),
        readFile(`${this.serviceAccountDir}/ca.crt`),
      ]);
    } catch {
      throw new KubeApiError('Kubernetes service account credentials are unavailable');
    }
    token = token.trim();
    if (token === '') {
      throw new KubeApiError('Kubernetes service account token is empty');
    }

    const url = new URL(path, baseUrl);
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      let request: ReturnType<typeof https.request>;
      try {
        request = https.request(
          url,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
            ca,
            rejectUnauthorized: true,
            signal: AbortSignal.timeout(timeoutMs),
          },
          (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk: string) => {
              body += chunk;
              if (body.length > MAX_RESPONSE_CHARS) {
                request.destroy();
                fail(new KubeApiError('Kubernetes API response is too large'));
              }
            });
            response.on('error', (error) => {
              fail(new KubeApiError(`Kubernetes API response failed: ${error.message}`));
            });
            response.on('end', () => {
              if (settled) return;
              const status = response.statusCode ?? 0;
              if (status < 200 || status >= 300) {
                const detail = describeApiError(body);
                fail(
                  new KubeApiError(`Kubernetes API returned HTTP ${status}${detail ? `: ${detail}` : ''}`, status),
                );
                return;
              }
              settled = true;
              resolve(body);
            });
          },
        );
      } catch (error) {
        fail(new KubeApiError(`Kubernetes API request failed: ${errorMessage(error)}`));
        return;
      }
      request.on('error', (error) => {
        const name = (error as { name?: string }).name;
        if (name === 'AbortError' || name === 'TimeoutError') {
          fail(new KubeApiError('Kubernetes API request timed out'));
          return;
        }
        fail(new KubeApiError(`Kubernetes API request failed: ${error.message}`));
      });
      request.end();
    });
  }
}
