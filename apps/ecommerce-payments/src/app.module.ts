import { Module } from '@nestjs/common';
import { APP_CONFIG, loadConfig, type AppConfig } from './config';
import { DatabaseService } from './db/database.service';
import { HealthController } from './health.controller';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { PAYMENT_PROVIDER } from './providers/payment-provider';
import { createPaymentProvider } from './providers/provider.factory';
import { DrizzlePaymentsRepository } from './repositories/drizzle-payments.repository';
import { PAYMENTS_REPOSITORY } from './repositories/payments.repository';

@Module({
  controllers: [HealthController, PaymentsController],
  providers: [
    { provide: APP_CONFIG, useFactory: () => loadConfig() },
    DatabaseService,
    {
      provide: PAYMENTS_REPOSITORY,
      inject: [DatabaseService],
      useFactory: (database: DatabaseService) => new DrizzlePaymentsRepository(database.db),
    },
    {
      provide: PAYMENT_PROVIDER,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => createPaymentProvider(config),
    },
    PaymentsService,
  ],
})
export class AppModule {}
