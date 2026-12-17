import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { Controller, Get, Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { describe, expect, it, vi } from 'vitest';
import { ApiExceptionFilter } from '../src/common/api-exception.filter';
import { CatalogController } from '../src/catalog/catalog.controller';
import { CATALOG_REPOSITORY } from '../src/catalog/catalog.repository';
import type { CatalogProduct, CatalogRepository } from '../src/catalog/catalog.repository';
import { CatalogService } from '../src/catalog/catalog.service';
import type { ProductWithStock } from '../src/catalog/catalog.service';
import { INVENTORY_CLIENT } from '../src/grpc/inventory.client';
import { FakeCheckoutMetrics, FakeInventory, GRPC_UNAVAILABLE, PRODUCT_A, PRODUCT_B, PRODUCT_C } from './fakes';

const BACKSLASH = String.fromCharCode(92);
const EDGE_PRODUCTS: CatalogProduct[] = [
  {
    ...PRODUCT_A,
    name: 'Quote ' + String.fromCharCode(34) + ' and ' + BACKSLASH,
    description:
      'line1' + String.fromCharCode(10, 9, 13, 0, 31) + ' café 日本語 🚀 ' + String.fromCharCode(0x2028, 0x2029) +
      ' ' + String.fromCharCode(34) + ' ' + BACKSLASH,
  },
  { ...PRODUCT_B, priceCents: 0, description: 'lone ' + String.fromCharCode(0xd800) + ' surrogate' },
  { ...PRODUCT_C, description: 'missing stock' },
];

@Controller()
class ControlCatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get('/api/products-control')
  async listProducts(): Promise<{ products: ProductWithStock[] }> {
    return { products: await this.catalog.listProductsWithStock() };
  }
}

@Module({})
class CatalogTestModule {}

function makeRepo(products: CatalogProduct[] = [PRODUCT_A, PRODUCT_B, PRODUCT_C]) {
  const listProducts = vi.fn(async () => products);
  const repo: CatalogRepository = {
    listProducts,
    findProductsByIds: vi.fn(async (ids: string[]) => products.filter((product) => ids.includes(product.id))),
  };
  return { repo, listProducts };
}

function testModule(repo: CatalogRepository, inventory: FakeInventory): DynamicModule {
  return {
    module: CatalogTestModule,
    controllers: [CatalogController, ControlCatalogController],
    providers: [
      { provide: CATALOG_REPOSITORY, useValue: repo },
      { provide: INVENTORY_CLIENT, useValue: inventory },
      CatalogService,
    ],
  };
}

async function startCatalogApp(repo: CatalogRepository, inventory: FakeInventory): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const app = await NestFactory.create<NestExpressApplication>(testModule(repo, inventory), { logger: false });
  app.useGlobalFilters(new ApiExceptionFilter(new FakeCheckoutMetrics()));
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { baseUrl: 'http://127.0.0.1:' + port, close: () => app.close() };
}

describe('CatalogController GET /api/products', () => {
  it('serves byte-identical JSON and headers to the object-returning path for edge-case data', async () => {
    const { repo, listProducts } = makeRepo(EDGE_PRODUCTS);
    const inventory = new FakeInventory();
    inventory.getStock.mockResolvedValue({
      items: [
        { product_id: EDGE_PRODUCTS[0].id.toLowerCase(), available: 1, reserved: 1 },
        { product_id: EDGE_PRODUCTS[0].id.toUpperCase(), available: 7, reserved: 2 },
        { product_id: EDGE_PRODUCTS[1].id, available: Number.NaN, reserved: Number.POSITIVE_INFINITY },
        { product_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', available: 9, reserved: 9 },
      ],
    });
    const app = await startCatalogApp(repo, inventory);
    try {
      const [fast, control] = await Promise.all([
        fetch(app.baseUrl + '/api/products'),
        fetch(app.baseUrl + '/api/products-control'),
      ]);
      expect(fast.status).toBe(200);
      expect(control.status).toBe(200);
      const [fastBody, controlBody] = await Promise.all([fast.text(), control.text()]);
      expect(fastBody).toBe(controlBody);
      expect(fast.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(fast.headers.get('content-type')).toBe(control.headers.get('content-type'));
      expect(fast.headers.get('content-length')).toBe(control.headers.get('content-length'));
      expect(fast.headers.get('etag')).toBe(control.headers.get('etag'));
      expect(fast.headers.get('etag')).toBeTruthy();

      const parsed = JSON.parse(fastBody) as { products: { id: string; available: number; reserved: number }[] };
      expect(parsed.products.map((product) => product.id)).toEqual(EDGE_PRODUCTS.map((product) => product.id));
      expect(parsed.products[0]).toMatchObject({ available: 7, reserved: 2 });
      expect(parsed.products[1]).toMatchObject({ available: 0, reserved: 0 });
      expect(parsed.products[2]).toMatchObject({ available: 0, reserved: 0 });
      expect(listProducts).toHaveBeenCalledTimes(1);
      expect(inventory.getStock).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('keeps the 502 INVENTORY_SERVICE_ERROR JSON contract when inventory fails', async () => {
    const { repo, listProducts } = makeRepo();
    const inventory = new FakeInventory();
    inventory.getStock.mockRejectedValueOnce(GRPC_UNAVAILABLE);
    const app = await startCatalogApp(repo, inventory);
    try {
      const failed = await fetch(app.baseUrl + '/api/products');
      expect(failed.status).toBe(502);
      expect(failed.headers.get('content-type')).toBe('application/json; charset=utf-8');
      await expect(failed.json()).resolves.toEqual({
        error: 'INVENTORY_SERVICE_ERROR',
        message: 'Inventory service is unavailable. Please try again shortly.',
      });

      const recovered = await fetch(app.baseUrl + '/api/products');
      expect(recovered.status).toBe(200);
      expect(recovered.headers.get('content-type')).toBe('application/json; charset=utf-8');
      const body = (await recovered.json()) as { products: unknown[] };
      expect(body.products).toHaveLength(3);
      expect(listProducts).toHaveBeenCalledTimes(1);
      expect(inventory.getStock).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('keeps the 500 INTERNAL_ERROR contract when the catalog load fails and retries on the next request', async () => {
    const { repo, listProducts } = makeRepo();
    listProducts.mockRejectedValueOnce(new Error('db down'));
    const inventory = new FakeInventory();
    const app = await startCatalogApp(repo, inventory);
    try {
      const failed = await fetch(app.baseUrl + '/api/products');
      expect(failed.status).toBe(500);
      expect(failed.headers.get('content-type')).toBe('application/json; charset=utf-8');
      await expect(failed.json()).resolves.toEqual({ error: 'INTERNAL_ERROR', message: 'Unexpected error.' });
      expect(inventory.getStock).not.toHaveBeenCalled();

      const recovered = await fetch(app.baseUrl + '/api/products');
      expect(recovered.status).toBe(200);
      expect(listProducts).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });
});
