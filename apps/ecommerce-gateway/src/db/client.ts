import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { APP_CONFIG, GatewayConfig } from '../config';
import * as schema from './schema';

export type Database = NodePgDatabase<typeof schema>;

@Injectable()
export class DatabaseConnection implements OnModuleDestroy {
  readonly pool: Pool;
  readonly db: Database;

  constructor(@Inject(APP_CONFIG) config: GatewayConfig) {
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      max: config.databasePoolMax,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      application_name: 'ecommerce-gateway',
    });
    // Idle clients can be dropped by Postgres; log and let the pool replace them.
    this.pool.on('error', (error) => {
      console.error(`[gateway] idle Postgres client error: ${error.message}`);
    });
    this.db = drizzle(this.pool, { schema });
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
