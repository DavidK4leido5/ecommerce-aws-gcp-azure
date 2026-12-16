import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ClientGrpc } from '@nestjs/microservices';
import { Observable } from 'rxjs';
import {
  ConfirmStockRequest,
  GetStockRequest,
  GetStockResponse,
  ReleaseStockRequest,
  Reservation,
  ReserveStockRequest,
} from '@ecommerce/contracts';
import { unaryCall } from './rpc';

export const INVENTORY_GRPC = 'INVENTORY_GRPC';
export const INVENTORY_CLIENT = Symbol('INVENTORY_CLIENT');

/** gRPC service shape; keepCase keeps every field snake_case. */
export interface InventoryGrpcService {
  GetStock(request: GetStockRequest): Observable<GetStockResponse>;
  ReserveStock(request: ReserveStockRequest): Observable<Reservation>;
  ConfirmStock(request: ConfirmStockRequest): Observable<Reservation>;
  ReleaseStock(request: ReleaseStockRequest): Observable<Reservation>;
}

export interface InventoryClientApi {
  getStock(request: GetStockRequest): Promise<GetStockResponse>;
  reserveStock(request: ReserveStockRequest): Promise<Reservation>;
  confirmStock(request: ConfirmStockRequest): Promise<Reservation>;
  releaseStock(request: ReleaseStockRequest): Promise<Reservation>;
}

@Injectable()
export class InventoryClient implements InventoryClientApi, OnModuleDestroy {
  private service: InventoryGrpcService | null = null;

  constructor(@Inject(INVENTORY_GRPC) private readonly client: ClientGrpc) {}

  private getService(): InventoryGrpcService {
    if (!this.service) {
      this.service = this.client.getService<InventoryGrpcService>('Inventory');
    }
    return this.service;
  }

  async getStock(request: GetStockRequest): Promise<GetStockResponse> {
    const response = await unaryCall(this.getService().GetStock({ product_ids: [...request.product_ids] }));
    return { items: response?.items ?? [] };
  }

  reserveStock(request: ReserveStockRequest): Promise<Reservation> {
    return unaryCall(
      this.getService().ReserveStock({
        order_id: request.order_id,
        items: request.items.map((item) => ({ product_id: item.product_id, quantity: item.quantity })),
      }),
    );
  }

  confirmStock(request: ConfirmStockRequest): Promise<Reservation> {
    return unaryCall(this.getService().ConfirmStock({ reservation_id: request.reservation_id }));
  }

  releaseStock(request: ReleaseStockRequest): Promise<Reservation> {
    return unaryCall(this.getService().ReleaseStock({ reservation_id: request.reservation_id }));
  }

  onModuleDestroy(): void {
    (this.client as unknown as { close?: () => void }).close?.();
  }
}
