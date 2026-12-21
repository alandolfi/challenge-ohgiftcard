import { DEV_WEBHOOK_SECRET, webhookSecretFromEnv } from '../src/checkout/infrastructure/http/webhook-signature';

describe('PAYMENT_WEBHOOK_SECRET', () => {
  it('uses the configured secret', () => {
    expect(webhookSecretFromEnv({ PAYMENT_WEBHOOK_SECRET: 's3cret', NODE_ENV: 'production' })).toBe('s3cret');
  });

  it('never accepts an empty secret as a key: production refuses to start', () => {
    expect(() => webhookSecretFromEnv({ PAYMENT_WEBHOOK_SECRET: '', NODE_ENV: 'production' })).toThrow(
      'PAYMENT_WEBHOOK_SECRET is required in production',
    );
    expect(() => webhookSecretFromEnv({ NODE_ENV: 'production' })).toThrow('PAYMENT_WEBHOOK_SECRET is required in production');
  });

  it('outside production an empty or missing secret falls back to the dev secret, never to ""', () => {
    expect(webhookSecretFromEnv({ PAYMENT_WEBHOOK_SECRET: '' })).toBe(DEV_WEBHOOK_SECRET);
    expect(webhookSecretFromEnv({})).toBe(DEV_WEBHOOK_SECRET);
  });
});
