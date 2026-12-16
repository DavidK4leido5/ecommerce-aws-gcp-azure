import { z } from 'zod';

export const DEFAULT_CUSTOMER_EMAIL = 'guest@example.com';
export const MAX_CHECKOUT_ITEMS = 50;
export const MAX_ITEM_QUANTITY = 99;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 100;
export const MAX_CUSTOMER_EMAIL_LENGTH = 254;

export interface CheckoutItemInput {
  productId: string;
  quantity: number;
}

export interface CheckoutRequest {
  items: CheckoutItemInput[];
  customerEmail: string;
  idempotencyKey: string | null;
}

export type CheckoutParseResult =
  | { ok: true; value: CheckoutRequest }
  | { ok: false; message: string };

const productIdSchema = z
  .string()
  .trim()
  .min(1, 'must be a non-empty string')
  .transform((value) => value.toLowerCase());

const quantitySchema = z
  .number()
  .int('must be an integer between 1 and 99')
  .min(1, 'must be an integer between 1 and 99')
  .max(MAX_ITEM_QUANTITY, `must be an integer between 1 and ${MAX_ITEM_QUANTITY}`);

const checkoutItemSchema = z.object({
  productId: productIdSchema,
  quantity: quantitySchema,
});

// Omitted, null, or blank values are treated as absent; any other value must be valid.
const optionalEmailSchema = z.preprocess(
  (value) => {
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed === '' ? undefined : trimmed;
    }
    return value;
  },
  z
    .email('must be a valid email address')
    .max(MAX_CUSTOMER_EMAIL_LENGTH, `must be at most ${MAX_CUSTOMER_EMAIL_LENGTH} characters`)
    .optional(),
);

const optionalIdempotencyKeySchema = z.preprocess(
  (value) => {
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed === '' ? undefined : trimmed;
    }
    return value;
  },
  z
    .string()
    .max(MAX_IDEMPOTENCY_KEY_LENGTH, `must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`)
    .optional(),
);

const checkoutBodySchema = z.object({
  items: z
    .array(checkoutItemSchema)
    .min(1, 'must contain at least 1 item')
    .max(MAX_CHECKOUT_ITEMS, `must contain at most ${MAX_CHECKOUT_ITEMS} items`),
  customerEmail: optionalEmailSchema,
  idempotencyKey: optionalIdempotencyKeySchema,
});

function formatValidationIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  const formatted = issues.slice(0, 3).map((issue) => {
    const path = issue.path.map(String).join('.');
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  if (formatted.length === 0) return 'Invalid checkout request.';
  const joined = formatted.join('; ');
  return issues.every((issue) => issue.path.length === 0) ? `Invalid checkout request: ${joined}` : joined;
}

/**
 * Validates the checkout body, aggregates duplicate productIds, and rejects a
 * combined quantity above 99 for any product.
 */
export function parseCheckoutRequest(body: unknown): CheckoutParseResult {
  const parsed = checkoutBodySchema.safeParse(body);
  if (!parsed.success) {
    return { ok: false, message: formatValidationIssues(parsed.error.issues) };
  }

  const aggregated = new Map<string, CheckoutItemInput>();
  for (const item of parsed.data.items) {
    const combined = (aggregated.get(item.productId)?.quantity ?? 0) + item.quantity;
    if (combined > MAX_ITEM_QUANTITY) {
      const shownId = item.productId.length > 64 ? `${item.productId.slice(0, 64)}...` : item.productId;
      return {
        ok: false,
        message: `items: combined quantity for product ${shownId} must be at most ${MAX_ITEM_QUANTITY}`,
      };
    }
    aggregated.set(item.productId, { productId: item.productId, quantity: combined });
  }

  return {
    ok: true,
    value: {
      items: [...aggregated.values()],
      customerEmail: parsed.data.customerEmail ?? DEFAULT_CUSTOMER_EMAIL,
      idempotencyKey: parsed.data.idempotencyKey ?? null,
    },
  };
}
