import { Pool } from 'pg';

export function getDatabaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      'DATABASE_URL is required: set it to the PostgreSQL connection string for inventory_db',
    );
  }
  return url;
}

export function createPool(): Pool {
  return new Pool({ connectionString: getDatabaseUrl() });
}
