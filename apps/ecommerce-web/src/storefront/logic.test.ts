import { describe, expect, it } from 'vitest';
import {
  MAX_ITEM_QUANTITY,
  addButtonLabel,
  artClassForIndex,
  artClassForProduct,
  buildCheckoutPayload,
  buildCheckoutSignature,
  cartCount,
  cartItemUnitText,
  cartTotalCents,
  checkoutErrorMessage,
  formatMoney,
  glyphFor,
  isValidProduct,
  knownCartLines,
  loadStoredCart,
  newIdempotencyKey,
  normalizeProduct,
  normalizeStoredCart,
  parseCheckoutOrder,
  reconcileCart,
  stockState,
} from './logic';
import type { CartItem, Product } from './logic';

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: 'p-1',
    name: 'Studio Headphones',
    description: 'Closed-back headphones for focused work.',
    priceCents: 8900,
    currency: 'USD',
    available: 24,
    reserved: 0,
    ...overrides,
  };
}

describe('catalog normalization and display helpers', () => {
  it('validates and normalizes raw product payloads defensively', () => {
    expect(isValidProduct(null)).toBe(false);
    expect(isValidProduct({ id: '', name: 'x' })).toBe(false);
    expect(isValidProduct({ id: 'p-1' })).toBe(false);
    expect(isValidProduct({ id: 'p-1', name: 'Mug' })).toBe(true);

    expect(
      normalizeProduct({
        id: 'p-1',
        name: '',
        description: 42,
        priceCents: '8900.9',
        currency: '',
        available: -3,
        reserved: 'nope',
      }),
    ).toEqual({
      id: 'p-1',
      name: 'Untitled product',
      description: '',
      priceCents: 8900,
      currency: 'USD',
      available: 0,
      reserved: 0,
    });
  });

  it('maps stock levels at the 15-unit low-stock threshold', () => {
    expect(stockState(product({ available: 0 }))).toEqual({ kind: 'out', label: 'Out of stock', available: 0 });
    expect(stockState(product({ available: 15 }))).toEqual({ kind: 'low', label: 'Only 15 left', available: 15 });
    expect(stockState(product({ available: 16 }))).toEqual({ kind: 'in', label: 'In stock', available: 16 });
    expect(addButtonLabel(product(), stockState(product({ available: 0 })))).toEqual({
      text: 'Out of stock',
      aria: 'Studio Headphones is out of stock',
      disabled: true,
    });
    expect(addButtonLabel(product(), stockState(product()))).toEqual({
      text: 'Add to cart',
      aria: 'Add Studio Headphones to cart',
      disabled: false,
    });
  });

  it('chooses product glyphs and cycling art classes like the original storefront', () => {
    expect(glyphFor(product({ name: 'Studio Headphones' }))).toBe('glyph-headphones');
    expect(glyphFor(product({ name: 'Pour-Over Kit', description: 'Slow morning coffee.' }))).toBe('glyph-pour-over');
    expect(glyphFor(product({ name: 'Desk Mat', description: 'A wide mat for the desk.' }))).toBe('glyph-desk-mat');
    expect(glyphFor(product({ name: 'Mystery Box', description: 'plain box' }))).toBe('glyph-star');
    expect(artClassForIndex(0)).toBe('art-0');
    expect(artClassForIndex(12)).toBe('art-2');
    expect(artClassForProduct([product({ id: 'a' }), product({ id: 'b' })], 'b')).toBe('art-1');
    expect(artClassForProduct([product({ id: 'a' })], 'unknown')).toMatch(/^art-[0-9]$/);
  });

  it('formats money and falls back for invalid currency codes', () => {
    expect(formatMoney(8900, 'USD')).toBe('$89.00');
    expect(formatMoney(0)).toBe('$0.00');
    expect(formatMoney('9900', 'eur')).toBe('€99.00');
    expect(formatMoney(undefined, 'USD')).toBe('$0.00');
    expect(formatMoney(1234, 'not-a-currency')).toBe('$12.34');
  });
});

