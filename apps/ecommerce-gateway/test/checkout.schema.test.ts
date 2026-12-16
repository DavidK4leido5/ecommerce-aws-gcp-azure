import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CUSTOMER_EMAIL,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  parseCheckoutRequest,
} from '../src/orders/checkout.schema';
import { PRODUCT_A, PRODUCT_B, PRODUCT_C } from './fakes';

function parseOk(body: unknown) {
  const result = parseCheckoutRequest(body);
  if (!result.ok) throw new Error(`expected valid request, got: ${result.message}`);
  return result.value;
}

function parseError(body: unknown): string {
  const result = parseCheckoutRequest(body);
  if (result.ok) throw new Error('expected invalid request');
  return result.message;
}

describe('parseCheckoutRequest', () => {
  it('accepts a minimal payload and defaults the customer email', () => {
    const value = parseOk({ items: [{ productId: PRODUCT_A.id, quantity: 2 }] });
    expect(value).toEqual({
      items: [{ productId: PRODUCT_A.id, quantity: 2 }],
      customerEmail: DEFAULT_CUSTOMER_EMAIL,
      idempotencyKey: null,
    });
  });

  it('trims and normalizes productId, email, and idempotencyKey; maps null/blank to absent', () => {
    const value = parseOk({
      items: [{ productId: `  ${PRODUCT_A.id.toUpperCase()}  `, quantity: 1 }],
      customerEmail: '  Ada@Example.com  ',
      idempotencyKey: '  key-123  ',
    });
    expect(value.items[0].productId).toBe(PRODUCT_A.id);
    expect(value.customerEmail).toBe('Ada@Example.com');
    expect(value.idempotencyKey).toBe('key-123');

    const blank = parseOk({
      items: [{ productId: PRODUCT_B.id, quantity: 1 }],
      customerEmail: '   ',
      idempotencyKey: '   ',
    });
    expect(blank.customerEmail).toBe(DEFAULT_CUSTOMER_EMAIL);
    expect(blank.idempotencyKey).toBeNull();

    const nulls = parseOk({
      items: [{ productId: PRODUCT_C.id, quantity: 1 }],
      customerEmail: null,
      idempotencyKey: null,
    });
    expect(nulls.customerEmail).toBe(DEFAULT_CUSTOMER_EMAIL);
    expect(nulls.idempotencyKey).toBeNull();
  });

  it('aggregates duplicate productIds in first-seen order', () => {
    const value = parseOk({
      items: [
        { productId: PRODUCT_A.id, quantity: 30 },
        { productId: PRODUCT_B.id, quantity: 2 },
        { productId: PRODUCT_A.id, quantity: 20 },
        { productId: PRODUCT_C.id, quantity: 1 },
        { productId: PRODUCT_B.id.toUpperCase(), quantity: 3 },
      ],
    });
    expect(value.items).toEqual([
      { productId: PRODUCT_A.id, quantity: 50 },
      { productId: PRODUCT_B.id, quantity: 5 },
      { productId: PRODUCT_C.id, quantity: 1 },
    ]);
  });

  it('accepts a combined duplicate quantity of exactly 99', () => {
    const value = parseOk({
      items: [
        { productId: PRODUCT_A.id, quantity: 50 },
        { productId: PRODUCT_A.id, quantity: 49 },
      ],
    });
    expect(value.items).toEqual([{ productId: PRODUCT_A.id, quantity: 99 }]);
  });

  it('rejects a combined duplicate quantity above 99', () => {
    const message = parseError({
      items: [
        { productId: PRODUCT_A.id, quantity: 60 },
        { productId: PRODUCT_A.id, quantity: 40 },
      ],
    });
    expect(message).toContain('combined quantity');
    expect(message).toContain('at most 99');
    expect(message).toContain(PRODUCT_A.id);
  });

  it('rejects an individual quantity above 99 before aggregation', () => {
    const message = parseError({ items: [{ productId: PRODUCT_A.id, quantity: 100 }] });
    expect(message).toContain('items.0.quantity');
    expect(message).toContain('between 1 and 99');
  });

  it('strips unknown fields, including client-supplied prices', () => {
    const value = parseOk({
      items: [{ productId: PRODUCT_A.id, quantity: 1, priceCents: 1, unitPriceCents: 1, name: 'hacked' }],
      totalCents: 1,
      currency: 'EUR',
      extra: 'ignored',
    });
    expect(value).toEqual({
      items: [{ productId: PRODUCT_A.id, quantity: 1 }],
      customerEmail: DEFAULT_CUSTOMER_EMAIL,
      idempotencyKey: null,
    });
  });

  it('rejects a missing, empty, or non-array items field', () => {
    expect(parseError({})).toContain('items');
    expect(parseError({ items: [] })).toContain('at least 1 item');
    expect(parseError({ items: 'nope' })).toContain('items');
    expect(parseError({ items: null })).toContain('items');
  });

  it('accepts 50 raw items and rejects 51', () => {
    const fifty = Array.from({ length: 50 }, () => ({ productId: PRODUCT_A.id, quantity: 1 }));
    const value = parseOk({ items: fifty });
    expect(value.items).toEqual([{ productId: PRODUCT_A.id, quantity: 50 }]);

    const fiftyOne = Array.from({ length: 51 }, () => ({ productId: PRODUCT_A.id, quantity: 1 }));
    expect(parseError({ items: fiftyOne })).toContain('at most 50 items');
  });

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['above max', 100],
    ['fractional', 1.5],
    ['string', '2'],
    ['null', null],
  ])('rejects quantity %s', (_label, quantity) => {
    const message = parseError({ items: [{ productId: PRODUCT_A.id, quantity }] });
    expect(message).toContain('items.0.quantity');
  });

  it('rejects missing or blank productId', () => {
    expect(parseError({ items: [{ quantity: 1 }] })).toContain('items.0.productId');
    expect(parseError({ items: [{ productId: '   ', quantity: 1 }] })).toContain('items.0.productId');
    expect(parseError({ items: [{ productId: 123, quantity: 1 }] })).toContain('items.0.productId');
  });

  it('rejects an invalid email and non-string emails', () => {
    expect(parseError({ items: [{ productId: PRODUCT_A.id, quantity: 1 }], customerEmail: 'not-an-email' })).toContain(
      'customerEmail',
    );
    expect(parseError({ items: [{ productId: PRODUCT_A.id, quantity: 1 }], customerEmail: 42 })).toContain('customerEmail');
  });

  it('accepts a 100-character idempotencyKey and rejects 101 or non-strings', () => {
    const okKey = 'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH);
    expect(parseOk({ items: [{ productId: PRODUCT_A.id, quantity: 1 }], idempotencyKey: okKey }).idempotencyKey).toBe(okKey);

    const tooLong = parseError({ items: [{ productId: PRODUCT_A.id, quantity: 1 }], idempotencyKey: 'k'.repeat(101) });
    expect(tooLong).toContain('idempotencyKey');
    expect(tooLong).toContain('100');

    expect(parseError({ items: [{ productId: PRODUCT_A.id, quantity: 1 }], idempotencyKey: 12 })).toContain('idempotencyKey');
  });

  it('rejects non-object bodies with a readable message', () => {
    for (const body of [undefined, null, 'string', 42, []]) {
      const message = parseError(body);
      expect(message.startsWith('Invalid checkout request:')).toBe(true);
    }
  });

  it('rejects a null or non-object item entry', () => {
    expect(parseError({ items: [null] })).toContain('items.0');
    expect(parseError({ items: ['x'] })).toContain('items.0');
  });
});
