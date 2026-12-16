import { catalogSeed } from '@ecommerce/contracts';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { requireDatabaseUrl } from '../config';
import { products } from './schema';

async function main(): Promise<void> {
  const databaseUrl = requireDatabaseUrl();
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
    connectionTimeoutMillis: 10000,
    application_name: 'ecommerce-gateway-seed',
  });
  pool.on('error', (error) => {
    console.error(`[seed] postgres client error: ${error.message}`);
  });
  try {
    const db = drizzle(pool);
    // Deterministic timestamps preserve catalogSeed order in GET /api/products.
    const baseTime = Date.UTC(2026, 0, 1);
    const rows = catalogSeed.map((product, index) => ({
      id: product.id,
      name: product.name,
      description: product.description,
      priceCents: product.priceCents,
      currency: product.currency,
      createdAt: new Date(baseTime + index * 1000),
    }));
    const inserted = await db
      .insert(products)
      .values(rows)
      .onConflictDoNothing({ target: products.id })
      .returning({ id: products.id });
    console.log(
      `[seed] gateway products: ${inserted.length} inserted, ${rows.length - inserted.length} already present (${rows.length} in catalog)`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(`[seed] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
