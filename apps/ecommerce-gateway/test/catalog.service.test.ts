import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/common/api-error';
import { CatalogRepository } from '../src/catalog/catalog.repository';
import { CatalogService } from '../src/catalog/catalog.service';
import { GRPC_UNAVAILABLE, PRODUCT_A, PRODUCT_B, PRODUCT_C } from './fakes';
import { FakeInventory } from './fakes';

function makeRepo(products = [PRODUCT_A, PRODUCT_B, PRODUCT_C]) {
  const repo: CatalogRepository = {
    listProducts: vi.fn(async () => products),
    findProductsByIds: vi.fn(async (ids: string[]) => products.filter((product) => ids.includes(product.id))),
  };
  return repo;
}

describe('CatalogService', () => {
  it('merges catalog products with inventory stock, defaulting missing stock to zero', async () => {
    const repo = makeRepo();
    const inventory = new FakeInventory();
    inventory.getStock.mockResolvedValueOnce({
      items: [
        { product_id: PRODUCT_A.id, available: 7, reserved: 2 },
        { product_id: PRODUCT_B.id.toUpperCase(), available: 0, reserved: 4 },
        { product_id: '99999999-9999-4999-8999-999999999999', available: 99, reserved: 0 },
      ],
    });
    const service = new CatalogService(repo, inventory);

    const products = await service.listProductsWithStock();

    expect(products).toEqual([
      { id: PRODUCT_A.id, name: PRODUCT_A.name, description: PRODUCT_A.description, priceCents: 8900, currency: 'USD', available: 7, reserved: 2 },
      { id: PRODUCT_B.id, name: PRODUCT_B.name, description: PRODUCT_B.description, priceCents: 12900, currency: 'USD', available: 0, reserved: 4 },
      { id: PRODUCT_C.id, name: PRODUCT_C.name, description: PRODUCT_C.description, priceCents: 4200, currency: 'USD', available: 0, reserved: 0 },
    ]);
    expect(inventory.getStock).toHaveBeenCalledTimes(1);
    expect(inventory.getStock).toHaveBeenCalledWith({ product_ids: [PRODUCT_A.id, PRODUCT_B.id, PRODUCT_C.id] });
    expect(repo.listProducts).toHaveBeenCalledTimes(1);
  });

  it('keeps the repository order and does not expose created_at', async () => {
    const repo = makeRepo([PRODUCT_C, PRODUCT_A, PRODUCT_B]);
    const inventory = new FakeInventory();
    const service = new CatalogService(repo, inventory);
    const products = await service.listProductsWithStock();
    expect(products.map((product) => product.id)).toEqual([PRODUCT_C.id, PRODUCT_A.id, PRODUCT_B.id]);
    expect(Object.keys(products[0]).sort()).toEqual([
      'available', 'currency', 'description', 'id', 'name', 'priceCents', 'reserved',
    ]);
  });

  it('returns an empty list without calling inventory when the catalog is empty', async () => {
    const inventory = new FakeInventory();
    const service = new CatalogService(makeRepo([]), inventory);
    await expect(service.listProductsWithStock()).resolves.toEqual([]);
    expect(inventory.getStock).not.toHaveBeenCalled();
  });

  it('treats an empty stock response as zero availability', async () => {
    const inventory = new FakeInventory();
    inventory.getStock.mockResolvedValueOnce({ items: [] });
    const service = new CatalogService(makeRepo([PRODUCT_A]), inventory);
    await expect(service.listProductsWithStock()).resolves.toEqual([
      expect.objectContaining({ id: PRODUCT_A.id, available: 0, reserved: 0 }),
    ]);
  });

  it('maps inventory gRPC failures to a 502 INVENTORY_SERVICE_ERROR ApiError', async () => {
    const inventory = new FakeInventory();
    inventory.getStock.mockRejectedValueOnce(GRPC_UNAVAILABLE);
    const service = new CatalogService(makeRepo(), inventory);

    const error = await service.listProductsWithStock().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).getStatus()).toBe(502);
    expect((error as ApiError).getResponse()).toEqual({
      error: 'INVENTORY_SERVICE_ERROR',
      message: 'Inventory service is unavailable. Please try again shortly.',
    });
  });

  it('propagates catalog DB errors untouched so the filter returns 500', async () => {
    const repo = makeRepo();
    (repo.listProducts as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('db down'));
    const inventory = new FakeInventory();
    const service = new CatalogService(repo, inventory);
    await expect(service.listProductsWithStock()).rejects.toThrow('db down');
    expect(inventory.getStock).not.toHaveBeenCalled();
  });

  it('findProductsByIds deduplicates ids and skips the repository for empty input', async () => {
    const repo = makeRepo();
    const service = new CatalogService(repo, new FakeInventory());
    await expect(service.findProductsByIds([])).resolves.toEqual([]);
    expect(repo.findProductsByIds).not.toHaveBeenCalled();

    const found = await service.findProductsByIds([PRODUCT_A.id, PRODUCT_B.id, PRODUCT_A.id]);
    expect(found.map((product) => product.id)).toEqual([PRODUCT_A.id, PRODUCT_B.id]);
    expect(repo.findProductsByIds).toHaveBeenCalledWith([PRODUCT_A.id, PRODUCT_B.id]);
  });
});