describe('cart persistence and reconciliation', () => {
  it('normalizes stored carts: dedupes ids, drops invalid rows, clamps to the 99 item limit', () => {
    expect(normalizeStoredCart(null)).toEqual([]);
    expect(normalizeStoredCart('nope')).toEqual([]);
    expect(
      normalizeStoredCart([
        { productId: 'a', quantity: 2 },
        { productId: 'a', quantity: 3 },
        { productId: 'b', quantity: 0 },
        { productId: 'c', quantity: 1.5 },
        { productId: 'd', quantity: 500 },
        { productId: '', quantity: 1 },
        null,
      ]),
    ).toEqual([
      { productId: 'a', quantity: 5 },
      { productId: 'd', quantity: MAX_ITEM_QUANTITY },
    ]);
  });

  it('loads stored carts and tolerates missing or broken storage', () => {
    const storage = { getItem: (key: string) => (key === 'northstar.cart.v1' ? JSON.stringify([{ productId: 'p-1', quantity: 2 }]) : null) };
    expect(loadStoredCart(storage)).toEqual([{ productId: 'p-1', quantity: 2 }]);
    expect(loadStoredCart({ getItem: () => '{not json' })).toEqual([]);
    expect(loadStoredCart(null)).toEqual([]);
  });

  it('reconciles against live products: drops missing/out-of-stock lines and clamps to stock', () => {
    const products = [product({ id: 'a', available: 2 }), product({ id: 'b', available: 0 }), product({ id: 'c', available: 10 })];
    const cart: CartItem[] = [
      { productId: 'a', quantity: 5 },
      { productId: 'b', quantity: 1 },
      { productId: 'c', quantity: 2 },
      { productId: 'gone', quantity: 3 },
    ];
    expect(reconcileCart(cart, products)).toEqual({
      cart: [
        { productId: 'a', quantity: 2 },
        { productId: 'c', quantity: 2 },
      ],
      changed: true,
    });
    expect(reconcileCart([{ productId: 'c', quantity: 2 }], products)).toEqual({
      cart: [{ productId: 'c', quantity: 2 }],
      changed: false,
    });
  });

  it('derives known cart lines, quantities, totals, and unit hints', () => {
    const products = [product({ id: 'a', available: 2, priceCents: 500 }), product({ id: 'c', available: 30, priceCents: 1250 })];
    const cart: CartItem[] = [
      { productId: 'a', quantity: 3 },
      { productId: 'missing', quantity: 4 },
      { productId: 'c', quantity: 2 },
    ];
    const lines = knownCartLines(products, cart);
    expect(lines).toHaveLength(2);
    expect(cartCount(cart)).toBe(9);
    expect(cartTotalCents(lines)).toBe(500 * 3 + 1250 * 2);
    expect(cartItemUnitText(products[0], 3)).toBe('$5.00 each · only 2 in stock');
    expect(cartItemUnitText(products[1], 2)).toBe('$12.50 each');
    expect(cartItemUnitText(product({ available: 0 }), 1)).toBe('$89.00 each · currently out of stock');
    expect(cartItemUnitText(product({ available: 5 }), 1)).toBe('$89.00 each · only 5 left');
  });
});

describe('checkout payloads and idempotency', () => {
  it('signs checkout attempts by sorted line items plus normalized email', () => {
    const a = buildCheckoutSignature(
      [
        { productId: 'b', quantity: 1 },
        { productId: 'a', quantity: 2 },
      ],
      '  Buyer@Example.com ',
    );
    const b = buildCheckoutSignature(
      [
        { productId: 'a', quantity: 2 },
        { productId: 'b', quantity: 1 },
      ],
      'buyer@example.com',
    );
    expect(a).toBe(b);
    expect(buildCheckoutSignature([{ productId: 'a', quantity: 1 }], 'buyer@example.com')).not.toBe(a);
  });

  it('builds the original payload shape and only includes customerEmail when non-blank', () => {
    const cart: CartItem[] = [{ productId: 'a', quantity: 2 }];
    expect(buildCheckoutPayload(cart, '  ', 'key-1')).toEqual({
      items: [{ productId: 'a', quantity: 2 }],
      idempotencyKey: 'key-1',
    });
    expect(buildCheckoutPayload(cart, ' buyer@example.com ', 'key-2')).toEqual({
      items: [{ productId: 'a', quantity: 2 }],
      idempotencyKey: 'key-2',
      customerEmail: 'buyer@example.com',
    });
  });

  it('creates UUID v4 idempotency keys with crypto.randomUUID or a fallback', () => {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(newIdempotencyKey()).toMatch(uuid);
    expect(newIdempotencyKey()).not.toBe(newIdempotencyKey());
  });
});

