import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    // Only needed by drizzle-kit commands that connect; `generate` works offline.
    url: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/gateway_db',
  },
});
