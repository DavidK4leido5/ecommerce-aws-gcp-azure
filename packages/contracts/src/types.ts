export type ReservationStatus = 'reserved' | 'confirmed' | 'released';
export type PaymentStatus = 'pending' | 'succeeded' | 'failed';

export interface StockItem {
  product_id: string;
  available: number;
  reserved: number;
}

export interface GetStockRequest {
  product_ids: string[];
}

export interface GetStockResponse {
  items: StockItem[];
}

export interface ReservationItem {
  product_id: string;
  quantity: number;
}

export interface ReserveStockRequest {
  order_id: string;
  items: ReservationItem[];
}

export interface ConfirmStockRequest {
  reservation_id: string;
}

export interface ReleaseStockRequest {
  reservation_id: string;
}

export interface Reservation {
  id: string;
  order_id: string;
  status: ReservationStatus | string;
  items: ReservationItem[];
  created_at: string;
  updated_at: string;
}

export interface CreatePaymentRequest {
  order_id: string;
  amount_cents: number;
  currency: string;
  idempotency_key: string;
}

export interface GetPaymentRequest {
  order_id: string;
}

export interface Payment {
  id: string;
  order_id: string;
  amount_cents: number;
  currency: string;
  status: PaymentStatus | string;
  provider: string;
  provider_reference: string;
  failure_reason: string;
  created_at: string;
  updated_at: string;
}
