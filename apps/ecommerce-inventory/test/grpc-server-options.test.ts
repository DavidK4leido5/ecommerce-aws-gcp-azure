import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Transport } from '@nestjs/microservices';
import {
  GRPC_LOADER_OPTIONS,
  GRPC_SERVER_CHANNEL_OPTIONS,
  INVENTORY_PACKAGE,
  INVENTORY_PROTO,
  protoPath,
} from '@ecommerce/contracts';

const mocks = vi.hoisted(() => ({
  connectMicroservice: vi.fn(),
  startAllMicroservices: vi.fn(async () => undefined),
  listen: vi.fn(async () => undefined),
  enableShutdownHooks: vi.fn(),
}));

vi.mock('@nestjs/core', () => ({
  NestFactory: {
    create: vi.fn(async () => ({
      connectMicroservice: mocks.connectMicroservice,
      startAllMicroservices: mocks.startAllMicroservices,
      listen: mocks.listen,
      enableShutdownHooks: mocks.enableShutdownHooks,
    })),
  },
}));

vi.mock('../src/app.module', () => ({ AppModule: class AppModule {} }));
vi.mock('../src/db/pool', () => ({ getDatabaseUrl: () => 'postgres://localhost/inventory_test' }));

describe('inventory gRPC server configuration', () => {
  it('passes the shared connection-recycling options to the Nest gRPC server', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.stubEnv('PORT', '3000');
    vi.stubEnv('GRPC_PORT', '50051');
    try {
      await import('../src/main');
      await vi.waitFor(() => expect(mocks.connectMicroservice).toHaveBeenCalledTimes(1));
    } finally {
      vi.unstubAllEnvs();
      log.mockRestore();
    }

    expect(mocks.connectMicroservice).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: Transport.GRPC,
        options: expect.objectContaining({
          url: '0.0.0.0:50051',
          package: INVENTORY_PACKAGE,
          protoPath: protoPath(INVENTORY_PROTO),
          loader: GRPC_LOADER_OPTIONS,
          channelOptions: GRPC_SERVER_CHANNEL_OPTIONS,
        }),
      }),
    );
  });
});
