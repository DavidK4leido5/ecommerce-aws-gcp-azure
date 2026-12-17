import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Transport, type MicroserviceOptions } from '@nestjs/microservices';
import {
  GRPC_LOADER_OPTIONS,
  GRPC_SERVER_CHANNEL_OPTIONS,
  INVENTORY_PACKAGE,
  INVENTORY_PROTO,
  protoPath,
} from '@ecommerce/contracts';
import { AppModule } from './app.module';
import { getDatabaseUrl } from './db/pool';

const DEFAULT_PORT = 3000;
const DEFAULT_GRPC_PORT = 50051;

function parsePort(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535 (received "${raw}")`);
  }
  return port;
}

async function bootstrap(): Promise<void> {
  // Fail before Nest starts so a missing DATABASE_URL produces one clear line, not a DI stack.
  getDatabaseUrl();
  const port = parsePort(process.env.PORT, DEFAULT_PORT, 'PORT');
  const grpcPort = parsePort(process.env.GRPC_PORT, DEFAULT_GRPC_PORT, 'GRPC_PORT');

  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.connectMicroservice<MicroserviceOptions>({
    transport: Transport.GRPC,
    options: {
      url: `0.0.0.0:${grpcPort}`,
      package: INVENTORY_PACKAGE,
      protoPath: protoPath(INVENTORY_PROTO),
      loader: GRPC_LOADER_OPTIONS,
      channelOptions: GRPC_SERVER_CHANNEL_OPTIONS,
    },
  });

  await app.startAllMicroservices();
  await app.listen(port, '0.0.0.0');
  app.enableShutdownHooks();

  console.log(`[inventory] HTTP listening on 0.0.0.0:${port} (/healthz, /metrics)`);
  console.log(`[inventory] gRPC listening on 0.0.0.0:${grpcPort} (package ${INVENTORY_PACKAGE})`);
}

bootstrap().catch((error: unknown) => {
  console.error(
    '[inventory] failed to start:',
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
