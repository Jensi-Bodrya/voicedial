import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { customerServiceProbes, customerServiceStatus } from './customer-services.js';
const config = loadConfig({
  DATABASE_URL: 'postgres://unused',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'test-internal',
  TELEPHONY_PROVIDER: 'auto',
  PLIVO_AUTH_ID: 'MA-test',
  PLIVO_AUTH_TOKEN: 'secret',
  TELNYX_API_KEY: 'secret',
  TELNYX_CONNECTION_ID: 'connection',
});
const brands = /plivo|exotel|telnyx|telynx|sarvam|deepseek|livekit|voicestudio/i;
describe('customer-facing service details', () => {
  it('describes configured services without supplier names, URLs or credentials', () => {
    const result = customerServiceStatus(config);
    expect(result.services.slice(0, 2)).toEqual([
      { name: 'Indian calling', configured: true },
      { name: 'International calling', configured: true },
    ]);
    expect(JSON.stringify(result)).not.toMatch(brands);
    expect(JSON.stringify(result)).not.toContain('secret');
  });
  it('covers each telephony configuration without exposing its identifier', () => {
    for (const mode of ['exotel', 'plivo', 'telnyx', 'auto', 'fake'])
      expect(
        JSON.stringify(customerServiceStatus({ ...config, TELEPHONY_PROVIDER: mode })),
      ).not.toMatch(brands);
  });
  it('hides dynamic provider diagnostics and exception bodies', () => {
    const result = customerServiceProbes({
      ok: false,
      probes: [
        'plivo',
        'telnyx',
        'exotel',
        'sarvam',
        'llm',
        'livekit',
        'unexpected-internal-id',
      ].map((name) => ({
        name,
        ok: false,
        detail: `${name}: PLIVO_AUTH_TOKEN missing; https://api.plivo.com; secret`,
      })),
    });
    expect(JSON.stringify(result)).not.toMatch(brands);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(result.probes.every((p) => p.detail === 'Connection unavailable')).toBe(true);
  });
});
