import { Global, Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import {
  GRPC_LOADER_OPTIONS,
  INVENTORY_PACKAGE,
  INVENTORY_PROTO,
  PAYMENTS_PACKAGE,
  PAYMENTS_PROTO,
  protoPath,
} from '@ecommerce/contracts';
import { APP_CONFIG, GatewayConfig } from '../config';
import { GRPC_CHANNEL_OPTIONS } from './rpc';
import { INVENTORY_CLIENT, INVENTORY_GRPC, InventoryClient } from './inventory.client';
import { PAYMENTS_CLIENT, PAYMENTS_GRPC, PaymentsClient } from './payments.client';

@Global()
@Module({
  imports: [
    ClientsModule.registerAsync([
      {
        name: INVENTORY_GRPC,
        inject: [APP_CONFIG],
        useFactory: (config: GatewayConfig) => ({
          transport: Transport.GRPC,
          options: {
            package: INVENTORY_PACKAGE,
            protoPath: protoPath(INVENTORY_PROTO),
            url: config.inventoryGrpcUrl,
            loader: GRPC_LOADER_OPTIONS,
            channelOptions: GRPC_CHANNEL_OPTIONS,
          },
        }),
      },
      {
        name: PAYMENTS_GRPC,
        inject: [APP_CONFIG],
        useFactory: (config: GatewayConfig) => ({
          transport: Transport.GRPC,
          options: {
            package: PAYMENTS_PACKAGE,
            protoPath: protoPath(PAYMENTS_PROTO),
            url: config.paymentsGrpcUrl,
            loader: GRPC_LOADER_OPTIONS,
            channelOptions: GRPC_CHANNEL_OPTIONS,
          },
        }),
      },
    ]),
  ],
  providers: [
    { provide: INVENTORY_CLIENT, useClass: InventoryClient },
    { provide: PAYMENTS_CLIENT, useClass: PaymentsClient },
  ],
  exports: [INVENTORY_CLIENT, PAYMENTS_CLIENT],
})
export class GrpcModule {}
