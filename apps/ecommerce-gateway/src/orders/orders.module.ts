import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog/catalog.module';
import { CheckoutController } from './checkout.controller';
import { CheckoutService } from './checkout.service';
import { DrizzleOrderRepository, ORDER_REPOSITORY } from './order.repository';
import { OrdersController } from './orders.controller';

@Module({
  imports: [CatalogModule],
  controllers: [CheckoutController, OrdersController],
  providers: [
    { provide: ORDER_REPOSITORY, useClass: DrizzleOrderRepository },
    CheckoutService,
  ],
  exports: [CheckoutService],
})
export class OrdersModule {}
