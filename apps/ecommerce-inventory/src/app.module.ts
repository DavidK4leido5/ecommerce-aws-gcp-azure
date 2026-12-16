import { Module } from '@nestjs/common';
import { DatabaseModule } from './db/database.module';
import { HealthController } from './health.controller';
import { InventoryController } from './inventory/inventory.controller';
import { InventoryService } from './inventory/inventory.service';

@Module({
  imports: [DatabaseModule],
  controllers: [HealthController, InventoryController],
  providers: [InventoryService],
})
export class AppModule {}
