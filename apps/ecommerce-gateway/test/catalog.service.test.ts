import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { GetStockResponse } from '@ecommerce/contracts';
import { ApiError } from '../src/common/api-error';
import { CatalogProduct, CatalogRepository } from '../src/catalog/catalog.repository';
import { CatalogService } from '../src/catalog/catalog.service';
import { GRPC_UNAVAILABLE, PRODUCT_A, PRODUCT_B, PRODUCT_C } from './fakes';
import { FakeInventory } from './fakes';

const BACKSLASH = String.fromCharCode(92);
const QUOTE = String.fromCharCode(34);
const SINGLE_QUOTE = String.fromCharCode(39);
const CONTROLS = String.fromCharCode(0, 8, 9, 10, 12, 13, 31);
const EDGE_DESCRIPTION = [
  "quotes " + QUOTE + "quoted" + QUOTE + " and " + SINGLE_QUOTE + "single" + SINGLE_QUOTE + " backslash " + BACKSLASH,
  "controls [" + CONTROLS + "]",
  "unicode café 日本語 🚀" + String.fromCharCode(0x2028, 0x2029),
  "lone " + String.fromCharCode(0xd800) + " surrogate",
  "</script> & <tag>",
].join(" ");

const EDGE_PRODUCTS: CatalogProduct[] = [
  {
    id: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAA1",
    name: "name " + QUOTE + "quoted" + QUOTE + " and " + SINGLE_QUOTE + "single" + SINGLE_QUOTE + " " + BACKSLASH,
    description: EDGE_DESCRIPTION,
    priceCents: 0,
    currency: "USD",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  },
  {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
    name: "Unicode café 日本語 🚀",
    description: "</script> & <tag> " + String.fromCharCode(0x2028, 0x2029),
    priceCents: -7,
    currency: "EUR",
    createdAt: new Date("2026-01-01T00:00:01.000Z"),
  },
  {
    id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc3",
    name: "",
    description: "",
    priceCents: 2147483647,
    currency: "USD",
    createdAt: new Date("2026-01-01T00:00:02.000Z"),
  },
  {
    id: "dddddddd-dddd-4ddd-8ddd-ddddddddddd4",
    name: "Missing stock item",
    description: "no inventory row",
    priceCents: 1,
    currency: "USD",
    createdAt: new Date("2026-01-01T00:00:03.000Z"),
  },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

  it('caches the catalog after the first load while still calling inventory on every request', async () => {
    const repo = makeRepo();
    const inventory = new FakeInventory();
    const service = new CatalogService(repo, inventory);

    const first = await service.listProductsWithStock();
    const firstJson = await service.listProductsJson();
    const second = await service.listProductsWithStock();
    const secondJson = await service.listProductsJson();

    expect(repo.listProducts).toHaveBeenCalledTimes(1);
    expect(inventory.getStock).toHaveBeenCalledTimes(4);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(second[0]).not.toBe(first[0]);
    expect(firstJson).toBe(JSON.stringify({ products: first }));
    expect(secondJson).toBe(firstJson);
    const requestIds = inventory.getStock.mock.calls.map(([request]) => request.product_ids);
    expect(requestIds).toHaveLength(4);
    expect(requestIds.every((ids) => ids === requestIds[0])).toBe(true);
    expect(requestIds[0]).toEqual([PRODUCT_A.id, PRODUCT_B.id, PRODUCT_C.id]);
  });

  it('dedupes concurrent cold catalog loads and still calls inventory for each request', async () => {
    const gate = deferred<CatalogProduct[]>();
    const repo = makeRepo();
    (repo.listProducts as ReturnType<typeof vi.fn>).mockImplementationOnce(() => gate.promise);
    const inventory = new FakeInventory();
    const service = new CatalogService(repo, inventory);

    const pending = Promise.all([
      service.listProductsWithStock(),
      service.listProductsJson(),
      service.listProductsWithStock(),
    ]);
    expect(repo.listProducts).toHaveBeenCalledTimes(1);
    gate.resolve([PRODUCT_A, PRODUCT_B]);
    const [first, json, second] = await pending;

    expect(repo.listProducts).toHaveBeenCalledTimes(1);
    expect(inventory.getStock).toHaveBeenCalledTimes(3);
    expect(first).toEqual(second);
    expect(json).toBe(JSON.stringify({ products: first }));
    for (const [request] of inventory.getStock.mock.calls) {
      expect(request).toEqual({ product_ids: [PRODUCT_A.id, PRODUCT_B.id] });
    }
  });

  it('does not cache a failed load: concurrent callers share the rejection and the next request retries', async () => {
    const gate = deferred<CatalogProduct[]>();
    const repo = makeRepo();
    (repo.listProducts as ReturnType<typeof vi.fn>).mockImplementationOnce(() => gate.promise);
    const inventory = new FakeInventory();
    const service = new CatalogService(repo, inventory);

    const first = service.listProductsWithStock();
    const second = service.listProductsJson();
    expect(repo.listProducts).toHaveBeenCalledTimes(1);
    const settled = Promise.allSettled([first, second]);
    gate.reject(new Error('db down'));
    expect((await settled).map((result) => result.status)).toEqual(['rejected', 'rejected']);

    expect(inventory.getStock).not.toHaveBeenCalled();
    const json = await service.listProductsJson();
    expect(repo.listProducts).toHaveBeenCalledTimes(2);
    expect(inventory.getStock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(json).products).toHaveLength(3);
  });

  it('does not cache an empty catalog and picks up a later seed', async () => {
    const repo = makeRepo([]);
    const inventory = new FakeInventory();
    const service = new CatalogService(repo, inventory);

    await expect(service.listProductsWithStock()).resolves.toEqual([]);
    await expect(service.listProductsJson()).resolves.toBe('{"products":[]}');
    expect(repo.listProducts).toHaveBeenCalledTimes(2);
    expect(inventory.getStock).not.toHaveBeenCalled();

    (repo.listProducts as ReturnType<typeof vi.fn>).mockResolvedValueOnce([PRODUCT_A]);
    const json = await service.listProductsJson();
    expect(repo.listProducts).toHaveBeenCalledTimes(3);
    expect(inventory.getStock).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(json) as { products: { id: string; available: number }[] };
    expect(parsed.products).toHaveLength(1);
    expect(parsed.products[0]).toMatchObject({ id: PRODUCT_A.id, available: 5 });

    await service.listProductsWithStock();
    expect(repo.listProducts).toHaveBeenCalledTimes(3);
    expect(inventory.getStock).toHaveBeenCalledTimes(2);
  });

  it('maps inventory failures to a 502 ApiError on the pre-serialized path, then reuses the cached catalog for retry', async () => {
    const repo = makeRepo();
    const inventory = new FakeInventory();
    inventory.getStock.mockRejectedValueOnce(GRPC_UNAVAILABLE);
    const service = new CatalogService(repo, inventory);

    const error = await service.listProductsJson().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).getStatus()).toBe(502);
    expect((error as ApiError).getResponse()).toEqual({
      error: 'INVENTORY_SERVICE_ERROR',
      message: 'Inventory service is unavailable. Please try again shortly.',
    });

    const json = await service.listProductsJson();
    expect(repo.listProducts).toHaveBeenCalledTimes(1);
    expect(inventory.getStock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(json).products).toHaveLength(3);
  });

  it('produces JSON byte-identical to JSON.stringify for escaping, unicode, missing, extra, duplicate, and non-finite stock', async () => {
    const inventory = new FakeInventory();
    const edgeStock: GetStockResponse = {
      items: [
        { product_id: EDGE_PRODUCTS[0].id.toLowerCase(), available: 1, reserved: 1 },
        { product_id: EDGE_PRODUCTS[0].id.toUpperCase(), available: 9, reserved: 3 },
        { product_id: EDGE_PRODUCTS[1].id.toUpperCase(), available: Number.NaN, reserved: Number.POSITIVE_INFINITY },
        { product_id: EDGE_PRODUCTS[2].id, available: 2147483647, reserved: Number.NEGATIVE_INFINITY },
        { product_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', available: 99, reserved: 99 },
        { product_id: 42 as unknown as string, available: 5, reserved: 5 },
      ],
    };
    inventory.getStock.mockResolvedValue(edgeStock);
    const service = new CatalogService(makeRepo(EDGE_PRODUCTS), inventory);

    const products = await service.listProductsWithStock();
    const json = await service.listProductsJson();

    expect(products.map((product) => product.id)).toEqual(EDGE_PRODUCTS.map((product) => product.id));
    expect(products.map((product) => [product.available, product.reserved])).toEqual([
      [9, 3],
      [0, 0],
      [2147483647, 0],
      [0, 0],
    ]);
    expect(products[0].name).toContain(QUOTE);
    expect(products[0].description).toBe(EDGE_DESCRIPTION);
    expect(json).toBe(JSON.stringify({ products }));
    expect(JSON.parse(json)).toEqual(JSON.parse(JSON.stringify({ products })));
    expect(JSON.parse(json).products[0].description).toBe(EDGE_DESCRIPTION);
    expect(inventory.getStock).toHaveBeenCalledWith({ product_ids: EDGE_PRODUCTS.map((product) => product.id) });
  });

  it('serializes negative zero stock the same way JSON.stringify does', async () => {
    const inventory = new FakeInventory();
    inventory.getStock.mockResolvedValue({ items: [{ product_id: PRODUCT_A.id, available: -0, reserved: -0 }] });
    const service = new CatalogService(makeRepo([PRODUCT_A]), inventory);
    const products = await service.listProductsWithStock();
    expect(Object.is(products[0].available, -0)).toBe(true);
    expect(await service.listProductsJson()).toBe(JSON.stringify({ products }));
  });

  it('returns fresh product objects and never mutates cached catalog data', async () => {
    const repo = makeRepo();
    const inventory = new FakeInventory();
    const service = new CatalogService(repo, inventory);

    const first = await service.listProductsWithStock();
    const snapshot = JSON.stringify({ products: first });
    first[0].name = 'mutated';
    first[0].available = 123;
    first.push({ ...first[0] });

    const second = await service.listProductsWithStock();
    const json = await service.listProductsJson();
    expect(JSON.stringify({ products: second })).toBe(snapshot);
    expect(json).toBe(snapshot);
    expect(second[0]).not.toBe(first[0]);
    expect(repo.listProducts).toHaveBeenCalledTimes(1);
    expect(inventory.getStock).toHaveBeenCalledTimes(3);
  });
});
