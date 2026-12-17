import { Pool } from 'pg';

export const DEFAULT_DB_POOL_MAX = 5;

export function getDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      'DATABASE_URL is required: set it to the PostgreSQL connection string for inventory_db',
    );
  }
  return url;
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

export function createPool(env: NodeJS.ProcessEnv = process.env): Pool {
  return new Pool({ connectionString: getDatabaseUrl(env), max: getDatabasePoolMax(env) });
}
