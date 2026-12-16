import { Inject, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import type { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { INVENTORY_REPOSITORY } from '../inventory/inventory.repository';
import {
  DrizzleInventoryRepository,
  type InventoryDatabase,
} from '../inventory/drizzle-inventory.repository';
import { createPool } from './pool';
import { schema } from './schema';

export const DB_POOL = Symbol('DB_POOL');
export const DRIZZLE_DB = Symbol('DRIZZLE_DB');

@Injectable()
export class DatabasePoolLifecycle implements OnModuleDestroy {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}

@Module({
  providers: [
    {
      provide: DB_POOL,
      // createPool() reads DATABASE_URL and throws a clear error during startup when it is missing.
      useFactory: (): Pool => createPool(),
    },
    {
      provide: DRIZZLE_DB,
      inject: [DB_POOL],
      useFactory: (pool: Pool): InventoryDatabase => drizzle(pool, { schema }),
    },
    {
      provide: INVENTORY_REPOSITORY,
      inject: [DRIZZLE_DB],
      useFactory: (db: InventoryDatabase): DrizzleInventoryRepository =>
        new DrizzleInventoryRepository(db),
    },
    DatabasePoolLifecycle,
  ],
  exports: [INVENTORY_REPOSITORY],
})
export class DatabaseModule {}
