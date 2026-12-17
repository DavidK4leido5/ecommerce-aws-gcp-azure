import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { createAccessLogMiddleware } from './access-log.middleware';
import { KUBE_API, HttpKubeApi } from './kube-client';
import { OpsController } from './ops.controller';
import { OpsService } from './ops.service';

@Module({
  controllers: [OpsController],
  providers: [{ provide: KUBE_API, useFactory: () => new HttpKubeApi() }, OpsService],
})
export class OpsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(createAccessLogMiddleware()).forRoutes('*');
  }
}
