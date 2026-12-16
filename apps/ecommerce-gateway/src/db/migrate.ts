import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { requireDatabaseUrl } from '../config';

async function main(): Promise<void> {
  const databaseUrl = requireDatabaseUrl();
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
    connectionTimeoutMillis: 10000,
    application_name: 'ecommerce-gateway-migrate',
  });
  pool.on('error', (error) => {
    console.error(`[migrate] postgres client error: ${error.message}`);
  });
  try {
    const db = drizzle(pool);
    // src/db/migrate.ts and dist/db/migrate.js both resolve to <app>/drizzle.
    const migrationsFolder = path.resolve(__dirname, '..', '..', 'drizzle');
    await migrate(db, { migrationsFolder });
    console.log(`[migrate] gateway database migrations applied from ${migrationsFolder}`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(`[migrate] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
