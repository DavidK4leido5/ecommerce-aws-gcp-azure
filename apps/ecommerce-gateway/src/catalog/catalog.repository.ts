import { Inject, Injectable } from '@nestjs/common';
import { asc, inArray } from 'drizzle-orm';
import { DatabaseConnection } from '../db/client';
import { products, ProductRow } from '../db/schema';
import { normalizeUuid } from '../common/uuid';

export interface CatalogProduct {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  currency: string;
  createdAt: Date;
}

export interface CatalogRepository {
  /** Catalog order is deterministic: seed order (created_at), then name and id. */
  listProducts(): Promise<CatalogProduct[]>;
  /** Non-UUID ids are ignored; unknown ids are simply absent from the result. */
  findProductsByIds(ids: string[]): Promise<CatalogProduct[]>;
}

export const CATALOG_REPOSITORY = Symbol('CATALOG_REPOSITORY');

function toCatalogProduct(row: ProductRow): CatalogProduct {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    priceCents: row.priceCents,
    currency: row.currency,
    createdAt: row.createdAt,
  };
}

@Injectable()
export class DrizzleCatalogRepository implements CatalogRepository {
  constructor(@Inject(DatabaseConnection) private readonly database: DatabaseConnection) {}

  async listProducts(): Promise<CatalogProduct[]> {
    const rows = await this.database.db
      .select()
      .from(products)
      .orderBy(asc(products.createdAt), asc(products.name), asc(products.id));
    return rows.map(toCatalogProduct);
  }

  async findProductsByIds(ids: string[]): Promise<CatalogProduct[]> {
    const uuids = [...new Set(ids.map((id) => normalizeUuid(id)).filter((id): id is string => id !== null))];
    if (uuids.length === 0) return [];
    const rows = await this.database.db.select().from(products).where(inArray(products.id, uuids));
    return rows.map(toCatalogProduct);
  }
}
