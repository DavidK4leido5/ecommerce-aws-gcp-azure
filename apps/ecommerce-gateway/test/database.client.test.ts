import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { DatabaseConnection } from '../src/db/client';

const DB = 'postgres://postgres:postgres@localhost:5432/gateway_db';

describe('DatabaseConnection pool', () => {
  it('creates the runtime pool with max 5 by default and keeps existing options', async () => {
    const connection = new DatabaseConnection(loadConfig({ DATABASE_URL: DB }));
    try {
      expect(connection.pool.options.max).toBe(5);
      expect(connection.pool.options.connectionTimeoutMillis).toBe(5000);
      expect(connection.pool.options.idleTimeoutMillis).toBe(30000);
      expect(connection.pool.options.application_name).toBe('ecommerce-gateway');
      expect(connection.pool.listenerCount('error')).toBe(1);
    } finally {
      await connection.onModuleDestroy();
    }
  });

  it('passes DB_POOL_MAX through to the runtime pool', async () => {
    const connection = new DatabaseConnection(loadConfig({ DATABASE_URL: DB, DB_POOL_MAX: ' 6 ' }));
    try {
      expect(connection.pool.options.max).toBe(6);
    } finally {
      await connection.onModuleDestroy();
    }
  });
});
