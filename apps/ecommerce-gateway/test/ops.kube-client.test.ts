import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HttpKubeApi, KubeApiError, resolveKubeBaseUrl } from '../src/ops/kube-client';

describe('resolveKubeBaseUrl', () => {
  it('throws a KubeApiError outside a Kubernetes cluster', () => {
    expect(() => resolveKubeBaseUrl({})).toThrow(KubeApiError);
    expect(() => resolveKubeBaseUrl({})).toThrow('not running in a Kubernetes cluster');
    expect(() => resolveKubeBaseUrl({ KUBERNETES_SERVICE_HOST: '   ' })).toThrow(KubeApiError);
  });

  it('always uses HTTPS with the injected service host and port', () => {
    expect(resolveKubeBaseUrl({ KUBERNETES_SERVICE_HOST: '10.96.0.1', KUBERNETES_SERVICE_PORT: '443' })).toBe(
      'https://10.96.0.1:443',
    );
    expect(resolveKubeBaseUrl({ KUBERNETES_SERVICE_HOST: '10.96.0.1', KUBERNETES_SERVICE_PORT: '6443' })).toBe(
      'https://10.96.0.1:6443',
    );
    expect(
      resolveKubeBaseUrl({
        KUBERNETES_SERVICE_HOST: '10.96.0.1',
        KUBERNETES_SERVICE_PORT: '443',
        KUBERNETES_SERVICE_PORT_HTTPS: '6443',
      }),
    ).toBe('https://10.96.0.1:6443');
    expect(resolveKubeBaseUrl({ KUBERNETES_SERVICE_HOST: '10.96.0.1' })).toBe('https://10.96.0.1:443');
    expect(resolveKubeBaseUrl({ KUBERNETES_SERVICE_HOST: '10.96.0.1', KUBERNETES_SERVICE_PORT: 'https' })).toBe(
      'https://10.96.0.1:443',
    );
    expect(resolveKubeBaseUrl({ KUBERNETES_SERVICE_HOST: 'fd00::1', KUBERNETES_SERVICE_PORT: '443' })).toBe(
      'https://[fd00::1]:443',
    );
    expect(resolveKubeBaseUrl({ KUBERNETES_SERVICE_HOST: '[fd00::1]', KUBERNETES_SERVICE_PORT: '443' })).toBe(
      'https://[fd00::1]:443',
    );
  });
});

describe('HttpKubeApi', () => {
  it('fails gracefully with a KubeApiError outside a cluster before reading credentials', async () => {
    const api = new HttpKubeApi({}, path.join(os.tmpdir(), 'ops-kube-no-such-dir'));
    const error = await api.getJson('/api/v1/nodes').then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(KubeApiError);
    expect((error as KubeApiError).message).toContain('not running in a Kubernetes cluster');
  });

  it('fails gracefully when the ServiceAccount credentials are missing', async () => {
    const dir = path.join(os.tmpdir(), `ops-kube-missing-${process.pid}-${Date.now()}`);
    const api = new HttpKubeApi(
      { KUBERNETES_SERVICE_HOST: '10.96.0.1', KUBERNETES_SERVICE_PORT: '443' },
      dir,
    );
    const error = await api.getText('/api/v1/nodes').then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(KubeApiError);
    expect((error as KubeApiError).message).toContain('credentials are unavailable');
  });

  it('rejects relative and protocol-relative paths before touching the network', async () => {
    const api = new HttpKubeApi(
      { KUBERNETES_SERVICE_HOST: '10.96.0.1', KUBERNETES_SERVICE_PORT: '443' },
      path.join(os.tmpdir(), 'ops-kube-no-such-dir'),
    );
    await expect(api.getJson('api/v1/nodes')).rejects.toThrow('Kubernetes API path must be absolute');
    await expect(api.getJson('//evil.example/api')).rejects.toThrow('Kubernetes API path must be absolute');
  });
});
