import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DB_POOL_MAX,
  DEFAULT_INVENTORY_GRPC_URL,
  DEFAULT_PAYMENTS_GRPC_URL,
  DEFAULT_PORT,
  getDatabasePoolMax,
  loadConfig,
  requireDatabaseUrl,
} from '../src/config';

const DB = 'postgres://postgres:postgres@localhost:5432/gateway_db';

describe('loadConfig', () => {
  it('applies defaults for PORT, gRPC URLs, and CORS', () => {
    expect(loadConfig({ DATABASE_URL: DB })).toEqual({
      port: DEFAULT_PORT,
      databaseUrl: DB,
      databasePoolMax: DEFAULT_DB_POOL_MAX,
      inventoryGrpcUrl: DEFAULT_INVENTORY_GRPC_URL,
      paymentsGrpcUrl: DEFAULT_PAYMENTS_GRPC_URL,
      corsOrigins: [],
      prometheusUrl: null,
    });
    expect(DEFAULT_PORT).toBe(3000);
    expect(DEFAULT_DB_POOL_MAX).toBe(5);
    expect(DEFAULT_INVENTORY_GRPC_URL).toBe('inventory:50051');
    expect(DEFAULT_PAYMENTS_GRPC_URL).toBe('payments:50051');
  });

  it('honors explicit overrides and trims values', () => {
    expect(
      loadConfig({
        DATABASE_URL: `  ${DB}  `,
        PORT: '8080',
        DB_POOL_MAX: ' 7 ',
        INVENTORY_GRPC_URL: '  inventory:6000  ',
        PAYMENTS_GRPC_URL: 'payments:6001',
        CORS_ORIGINS: ' https://davidk4leido5.github.io/ , http://localhost:3000 , https://davidk4leido5.github.io ',
        PROMETHEUS_URL: '  http://prometheus.observability.svc.cluster.local:9090/  ',
      }),
    ).toEqual({
      port: 8080,
      databaseUrl: DB,
      databasePoolMax: 7,
      inventoryGrpcUrl: 'inventory:6000',
      paymentsGrpcUrl: 'payments:6001',
      corsOrigins: ['https://davidk4leido5.github.io', 'http://localhost:3000'],
      prometheusUrl: 'http://prometheus.observability.svc.cluster.local:9090',
    });
  });

  it('falls back to default URLs for empty strings', () => {
    const config = loadConfig({ DATABASE_URL: DB, INVENTORY_GRPC_URL: '  ', PAYMENTS_GRPC_URL: '' });
    expect(config.inventoryGrpcUrl).toBe(DEFAULT_INVENTORY_GRPC_URL);
    expect(config.paymentsGrpcUrl).toBe(DEFAULT_PAYMENTS_GRPC_URL);
  });

  it('leaves PROMETHEUS_URL unset by default and normalizes configured values', () => {
    expect(loadConfig({ DATABASE_URL: DB }).prometheusUrl).toBeNull();
    expect(loadConfig({ DATABASE_URL: DB, PROMETHEUS_URL: '' }).prometheusUrl).toBeNull();
    expect(loadConfig({ DATABASE_URL: DB, PROMETHEUS_URL: '   ' }).prometheusUrl).toBeNull();
    expect(loadConfig({ DATABASE_URL: DB, PROMETHEUS_URL: 'http://prometheus:9090' }).prometheusUrl).toBe(
      'http://prometheus:9090',
    );
    expect(loadConfig({ DATABASE_URL: DB, PROMETHEUS_URL: 'http://prometheus:9090///' }).prometheusUrl).toBe(
      'http://prometheus:9090',
    );
  });

  it('leaves CORS disabled for unset or blank CORS_ORIGINS and parses comma-separated origins', () => {
    expect(loadConfig({ DATABASE_URL: DB }).corsOrigins).toEqual([]);
    expect(loadConfig({ DATABASE_URL: DB, CORS_ORIGINS: '' }).corsOrigins).toEqual([]);
    expect(loadConfig({ DATABASE_URL: DB, CORS_ORIGINS: '   ,  ' }).corsOrigins).toEqual([]);
    expect(loadConfig({ DATABASE_URL: DB, CORS_ORIGINS: 'https://davidk4leido5.github.io' }).corsOrigins).toEqual([
      'https://davidk4leido5.github.io',
    ]);
  });

  it('fails fast on invalid CORS_ORIGINS entries', () => {
    expect(() => loadConfig({ DATABASE_URL: DB, CORS_ORIGINS: 'not-an-origin' })).toThrow('CORS_ORIGINS');
    expect(() => loadConfig({ DATABASE_URL: DB, CORS_ORIGINS: 'https://davidk4leido5.github.io/ecommerce-aws-gcp-azure/' })).toThrow(
      'CORS_ORIGINS',
    );
    expect(() => loadConfig({ DATABASE_URL: DB, CORS_ORIGINS: '*' })).toThrow('CORS_ORIGINS');
  });

  it('fails fast with a clear error when DATABASE_URL is missing or blank', () => {
    expect(() => loadConfig({})).toThrow('DATABASE_URL is required');
    expect(() => loadConfig({ DATABASE_URL: '   ' })).toThrow('DATABASE_URL is required');
    expect(() => requireDatabaseUrl({})).toThrow('DATABASE_URL is required');
    expect(requireDatabaseUrl({ DATABASE_URL: ` ${DB} ` })).toBe(DB);
  });

  it.each(['abc', '0', '65536', '3.5', '-1'])('rejects invalid PORT %s', (port) => {
    expect(() => loadConfig({ DATABASE_URL: DB, PORT: port })).toThrow('PORT must be an integer between 1 and 65535');
  });

  it('defaults DB_POOL_MAX to 5 when unset, blank, or whitespace-only', () => {
    expect(loadConfig({ DATABASE_URL: DB }).databasePoolMax).toBe(5);
    expect(loadConfig({ DATABASE_URL: DB, DB_POOL_MAX: '' }).databasePoolMax).toBe(5);
    expect(loadConfig({ DATABASE_URL: DB, DB_POOL_MAX: '  \t ' }).databasePoolMax).toBe(5);
    expect(getDatabasePoolMax({})).toBe(5);
    expect(getDatabasePoolMax({ DB_POOL_MAX: '   ' })).toBe(5);
  });

  it('trims and parses a positive integer DB_POOL_MAX', () => {
    expect(getDatabasePoolMax({ DB_POOL_MAX: ' 8 ' })).toBe(8);
    expect(loadConfig({ DATABASE_URL: DB, DB_POOL_MAX: '1' }).databasePoolMax).toBe(1);
  });

  it.each(['0', '-1', '1.5', '5.0', 'NaN', 'abc', '1e2', 'Infinity', '5abc'])(
    'rejects invalid DB_POOL_MAX %s naming the variable and value',
    (value) => {
      expect(() => getDatabasePoolMax({ DB_POOL_MAX: value })).toThrow(
        `DB_POOL_MAX must be a positive integer (received "${value}")`,
      );
      expect(() => loadConfig({ DATABASE_URL: DB, DB_POOL_MAX: ` ${value} ` })).toThrow('DB_POOL_MAX');
    },
  );
});
