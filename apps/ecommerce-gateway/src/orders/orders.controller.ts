import { Controller, Get, Inject, Param } from '@nestjs/common';
import { ApiError } from '../common/api-error';
import { normalizeUuid } from '../common/uuid';
import { OrderResponse, toOrderResponse } from './order.mapper';
import { ORDER_REPOSITORY, OrderRepository } from './order.repository';

@Controller()
export class OrdersController {
  constructor(@Inject(ORDER_REPOSITORY) private readonly orders: OrderRepository) {}

  /** Missing or blank id (/api/orders or /api/orders/). */
  @Get('/api/orders')
  missingOrderId(): never {
    throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
  }

  @Get('/api/orders/:id')
  async getOrder(@Param('id') id: string): Promise<{ order: OrderResponse }> {
    const orderId = normalizeUuid(id);
    if (!orderId) {
      throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }
    const order = await this.orders.findById(orderId);
    if (!order) {
      throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }
    return { order: toOrderResponse(order) };
  }
}
