import { Global, Module } from '@nestjs/common';
import { CHECKOUT_METRICS } from './metrics.types';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';

@Global()
@Module({
  controllers: [MetricsController],
  providers: [MetricsService, { provide: CHECKOUT_METRICS, useExisting: MetricsService }],
  exports: [MetricsService, CHECKOUT_METRICS],
})
export class MetricsModule {}
