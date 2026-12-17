import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Transport, type MicroserviceOptions } from '@nestjs/microservices';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  GRPC_LOADER_OPTIONS,
  GRPC_SERVER_CHANNEL_OPTIONS,
  PAYMENTS_PACKAGE,
  PAYMENTS_PROTO,
  protoPath,
} from '@ecommerce/contracts';
import { AppModule } from './app.module';
import { APP_CONFIG, type AppConfig } from './config';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const config = app.get<AppConfig>(APP_CONFIG);

  app.connectMicroservice<MicroserviceOptions>({
    transport: Transport.GRPC,
    options: {
      package: PAYMENTS_PACKAGE,
      protoPath: protoPath(PAYMENTS_PROTO),
      url: `0.0.0.0:${config.grpcPort}`,
      loader: GRPC_LOADER_OPTIONS,
      channelOptions: GRPC_SERVER_CHANNEL_OPTIONS,
    },
  });
  app.enableShutdownHooks();

  await app.startAllMicroservices();
  await app.listen(config.port);

  Logger.log(
    `HTTP listening on port ${config.port}; gRPC listening on 0.0.0.0:${config.grpcPort}`,
    'Bootstrap',
  );
}

bootstrap().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  Logger.error(`Failed to start payments service: ${message}`, stack, 'Bootstrap');
  process.exit(1);
});
