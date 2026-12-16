import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { catalogSeed } from '../src/catalog';
import { INVENTORY_PROTO, PAYMENTS_PROTO, protoPath } from '../src/grpc';

describe('ecommerce contracts', () => {
  it('ships the proto files at the paths the services load', () => {
    expect(existsSync(protoPath(INVENTORY_PROTO))).toBe(true);
    expect(existsSync(protoPath(PAYMENTS_PROTO))).toBe(true);
  });

  it('defines a valid demo catalog with unique ids and positive values', () => {
    expect(catalogSeed.length).toBeGreaterThanOrEqual(8);
    expect(new Set(catalogSeed.map((product) => product.id)).size).toBe(catalogSeed.length);
    for (const product of catalogSeed) {
      expect(product.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(product.priceCents).toBeGreaterThan(0);
      expect(product.initialStock).toBeGreaterThanOrEqual(0);
      expect(product.currency).toMatch(/^[A-Z]{3}$/);
    }
  });
});
