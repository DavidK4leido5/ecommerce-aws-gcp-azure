export const APP_CONFIG = Symbol('APP_CONFIG');

export const DEFAULT_PORT = 3000;
export const DEFAULT_INVENTORY_GRPC_URL = 'inventory:50051';
export const DEFAULT_PAYMENTS_GRPC_URL = 'payments:50051';
export const DEFAULT_DB_POOL_MAX = 5;

import { parseCorsOrigins } from './cors';

export interface GatewayConfig {
  port: number;
  databaseUrl: string;
  databasePoolMax: number;
  inventoryGrpcUrl: string;
  paymentsGrpcUrl: string;
  /** Browser origins allowed to call the API cross-origin; empty = same-origin only. */
  corsOrigins: string[];
  /** Prometheus base URL for read-only ops metrics; null when PROMETHEUS_URL is unset. */
  prometheusUrl: string | null;
}

export function requireDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.DATABASE_URL?.trim();
  if (!value) {
    throw new Error(
      'DATABASE_URL is required. Set it to the gateway Postgres connection string, e.g. postgres://postgres:postgres@localhost:5432/gateway_db',
    );
  }
  return value;
}

export function getDatabasePoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.DB_POOL_MAX?.trim();
  if (!value) {
    return DEFAULT_DB_POOL_MAX;
  }
  const max = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(max) || max < 1) {
    throw new Error(`DB_POOL_MAX must be a positive integer (received "${value}")`);
  }
  return max;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_PORT;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535 (received "${raw}")`);
  }
  return port;
}

function parsePrometheusUrl(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  return value.replace(/\/+$/, '');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  return {
    port: parsePort(env.PORT),
    databaseUrl: requireDatabaseUrl(env),
    databasePoolMax: getDatabasePoolMax(env),
    inventoryGrpcUrl: env.INVENTORY_GRPC_URL?.trim() || DEFAULT_INVENTORY_GRPC_URL,
    paymentsGrpcUrl: env.PAYMENTS_GRPC_URL?.trim() || DEFAULT_PAYMENTS_GRPC_URL,
    corsOrigins: parseCorsOrigins(env.CORS_ORIGINS),
    prometheusUrl: parsePrometheusUrl(env.PROMETHEUS_URL),
  };
}
