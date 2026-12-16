import 'reflect-metadata';
import type { Server } from 'node:http';
import path from 'node:path';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { loadConfig } from './config';
import { buildCorsOptions } from './cors';
import { configureHttpServerTimeouts } from './http-server';
import { createHttpMetricsMiddleware } from './metrics/http-metrics.middleware';
import { MetricsService } from './metrics/metrics.service';

async function bootstrap(): Promise<void> {
  // Validates DATABASE_URL/PORT before Nest starts, so misconfiguration fails fast and clearly.
  const config = loadConfig();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  app.enableShutdownHooks();

  // Register metrics before static assets so every request (including /, assets, 404s) is counted.
  app.use(createHttpMetricsMiddleware(app.get(MetricsService)));
  // Cross-origin browser access is opt-in: only enable CORS when CORS_ORIGINS lists allowed origins.
  // Empty/unset keeps the gateway same-origin only, so the storefront served from / is unaffected.
  const corsOptions = buildCorsOptions(config.corsOrigins);
  if (corsOptions) {
    app.enableCors(corsOptions);
  }
  app.useStaticAssets(path.resolve(__dirname, '..', 'public'));

  await app.listen(config.port, '0.0.0.0');
  // Keep idle sockets open longer than NGF's upstream keepalive so NGF does not see resets.
  configureHttpServerTimeouts(app.getHttpServer() as Server);
  new Logger('Bootstrap').log(
    `Gateway listening on http://0.0.0.0:${config.port} (inventory=${config.inventoryGrpcUrl}, payments=${config.paymentsGrpcUrl}, cors=${config.corsOrigins.length > 0 ? config.corsOrigins.join(',') : 'same-origin only'})`,
  );
}

bootstrap().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[gateway] failed to start: ${message}`);
  process.exit(1);
});
