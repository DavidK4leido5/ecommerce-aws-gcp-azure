// Pure storefront logic shared by the React UI and its unit tests. Keeping catalog,
// cart, receipt and checkout-message rules here preserves the original storefront's
// behavior without needing a DOM.

export const CART_STORAGE_KEY = 'northstar.cart.v1';
export const LOW_STOCK_THRESHOLD = 15;
export const MAX_ITEM_QUANTITY = 99;
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const TOAST_MS = 2600;

export interface Product {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  currency: string;
  available: number;
  reserved: number;
}

export interface CartItem {
  productId: string;
  quantity: number;
}

export interface CartLine {
  item: CartItem;
  product: Product;
}

export interface OrderItem {
  name: string;
  quantity: number;
  unitPriceCents: number;
}

export interface CheckoutOrder {
  id: string;
  status: string;
  paymentReference: string;
  customerEmail: string;
  createdAt: unknown;
  totalCents: number;
  currency: string;
  items: OrderItem[];
}

export interface StockState {
  kind: 'in' | 'low' | 'out';
  label: string;
  available: number;
}

export interface AddButtonLabel {
  text: string;
  aria: string;
  disabled: boolean;
}

export type CartFocusAction = 'increment' | 'decrement' | 'remove';

export interface CartFocusTarget {
  action: CartFocusAction;
  productId: string;
}

export interface CheckoutPayload {
  items: Array<{ productId: string; quantity: number }>;
  idempotencyKey: string;
  customerEmail?: string;
}

export interface CheckoutErrorData {
  error?: unknown;
  message?: unknown;
}

const GLYPH_RULES: ReadonlyArray<readonly [string, string]> = [
  ['earbud', 'glyph-earbuds'],
  ['headphone', 'glyph-headphones'],
  ['keyboard', 'glyph-keyboard'],
  ['pour-over', 'glyph-pour-over'],
  ['coffee', 'glyph-pour-over'],
  ['mug', 'glyph-mug'],
  ['lamp', 'glyph-lamp'],
  ['ssd', 'glyph-ssd'],
  ['drive', 'glyph-ssd'],
  ['laptop', 'glyph-laptop-stand'],
  ['stand', 'glyph-laptop-stand'],
  ['cable', 'glyph-cable'],
  ['desk mat', 'glyph-desk-mat'],
  ['mat', 'glyph-desk-mat'],
];

export function formatMoney(cents: unknown, currency?: unknown): string {
  const amount = Number.isFinite(Number(cents)) ? Number(cents) / 100 : 0;
  const code = typeof currency === 'string' && currency ? currency.toUpperCase() : 'USD';
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).format(amount);
  } catch {
    return '$' + amount.toFixed(2);
  }
}

