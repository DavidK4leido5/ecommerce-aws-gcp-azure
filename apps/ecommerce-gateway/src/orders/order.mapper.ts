import { OrderRecord, OrderStatus } from './order.types';

/** Public order shape returned by checkout and GET /api/orders/:id. */
export interface OrderResponse {
  id: string;
  status: OrderStatus;
  customerEmail: string;
  totalCents: number;
  currency: string;
  items: { productId: string; name: string; unitPriceCents: number; quantity: number }[];
  paymentReference: string | null;
  failureReason: string | null;
  createdAt: string;
}

export function toOrderResponse(order: OrderRecord): OrderResponse {
  return {
    id: order.id,
    status: order.status,
    customerEmail: order.customerEmail,
    totalCents: order.totalCents,
    currency: order.currency,
    items: order.items.map((item) => ({
      productId: item.productId,
      name: item.name,
      unitPriceCents: item.unitPriceCents,
      quantity: item.quantity,
    })),
    paymentReference: order.paymentReference,
    failureReason: order.failureReason,
    createdAt: order.createdAt.toISOString(),
  };
}
