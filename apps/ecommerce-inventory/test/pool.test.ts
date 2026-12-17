import { describe, expect, it } from 'vitest';
import {
  createPool,
  DEFAULT_DB_POOL_MAX,
  getDatabasePoolMax,
} from '../src/db/pool';

const DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/inventory_db';

describe('getDatabasePoolMax', () => {
  it('defaults to 5 when DB_POOL_MAX is unset, blank, or whitespace-only', () => {
    expect(DEFAULT_DB_POOL_MAX).toBe(5);
    expect(getDatabasePoolMax({})).toBe(5);
    expect(getDatabasePoolMax({ DB_POOL_MAX: '' })).toBe(5);
    expect(getDatabasePoolMax({ DB_POOL_MAX: '  \t ' })).toBe(5);
  });

  it('trims and parses a positive integer DB_POOL_MAX', () => {
    expect(getDatabasePoolMax({ DB_POOL_MAX: ' 8 ' })).toBe(8);
    expect(getDatabasePoolMax({ DB_POOL_MAX: '1' })).toBe(1);
  });

  it.each(['0', '-1', '1.5', '5.0', 'NaN', 'abc', '1e2', 'Infinity', '5abc'])(
    'rejects invalid DB_POOL_MAX %s naming the variable and value',
    (value) => {
      expect(() => getDatabasePoolMax({ DB_POOL_MAX: value })).toThrow(
        `DB_POOL_MAX must be a positive integer (received "${value}")`,
      );
      expect(() => getDatabasePoolMax({ DB_POOL_MAX: ` ${value} ` })).toThrow('DB_POOL_MAX');
    },
  );
});

describe('createPool', () => {
  it('creates the runtime pool with max 5 by default', async () => {
    const pool = createPool({ DATABASE_URL });
    try {
      expect(pool.options.max).toBe(5);
    } finally {
      await pool.end();
    }
  });

  it('passes DB_POOL_MAX through to the runtime pool', async () => {
    const pool = createPool({ DATABASE_URL, DB_POOL_MAX: ' 3 ' });
    try {
      expect(pool.options.max).toBe(3);
    } finally {
      await pool.end();
    }
  });

  it('rejects an invalid DB_POOL_MAX before creating a pool', () => {
    expect(() => createPool({ DATABASE_URL, DB_POOL_MAX: '0' })).toThrow(
      'DB_POOL_MAX must be a positive integer (received "0")',
    );
  });
});