export function formatDateTime(value: unknown): string {
  const date = value instanceof Date ? value : new Date(value as string | number);
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

export async function readJson(response: Pick<Response, 'text'>): Promise<unknown> {
  try {
    const text = await response.text();
    if (!text) return null;
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function isValidProduct(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return false;
  const record = raw as Record<string, unknown>;
  return typeof record.id === 'string' && record.id !== '' && typeof record.name === 'string';
}

export function normalizeProduct(raw: Record<string, unknown>): Product {
  const price = Number(raw.priceCents);
  const available = Number(raw.available);
  const reserved = Number(raw.reserved);
  return {
    id: String(raw.id),
    name: typeof raw.name === 'string' && raw.name ? raw.name : 'Untitled product',
    description: typeof raw.description === 'string' ? raw.description : '',
    priceCents: Number.isFinite(price) ? Math.max(0, Math.trunc(price)) : 0,
    currency: typeof raw.currency === 'string' && raw.currency ? raw.currency : 'USD',
    available: Number.isFinite(available) ? Math.max(0, Math.trunc(available)) : 0,
    reserved: Number.isFinite(reserved) ? Math.max(0, Math.trunc(reserved)) : 0,
  };
}

export function productById(products: readonly Product[], productId: string): Product | null {
  for (const product of products) {
    if (product.id === productId) return product;
  }
  return null;
}

export function stockState(product: Product): StockState {
  const available = Math.max(0, Math.trunc(Number(product.available) || 0));
  if (available <= 0) return { kind: 'out', label: 'Out of stock', available: 0 };
  if (available <= LOW_STOCK_THRESHOLD) return { kind: 'low', label: 'Only ' + available + ' left', available };
  return { kind: 'in', label: 'In stock', available };
}

export function glyphFor(product: Product): string {
  const haystack = ((product.name || '') + ' ' + (product.description || '')).toLowerCase();
  for (const [needle, glyph] of GLYPH_RULES) {
    if (haystack.indexOf(needle) !== -1) return glyph;
  }
  return 'glyph-star';
}

export function artClassForIndex(index: number): string {
  return 'art-' + (((index % 10) + 10) % 10);
}

export function artClassForProduct(products: readonly Product[], productId: string): string {
  for (let i = 0; i < products.length; i += 1) {
    if (products[i].id === productId) return artClassForIndex(i);
  }
  let hash = 0;
  const text = String(productId || '');
  for (let j = 0; j < text.length; j += 1) hash = (hash * 31 + text.charCodeAt(j)) >>> 0;
  return artClassForIndex(hash);
}

export function addButtonLabel(product: Product, stock: StockState): AddButtonLabel {
  if (stock.kind === 'out') {
    return { text: 'Out of stock', aria: product.name + ' is out of stock', disabled: true };
  }
  return { text: 'Add to cart', aria: 'Add ' + product.name + ' to cart', disabled: false };
}

export function itemLimitMessage(product: Product): string {
  return "You've reached the " + MAX_ITEM_QUANTITY + '-item limit for ' + product.name + '.';
}

export function cartCount(cart: readonly CartItem[]): number {
  return cart.reduce((sum, item) => sum + item.quantity, 0);
}

export function knownCartLines(products: readonly Product[], cart: readonly CartItem[]): CartLine[] {
  const lines: CartLine[] = [];
  for (const item of cart) {
    const product = productById(products, item.productId);
    if (product) lines.push({ item, product });
  }
  return lines;
}

export function cartTotalCents(lines: readonly CartLine[]): number {
  return lines.reduce((sum, line) => sum + line.product.priceCents * line.item.quantity, 0);
}

export function cartItemUnitText(product: Product, quantity: number): string {
  const stock = stockState(product);
  let unitText = formatMoney(product.priceCents, product.currency) + ' each';
  if (product.available <= 0) unitText += ' \u00b7 currently out of stock';
  else if (quantity > product.available) unitText += ' \u00b7 only ' + product.available + ' in stock';
  else if (stock.kind === 'low') unitText += ' \u00b7 only ' + stock.available + ' left';
  return unitText;
}

export function normalizeStoredCart(parsed: unknown): CartItem[] {
  if (!Array.isArray(parsed)) return [];
  const byId = new Map<string, number>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const productId = typeof record.productId === 'string' ? record.productId : '';
    const quantity = Number(record.quantity);
    if (!productId || !Number.isInteger(quantity) || quantity < 1) continue;
    const clamped = Math.min(quantity, MAX_ITEM_QUANTITY);
    byId.set(productId, Math.min(MAX_ITEM_QUANTITY, (byId.get(productId) || 0) + clamped));
  }
  return Array.from(byId.entries()).map(([productId, quantity]) => ({ productId, quantity }));
}

export function getBrowserStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadStoredCart(storage: Pick<Storage, 'getItem'> | null = getBrowserStorage()): CartItem[] {
  try {
    const raw = storage?.getItem(CART_STORAGE_KEY);
    if (!raw) return [];
    return normalizeStoredCart(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

export function saveCart(cart: readonly CartItem[], storage: Pick<Storage, 'setItem'> | null = getBrowserStorage()): void {
  try {
    storage?.setItem(CART_STORAGE_KEY, JSON.stringify(cart));
  } catch {
    /* storage can be unavailable in private mode; the cart still works in memory */
  }
}

export function reconcileCart(
  cart: readonly CartItem[],
  products: readonly Product[],
): { cart: CartItem[]; changed: boolean } {
  const next: CartItem[] = [];
  let changed = false;
  for (const item of cart) {
    const product = productById(products, item.productId);
    if (!product || product.available <= 0) {
      changed = true;
      continue;
    }
    const quantity = Math.min(item.quantity, product.available, MAX_ITEM_QUANTITY);
    if (quantity !== item.quantity) changed = true;
    if (quantity > 0) next.push({ productId: item.productId, quantity });
  }
  return { cart: next, changed };
}

export function buildCheckoutSignature(cart: readonly CartItem[], email: string): string {
  const items = cart
    .map((item) => ({ productId: item.productId, quantity: item.quantity }))
    .sort((a, b) => a.productId.localeCompare(b.productId));
  return JSON.stringify({ items, email: email.trim().toLowerCase() });
}

export function buildCheckoutPayload(cart: readonly CartItem[], email: string, idempotencyKey: string): CheckoutPayload {
  const payload: CheckoutPayload = {
    items: cart.map((item) => ({ productId: item.productId, quantity: item.quantity })),
    idempotencyKey,
  };
  const trimmed = email.trim();
  if (trimmed !== '') payload.customerEmail = trimmed;
  return payload;
}

export function newIdempotencyKey(): string {
  const cryptoApi = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    try {
      return cryptoApi.randomUUID();
    } catch {
      /* fall through */
    }
  }
  const bytes = new Uint8Array(16);
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.prototype.map.call(bytes, (b: number) => b.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

export function checkoutErrorMessage(status: number, data: unknown): string {
  const record = data && typeof data === 'object' ? (data as CheckoutErrorData) : {};
  const code = typeof record.error === 'string' ? record.error : '';
  const serverMessage = typeof record.message === 'string' ? record.message : '';
  if (status === 409 || code === 'INSUFFICIENT_STOCK') {
    return "Some items in your cart just ran low on stock. We've refreshed availability. Please review your quantities and try again.";
  }
  if (status === 402 || code === 'PAYMENT_DECLINED') {
    return "Your payment was declined. You haven't been charged and your cart is still here. Try again when you're ready.";
  }
  if (code === 'PRODUCT_NOT_FOUND') {
    return "One or more items are no longer available. We've refreshed the collection. Please review your cart.";
  }
  if (code === 'VALIDATION_ERROR') {
    return serverMessage ? 'Please check your order details: ' + serverMessage : 'Please check your order details and try again.';
  }
  if (code === 'INVENTORY_CONFIRM_ERROR') {
    return "Your payment went through, but we couldn't confirm the order. Please contact support with your cart details before trying again.";
  }
  if (code === 'PAYMENT_SERVICE_ERROR') {
    return 'The payment service is taking a moment. Your cart is safe. Please try again shortly.';
  }
  if (code === 'INVENTORY_SERVICE_ERROR') {
    return 'The inventory service is taking a moment. Your cart is safe. Please try again shortly.';
  }
  if (status === 429) {
    return 'We are handling a lot of orders right now. Please wait a moment and try again.';
  }
  return 'Something went wrong while placing your order. Your cart is safe. Please try again.';
}

// Safely narrows a successful checkout response into the receipt model. Returns null when the
// payload does not carry an order object, so callers can keep the generic failure path.
export function parseCheckoutOrder(data: unknown): CheckoutOrder | null {
  const record = data && typeof data === 'object' ? (data as { order?: unknown }) : null;
  const order = record && record.order && typeof record.order === 'object' ? (record.order as Record<string, unknown>) : null;
  if (!order) return null;
  const rawItems = Array.isArray(order.items) ? order.items : [];
  const items: OrderItem[] = rawItems.map((raw) => {
    const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return {
      name: typeof item.name === 'string' && item.name ? item.name : 'Item',
      quantity: Math.max(0, Math.trunc(Number(item.quantity) || 0)),
      unitPriceCents: Math.max(0, Math.trunc(Number(item.unitPriceCents) || 0)),
    };
  });
  return {
    id: order.id === undefined || order.id === null ? '' : String(order.id),
    status: typeof order.status === 'string' ? order.status : '',
    paymentReference: order.paymentReference === undefined || order.paymentReference === null ? '' : String(order.paymentReference),
    customerEmail: typeof order.customerEmail === 'string' && order.customerEmail ? order.customerEmail : 'guest@example.com',
    createdAt: order.createdAt,
    totalCents: Number(order.totalCents) || 0,
    currency: typeof order.currency === 'string' && order.currency ? order.currency : 'USD',
    items,
  };
}
