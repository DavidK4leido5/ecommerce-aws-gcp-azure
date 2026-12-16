import { Pool } from 'pg';

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const result = await pool.query<{ table_name: string | null }>(
      "select to_regclass('public.payments')::text as table_name",
    );
    if (!result.rows[0]?.table_name) {
      throw new Error('payments table does not exist; run migrations before seeding');
    }
    console.log('payments seed: no seed data required; payments table is present');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Failed to seed payments:', error);
  process.exit(1);
});
