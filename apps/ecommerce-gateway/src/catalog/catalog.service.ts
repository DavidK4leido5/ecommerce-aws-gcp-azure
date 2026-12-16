import { Inject, Injectable, Logger } from '@nestjs/common';
import { GetStockResponse } from '@ecommerce/contracts';
import { ApiError } from '../common/api-error';
import { formatGrpcError } from '../grpc/grpc-errors';
import { INVENTORY_CLIENT, InventoryClientApi } from '../grpc/inventory.client';
import { CATALOG_REPOSITORY, CatalogProduct, CatalogRepository } from './catalog.repository';

export const CATALOG_LOOKUP = Symbol('CATALOG_LOOKUP');

/** Product lookup used by checkout; faked in unit tests. */
export interface CatalogLookup {
  findProductsByIds(ids: string[]): Promise<CatalogProduct[]>;
}

export interface ProductWithStock {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  currency: string;
  available: number;
  reserved: number;
}

@Injectable()
export class CatalogService implements CatalogLookup {
  private readonly logger = new Logger(CatalogService.name);

  constructor(
    @Inject(CATALOG_REPOSITORY) private readonly catalog: CatalogRepository,
    @Inject(INVENTORY_CLIENT) private readonly inventory: InventoryClientApi,
  ) {}

  async findProductsByIds(ids: string[]): Promise<CatalogProduct[]> {
    if (ids.length === 0) return [];
    return this.catalog.findProductsByIds([...new Set(ids)]);
  }

  async listProductsWithStock(): Promise<ProductWithStock[]> {
    const catalogProducts = await this.catalog.listProducts();
    if (catalogProducts.length === 0) return [];

    let stock: GetStockResponse;
    try {
      stock = await this.inventory.getStock({ product_ids: catalogProducts.map((product) => product.id) });
    } catch (error) {
      this.logger.warn(`inventory GetStock failed: ${formatGrpcError(error)}`);
      throw new ApiError(
        502,
        'INVENTORY_SERVICE_ERROR',
        'Inventory service is unavailable. Please try again shortly.',
      );
    }

    const stockById = new Map<string, { available: number; reserved: number }>();
    for (const item of stock.items ?? []) {
      if (typeof item.product_id === 'string') {
        stockById.set(item.product_id.toLowerCase(), {
          available: Number.isFinite(item.available) ? item.available : 0,
          reserved: Number.isFinite(item.reserved) ? item.reserved : 0,
        });
      }
    }

    return catalogProducts.map((product) => {
      const item = stockById.get(product.id.toLowerCase());
      return {
        id: product.id,
        name: product.name,
        description: product.description,
        priceCents: product.priceCents,
        currency: product.currency,
        available: item?.available ?? 0,
        reserved: item?.reserved ?? 0,
      };
    });
  }
}
