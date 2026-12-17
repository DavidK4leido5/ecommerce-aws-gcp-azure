import { describe, expect, it } from 'vitest';
import { DEFAULT_DB_POOL_MAX, getDatabasePoolMax, loadConfig } from '../src/config';

const DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/payments_db';

describe('loadConfig', () => {
  it('applies defaults when only DATABASE_URL is set', () => {
    const config = loadConfig({ DATABASE_URL });

    expect(config).toEqual({
      port: 3000,
      grpcPort: 50051,
      databaseUrl: DATABASE_URL,
      databasePoolMax: DEFAULT_DB_POOL_MAX,
      paymentsProvider: 'mock',
      mockPaymentOutcome: 'success',
      stripeSecretKey: '',
      stripeTestPaymentMethod: 'pm_card_visa',
    });
    expect(DEFAULT_DB_POOL_MAX).toBe(5);
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow('DATABASE_URL is required');
    expect(() => loadConfig({ DATABASE_URL: '   ' })).toThrow('DATABASE_URL is required');
  });

  it('reads ports, provider, outcome and Stripe settings from env', () => {
    const config = loadConfig({
      DATABASE_URL,
      PORT: '3100',
      GRPC_PORT: '50061',
      PAYMENTS_PROVIDER: 'stripe',
      MOCK_PAYMENT_OUTCOME: 'fail',
      STRIPE_SECRET_KEY: 'sk_test_123',
      STRIPE_TEST_PAYMENT_METHOD: 'pm_card_mastercard',
    });

    expect(config).toMatchObject({
      port: 3100,
      grpcPort: 50061,
      paymentsProvider: 'stripe',
      mockPaymentOutcome: 'fail',
      stripeSecretKey: 'sk_test_123',
      stripeTestPaymentMethod: 'pm_card_mastercard',
    });
  });

  it('allows mock mode without STRIPE_SECRET_KEY', () => {
    const config = loadConfig({ DATABASE_URL, PAYMENTS_PROVIDER: 'mock', STRIPE_SECRET_KEY: '' });
    expect(config.paymentsProvider).toBe('mock');
    expect(config.stripeSecretKey).toBe('');
  });

  it('requires STRIPE_SECRET_KEY when PAYMENTS_PROVIDER=stripe', () => {
    expect(() => loadConfig({ DATABASE_URL, PAYMENTS_PROVIDER: 'stripe' })).toThrow(/STRIPE_SECRET_KEY/);
    expect(() => loadConfig({ DATABASE_URL, PAYMENTS_PROVIDER: 'stripe', STRIPE_SECRET_KEY: '  ' })).toThrow(
      /STRIPE_SECRET_KEY/,
    );
  });

  it('rejects invalid provider, outcome and ports', () => {
    expect(() => loadConfig({ DATABASE_URL, PAYMENTS_PROVIDER: 'paypal' })).toThrow(/PAYMENTS_PROVIDER/);
    expect(() => loadConfig({ DATABASE_URL, MOCK_PAYMENT_OUTCOME: 'maybe' })).toThrow(/MOCK_PAYMENT_OUTCOME/);
    expect(() => loadConfig({ DATABASE_URL, PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ DATABASE_URL, GRPC_PORT: '70000' })).toThrow(/GRPC_PORT/);
  });

  it('defaults DB_POOL_MAX to 5 when unset, blank, or whitespace-only', () => {
    expect(loadConfig({ DATABASE_URL }).databasePoolMax).toBe(5);
    expect(loadConfig({ DATABASE_URL, DB_POOL_MAX: '' }).databasePoolMax).toBe(5);
    expect(loadConfig({ DATABASE_URL, DB_POOL_MAX: '  \t ' }).databasePoolMax).toBe(5);
    expect(getDatabasePoolMax({})).toBe(5);
    expect(getDatabasePoolMax({ DB_POOL_MAX: '   ' })).toBe(5);
  });

  it('trims and parses a positive integer DB_POOL_MAX', () => {
    expect(getDatabasePoolMax({ DB_POOL_MAX: ' 8 ' })).toBe(8);
    expect(loadConfig({ DATABASE_URL, DB_POOL_MAX: '1' }).databasePoolMax).toBe(1);
  });

  it.each(['0', '-1', '1.5', '5.0', 'NaN', 'abc', '1e2', 'Infinity', '5abc'])(
    'rejects invalid DB_POOL_MAX %s naming the variable and value',
    (value) => {
      expect(() => getDatabasePoolMax({ DB_POOL_MAX: value })).toThrow(
        `DB_POOL_MAX must be a positive integer (received "${value}")`,
      );
      expect(() => loadConfig({ DATABASE_URL, DB_POOL_MAX: ` ${value} ` })).toThrow('DB_POOL_MAX');
    },
  );
});
