import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ApiExceptionFilter } from './common/api-exception.filter';
import { CatalogModule } from './catalog/catalog.module';
import { ConfigModule } from './config.module';
import { DatabaseModule } from './db/database.module';
import { GrpcModule } from './grpc/grpc.module';
import { HealthController } from './health.controller';
import { MetricsModule } from './metrics/metrics.module';
import { OrdersModule } from './orders/orders.module';
import { OpsModule } from './ops/ops.module';

@Module({
  imports: [ConfigModule, DatabaseModule, GrpcModule, MetricsModule, CatalogModule, OrdersModule, OpsModule],
  controllers: [HealthController],
  providers: [{ provide: APP_FILTER, useClass: ApiExceptionFilter }],
})
export class AppModule {}