describe('checkout error mapping', () => {
  it('maps status and error codes to the storefront copy', () => {
    expect(checkoutErrorMessage(409, { error: 'INSUFFICIENT_STOCK' })).toContain('just ran low on stock');
    expect(checkoutErrorMessage(402, { error: 'PAYMENT_DECLINED' })).toContain('payment was declined');
    expect(checkoutErrorMessage(404, { error: 'PRODUCT_NOT_FOUND' })).toContain('no longer available');
    expect(checkoutErrorMessage(400, { error: 'VALIDATION_ERROR', message: 'bad qty' })).toBe(
      'Please check your order details: bad qty',
    );
    expect(checkoutErrorMessage(500, { error: 'INVENTORY_CONFIRM_ERROR' })).toContain("couldn't confirm the order");
    expect(checkoutErrorMessage(502, { error: 'PAYMENT_SERVICE_ERROR' })).toContain('payment service is taking a moment');
    expect(checkoutErrorMessage(503, { error: 'INVENTORY_SERVICE_ERROR' })).toContain('inventory service is taking a moment');
    expect(checkoutErrorMessage(429, {})).toContain('handling a lot of orders');
    expect(checkoutErrorMessage(418, null)).toBe('Something went wrong while placing your order. Your cart is safe. Please try again.');
  });

  it('contains no em dash or en dash characters in user-facing copy', () => {
    const samples = [
      checkoutErrorMessage(409, {}),
      checkoutErrorMessage(402, {}),
      checkoutErrorMessage(404, { error: 'PRODUCT_NOT_FOUND' }),
      checkoutErrorMessage(500, { error: 'INVENTORY_CONFIRM_ERROR' }),
      checkoutErrorMessage(502, { error: 'PAYMENT_SERVICE_ERROR' }),
      checkoutErrorMessage(503, { error: 'INVENTORY_SERVICE_ERROR' }),
      checkoutErrorMessage(429, {}),
      checkoutErrorMessage(500, {}),
    ];
    for (const sample of samples) expect(sample).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('checkout receipt parsing', () => {
  it('parses a paid order payload into the receipt model', () => {
    const order = parseCheckoutOrder({
      order: {
        id: 'order-1',
        status: 'paid',
        paymentReference: 'mock_ref_1',
        customerEmail: 'buyer@example.com',
        createdAt: '2026-12-17T05:40:00.000Z',
        totalCents: 17800,
        currency: 'USD',
        items: [{ name: 'Studio Headphones', quantity: 2, unitPriceCents: 8900 }],
      },
    });
    expect(order).toEqual({
      id: 'order-1',
      status: 'paid',
      paymentReference: 'mock_ref_1',
      customerEmail: 'buyer@example.com',
      createdAt: '2026-12-17T05:40:00.000Z',
      totalCents: 17800,
      currency: 'USD',
      items: [{ name: 'Studio Headphones', quantity: 2, unitPriceCents: 8900 }],
    });
  });

  it('fills guest defaults and rejects payloads without an order object', () => {
    expect(parseCheckoutOrder(null)).toBeNull();
    expect(parseCheckoutOrder({})).toBeNull();
    expect(parseCheckoutOrder({ order: 'nope' })).toBeNull();
    expect(parseCheckoutOrder({ order: { id: 'o-2', status: 'failed' } })).toEqual({
      id: 'o-2',
      status: 'failed',
      paymentReference: '',
      customerEmail: 'guest@example.com',
      createdAt: undefined,
      totalCents: 0,
      currency: 'USD',
      items: [],
    });
  });
});
