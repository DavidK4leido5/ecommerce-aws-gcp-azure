import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { DatabaseService } from '../src/db/database.service';

const DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/payments_db';

describe('DatabaseService pool', () => {
  it('creates the runtime pool with max 5 by default and keeps its error listener', async () => {
    const database = new DatabaseService(loadConfig({ DATABASE_URL }));
    try {
      expect(database.pool.options.max).toBe(5);
      expect(database.pool.listenerCount('error')).toBe(1);
    } finally {
      await database.onModuleDestroy();
    }
  });

  it('passes DB_POOL_MAX through to the runtime pool', async () => {
    const database = new DatabaseService(loadConfig({ DATABASE_URL, DB_POOL_MAX: ' 4 ' }));
    try {
      expect(database.pool.options.max).toBe(4);
    } finally {
      await database.onModuleDestroy();
    }
  });
});
