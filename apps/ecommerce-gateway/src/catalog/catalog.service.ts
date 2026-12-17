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

interface PreparedProduct {
  readonly id: string;
  readonly idLower: string;
  readonly name: string;
  readonly description: string;
  readonly priceCents: number;
  readonly currency: string;
  /** JSON for the static fields through `"available":`, serialized once at load. */
  readonly jsonPrefix: string;
}

interface PreparedCatalog {
  readonly products: readonly PreparedProduct[];
  /** Reused as the GetStock request array (one id per product, catalog order). */
  readonly productIds: string[];
}

interface StockLookup {
  readonly items: GetStockResponse['items'];
  /** Lowercase product id -> index in items; a duplicate id keeps the last item, like Map.set. */
  readonly indexById: Map<string, number>;
}

function prepareCatalog(catalogProducts: readonly CatalogProduct[]): PreparedCatalog {
  const products = catalogProducts.map((product): PreparedProduct => {
    const staticJson = JSON.stringify({
      id: product.id,
      name: product.name,
      description: product.description,
      priceCents: product.priceCents,
      currency: product.currency,
    });
    return {
      id: product.id,
      idLower: product.id.toLowerCase(),
      name: product.name,
      description: product.description,
      priceCents: product.priceCents,
      currency: product.currency,
      // Static fields keep the exact key order and escaping of JSON.stringify; append stock at request time.
      jsonPrefix: `${staticJson.slice(0, -1)},"available":`,
    };
  });
  return { products, productIds: products.map((product) => product.id) };
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** Same output as JSON.stringify for a finite number; non-finite values already became 0. */
function jsonNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : '0';
}

function indexStock(stock: GetStockResponse): StockLookup {
  const items = stock.items ?? [];
  const indexById = new Map<string, number>();
  for (let index = 0; index < items.length; index += 1) {
    const productId = items[index].product_id;
    if (typeof productId === 'string') {
      indexById.set(productId.toLowerCase(), index);
    }
  }
  return { items, indexById };
}

@Injectable()
export class CatalogService implements CatalogLookup {
  private readonly logger = new Logger(CatalogService.name);
  // ponytail: products are seed-only and immutable at runtime, so the loaded catalog is cached
  // for the process lifetime with no invalidation; restart pods after a catalog change.
  private catalogCache: PreparedCatalog | null = null;
  private catalogLoad: Promise<PreparedCatalog> | null = null;

  constructor(
    @Inject(CATALOG_REPOSITORY) private readonly catalog: CatalogRepository,
    @Inject(INVENTORY_CLIENT) private readonly inventory: InventoryClientApi,
  ) {}

  async findProductsByIds(ids: string[]): Promise<CatalogProduct[]> {
    if (ids.length === 0) return [];
    return this.catalog.findProductsByIds([...new Set(ids)]);
  }

  private loadCatalog(): Promise<PreparedCatalog> {
    if (this.catalogCache) return Promise.resolve(this.catalogCache);
    if (!this.catalogLoad) {
      this.catalogLoad = this.fetchPreparedCatalog().finally(() => {
        this.catalogLoad = null;
      });
    }
    return this.catalogLoad;
  }

  private async fetchPreparedCatalog(): Promise<PreparedCatalog> {
    const prepared = prepareCatalog(await this.catalog.listProducts());
    // An empty catalog is not cached so a later seed is picked up on the next request.
    if (prepared.products.length > 0) this.catalogCache = prepared;
    return prepared;
  }

  private async loadStock(catalog: PreparedCatalog): Promise<StockLookup> {
    let stock: GetStockResponse;
    try {
      stock = await this.inventory.getStock({ product_ids: catalog.productIds });
    } catch (error) {
      this.logger.warn(`inventory GetStock failed: ${formatGrpcError(error)}`);
      throw new ApiError(
        502,
        'INVENTORY_SERVICE_ERROR',
        'Inventory service is unavailable. Please try again shortly.',
      );
    }
    return indexStock(stock);
  }

  async listProductsWithStock(): Promise<ProductWithStock[]> {
    const catalog = this.catalogCache ?? (await this.loadCatalog());
    if (catalog.products.length === 0) return [];
    const stock = await this.loadStock(catalog);
    const products: ProductWithStock[] = [];
    for (const product of catalog.products) {
      const stockIndex = stock.indexById.get(product.idLower);
      const item = stockIndex === undefined ? undefined : stock.items[stockIndex];
      products.push({
        id: product.id,
        name: product.name,
        description: product.description,
        priceCents: product.priceCents,
        currency: product.currency,
        available: finiteOrZero(item?.available ?? 0),
        reserved: finiteOrZero(item?.reserved ?? 0),
      });
    }
    return products;
  }

  /** Pre-serialized `{ products: [...] }` body; byte-identical to JSON.stringify of listProductsWithStock(). */
  async listProductsJson(): Promise<string> {
    const catalog = this.catalogCache ?? (await this.loadCatalog());
    if (catalog.products.length === 0) return '{"products":[]}';
    const stock = await this.loadStock(catalog);
    const parts = new Array<string>(catalog.products.length);
    for (let index = 0; index < catalog.products.length; index += 1) {
      const product = catalog.products[index];
      const stockIndex = stock.indexById.get(product.idLower);
      const item = stockIndex === undefined ? undefined : stock.items[stockIndex];
      const available = jsonNumber(finiteOrZero(item?.available ?? 0));
      const reserved = jsonNumber(finiteOrZero(item?.reserved ?? 0));
      parts[index] = `${product.jsonPrefix}${available},"reserved":${reserved}}`;
    }
    return `{"products":[${parts.join(',')}]}`;
  }
}
