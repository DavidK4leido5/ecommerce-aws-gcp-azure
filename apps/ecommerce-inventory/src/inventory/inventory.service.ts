import { Inject, Injectable } from '@nestjs/common';
import { status as grpcStatus } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import type {
  ConfirmStockRequest,
  GetStockRequest,
  GetStockResponse,
  ReleaseStockRequest,
  Reservation,
  ReservationItem,
  ReserveStockRequest,
} from '@ecommerce/contracts';
import {
  INVENTORY_REPOSITORY,
  type InventoryRepository,
  type StockTransitionResult,
} from './inventory.repository';
import { isUuid } from './uuid';

function invalidArgument(message: string): RpcException {
  return new RpcException({ code: grpcStatus.INVALID_ARGUMENT, message });
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalidArgument(`${field} must be a non-empty string`);
  }
  return value;
}

@Injectable()
export class InventoryService {
  constructor(
    @Inject(INVENTORY_REPOSITORY)
    private readonly repository: InventoryRepository,
  ) {}

  async getStock(request: GetStockRequest): Promise<GetStockResponse> {
    const rawProductIds: unknown = request?.product_ids;
    if (!Array.isArray(rawProductIds)) {
      throw invalidArgument('product_ids must be an array of non-empty strings');
    }

    const productIds: string[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < rawProductIds.length; index += 1) {
      const productId = requireNonEmptyString(rawProductIds[index], `product_ids[${index}]`);
      if (!seen.has(productId)) {
        seen.add(productId);
        productIds.push(productId);
      }
    }
    if (productIds.length === 0) return { items: [] };

    const rows = await this.repository.getStock(productIds);
    const rowsById = new Map(rows.map((row) => [row.product_id.toLowerCase(), row]));
    return {
      items: productIds.map((productId) => {
        const row = rowsById.get(productId.toLowerCase());
        return {
          product_id: productId,
          available: row?.available ?? 0,
          reserved: row?.reserved ?? 0,
        };
      }),
    };
  }

  async reserveStock(request: ReserveStockRequest): Promise<Reservation> {
    const orderId = requireNonEmptyString(request?.order_id, 'order_id');
    if (!isUuid(orderId)) {
      throw invalidArgument('order_id must be a valid UUID');
    }

    const rawItems: unknown = request?.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw invalidArgument('items must contain at least one item');
    }

    const items: ReservationItem[] = [];
    const seenProductIds = new Set<string>();
    for (let index = 0; index < rawItems.length; index += 1) {
      const rawItem: unknown = rawItems[index];
      if (rawItem === null || typeof rawItem !== 'object') {
        throw invalidArgument(`items[${index}] must be an object with product_id and quantity`);
      }
      const item = rawItem as { product_id?: unknown; quantity?: unknown };
      const productId = requireNonEmptyString(item.product_id, `items[${index}].product_id`);
      const { quantity } = item;
      if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0) {
        throw invalidArgument(`items[${index}].quantity must be an integer greater than 0`);
      }
      // UUIDs compare case-insensitively in Postgres, so treat two casings of one id as a duplicate.
      const normalizedProductId = productId.toLowerCase();
      if (seenProductIds.has(normalizedProductId)) {
        throw invalidArgument(`items contains duplicate product_id ${productId}`);
      }
      seenProductIds.add(normalizedProductId);
      items.push({ product_id: productId, quantity });
    }

    const result = await this.repository.reserveStock({ order_id: orderId, items });
    if (result.kind === 'insufficient_stock') {
      throw new RpcException({
        code: grpcStatus.FAILED_PRECONDITION,
        message: `INSUFFICIENT_STOCK: product ${result.product_id} has ${result.available} available, requested ${result.requested}`,
      });
    }
    return result.reservation;
  }

  async confirmStock(request: ConfirmStockRequest): Promise<Reservation> {
    const reservationId = requireNonEmptyString(request?.reservation_id, 'reservation_id');
    const result = await this.repository.confirmStock(reservationId);
    return this.resolveTransition(result, reservationId, 'confirmed');
  }

  async releaseStock(request: ReleaseStockRequest): Promise<Reservation> {
    const reservationId = requireNonEmptyString(request?.reservation_id, 'reservation_id');
    const result = await this.repository.releaseStock(reservationId);
    return this.resolveTransition(result, reservationId, 'released');
  }

  private resolveTransition(
    result: StockTransitionResult,
    reservationId: string,
    action: 'confirmed' | 'released',
  ): Reservation {
    if (result.kind === 'not_found') {
      throw new RpcException({
        code: grpcStatus.NOT_FOUND,
        message: `Reservation ${reservationId} not found`,
      });
    }
    if (result.kind === 'invalid_state') {
      throw new RpcException({
        code: grpcStatus.FAILED_PRECONDITION,
        message: `Reservation ${reservationId} cannot be ${action} because it is already ${result.status}`,
      });
    }
    return result.reservation;
  }
}
