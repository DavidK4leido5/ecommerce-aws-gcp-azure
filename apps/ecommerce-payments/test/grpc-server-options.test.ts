import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { Transport } from '@nestjs/microservices';
import {
  GRPC_LOADER_OPTIONS,
  GRPC_SERVER_CHANNEL_OPTIONS,
  PAYMENTS_PACKAGE,
  PAYMENTS_PROTO,
  protoPath,
} from '@ecommerce/contracts';

const mocks = vi.hoisted(() => ({
  connectMicroservice: vi.fn(),
  appGet: vi.fn(() => ({ port: 3000, grpcPort: 50051 })),
  startAllMicroservices: vi.fn(async () => undefined),
  listen: vi.fn(async () => undefined),
  enableShutdownHooks: vi.fn(),
}));

vi.mock('@nestjs/core', () => ({
  NestFactory: {
    create: vi.fn(async () => ({
      connectMicroservice: mocks.connectMicroservice,
      get: mocks.appGet,
      startAllMicroservices: mocks.startAllMicroservices,
      listen: mocks.listen,
      enableShutdownHooks: mocks.enableShutdownHooks,
    })),
  },
}));

vi.mock('../src/app.module', () => ({ AppModule: class AppModule {} }));

describe('payments gRPC server configuration', () => {
  it('passes the shared connection-recycling options to the Nest gRPC server', async () => {
    const log = vi.spyOn(Logger, 'log').mockImplementation(() => undefined);
    try {
      await import('../src/main');
      await vi.waitFor(() => expect(mocks.connectMicroservice).toHaveBeenCalledTimes(1));
    } finally {
      log.mockRestore();
    }

    expect(mocks.connectMicroservice).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: Transport.GRPC,
        options: expect.objectContaining({
          url: '0.0.0.0:50051',
          package: PAYMENTS_PACKAGE,
          protoPath: protoPath(PAYMENTS_PROTO),
          loader: GRPC_LOADER_OPTIONS,
          channelOptions: GRPC_SERVER_CHANNEL_OPTIONS,
        }),
      }),
    );
  });
});
