import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INVENTORY_GRPC_URL,
  DEFAULT_PAYMENTS_GRPC_URL,
  DEFAULT_PORT,
  loadConfig,
  requireDatabaseUrl,
} from '../src/config';

const DB = 'postgres://postgres:postgres@localhost:5432/gateway_db';

describe('loadConfig', () => {
  it('applies defaults for PORT and gRPC URLs', () => {
    expect(loadConfig({ DATABASE_URL: DB })).toEqual({
      port: DEFAULT_PORT,
      databaseUrl: DB,
      inventoryGrpcUrl: DEFAULT_INVENTORY_GRPC_URL,
      paymentsGrpcUrl: DEFAULT_PAYMENTS_GRPC_URL,
    });
    expect(DEFAULT_PORT).toBe(3000);
    expect(DEFAULT_INVENTORY_GRPC_URL).toBe('inventory:50051');
    expect(DEFAULT_PAYMENTS_GRPC_URL).toBe('payments:50051');
  });

  it('honors explicit overrides and trims values', () => {
    expect(
      loadConfig({
        DATABASE_URL: `  ${DB}  `,
        PORT: '8080',
        INVENTORY_GRPC_URL: '  inventory:6000  ',
        PAYMENTS_GRPC_URL: 'payments:6001',
      }),
    ).toEqual({
      port: 8080,
      databaseUrl: DB,
      inventoryGrpcUrl: 'inventory:6000',
      paymentsGrpcUrl: 'payments:6001',
    });
  });

  it('falls back to default URLs for empty strings', () => {
    const config = loadConfig({ DATABASE_URL: DB, INVENTORY_GRPC_URL: '  ', PAYMENTS_GRPC_URL: '' });
    expect(config.inventoryGrpcUrl).toBe(DEFAULT_INVENTORY_GRPC_URL);
    expect(config.paymentsGrpcUrl).toBe(DEFAULT_PAYMENTS_GRPC_URL);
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
});
