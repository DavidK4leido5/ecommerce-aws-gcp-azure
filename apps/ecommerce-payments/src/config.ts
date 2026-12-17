export type PaymentsProviderName = 'mock' | 'stripe';
export type MockPaymentOutcome = 'success' | 'fail';

export const DEFAULT_DB_POOL_MAX = 5;

export interface AppConfig {
  port: number;
  grpcPort: number;
  databaseUrl: string;
  databasePoolMax: number;
  paymentsProvider: PaymentsProviderName;
  mockPaymentOutcome: MockPaymentOutcome;
  stripeSecretKey: string;
  stripeTestPaymentMethod: string;
}

export const APP_CONFIG = Symbol('APP_CONFIG');

function parsePort(name: string, raw: string | undefined, fallback: number): number {
  const value = raw?.trim();
  if (!value) {
    return fallback;
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return port;
}

export function getDatabasePoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.DB_POOL_MAX?.trim();
  if (!value) {
    return DEFAULT_DB_POOL_MAX;
  }
  const max = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(max) || max < 1) {
    throw new Error(`DB_POOL_MAX must be a positive integer (received "${value}")`);
  }
  return max;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  const port = parsePort('PORT', env.PORT, 3000);
  const grpcPort = parsePort('GRPC_PORT', env.GRPC_PORT, 50051);

  const paymentsProvider = (env.PAYMENTS_PROVIDER?.trim().toLowerCase() || 'mock') as PaymentsProviderName;
  if (paymentsProvider !== 'mock' && paymentsProvider !== 'stripe') {
    throw new Error("PAYMENTS_PROVIDER must be 'mock' or 'stripe'");
  }

  const mockPaymentOutcome = (env.MOCK_PAYMENT_OUTCOME?.trim().toLowerCase() || 'success') as MockPaymentOutcome;
  if (mockPaymentOutcome !== 'success' && mockPaymentOutcome !== 'fail') {
    throw new Error("MOCK_PAYMENT_OUTCOME must be 'success' or 'fail'");
  }

  const stripeSecretKey = env.STRIPE_SECRET_KEY?.trim() ?? '';
  if (paymentsProvider === 'stripe' && !stripeSecretKey) {
    throw new Error('STRIPE_SECRET_KEY is required when PAYMENTS_PROVIDER=stripe');
  }

  return {
    port,
    grpcPort,
    databaseUrl,
    databasePoolMax: getDatabasePoolMax(env),
    paymentsProvider,
    mockPaymentOutcome,
    stripeSecretKey,
    stripeTestPaymentMethod: env.STRIPE_TEST_PAYMENT_METHOD?.trim() || 'pm_card_visa',
  };
}
