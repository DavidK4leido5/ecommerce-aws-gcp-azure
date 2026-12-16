export type OrderStatus = 'pending_payment' | 'paid' | 'failed';

export interface OrderItemRecord {
  productId: string;
  name: string;
  unitPriceCents: number;
  quantity: number;
}

export interface OrderRecord {
  id: string;
  status: OrderStatus;
  customerEmail: string;
  totalCents: number;
  currency: string;
  idempotencyKey: string | null;
  paymentReference: string | null;
  failureReason: string | null;
  createdAt: Date;
  items: OrderItemRecord[];
}

export interface CreateOrderInput {
  id: string;
  customerEmail: string;
  totalCents: number;
  currency: string;
  idempotencyKey: string | null;
  items: OrderItemRecord[];
}
