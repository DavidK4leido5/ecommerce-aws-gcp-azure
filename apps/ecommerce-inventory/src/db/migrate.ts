import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createPool } from './pool';

async function main(): Promise<void> {
  const pool = createPool();
  try {
    const db = drizzle(pool);
    const migrationsFolder = path.resolve(__dirname, '..', '..', 'drizzle');
    await migrate(db, { migrationsFolder });
    console.log(`[inventory] migrations applied from ${migrationsFolder}`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(
    '[inventory] migration failed:',
    error instanceof Error ? error.message : error,
  );
  process.exitCode = 1;
});
