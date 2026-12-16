import { catalogSeed } from '@ecommerce/contracts';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createPool } from './pool';
import { stock } from './schema';

async function main(): Promise<void> {
  const pool = createPool();
  try {
    const db = drizzle(pool);
    const rows = catalogSeed.map((product) => ({
      productId: product.id,
      available: product.initialStock,
      reserved: 0,
    }));
    if (rows.length > 0) {
      await db.insert(stock).values(rows).onConflictDoNothing({ target: stock.productId });
    }
    console.log(`[inventory] seed complete: ${rows.length} catalog products ensured`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(
    '[inventory] seed failed:',
    error instanceof Error ? error.message : error,
  );
  process.exitCode = 1;
});
