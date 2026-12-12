import { describe, expect, it } from 'vitest';
import { AgentSpec } from '@voice/contracts';
import { mergeGeneratedSpec } from '@voice/domain';
import { generateAgentSpec } from './agent-builder.js';
import { loadConfig } from './config.js';

const config = loadConfig({
  APP_ENV: 'test', DATABASE_URL: 'postgres://unused',
  AUTH_SECRET: 'test-auth-secret', ENCRYPTION_MASTER_KEY: 'test-encryption-master-key',
  PHONE_HMAC_KEY: 'test-phone-key', INTERNAL_SERVICE_TOKEN: 'test-internal-token',
  LLM_PROVIDER: 'fake',
});

describe('agent generation fallbacks', () => {
  it('preserves approved facts and returns a valid draft with Gujarati as the starting language', async () => {
    const result = await generateAgentSpec(config, {
      description: 'Confirm delivery orders with existing customers.',
      businessName: 'Narmada Retail', businessText: 'Delivery takes 3 days. Support is available until 6 pm.',
      languages: ['gu-IN', 'en-IN'], startLanguage: 'gu-IN',
    });
    expect(result.generated).toBe(false);
    expect(AgentSpec.safeParse(result.spec).success).toBe(true);
    expect(result.spec.facts).toBe('Delivery takes 3 days. Support is available until 6 pm.');
    expect(result.spec.business_name).toBe('Narmada Retail');
    expect(result.spec.greeting['gu-IN']).toBeTruthy();
    expect(result.spec.languages.start).toBe('gu-IN');
  });

  it('fills missing language openings without discarding the generated opening', () => {
    const spec = AgentSpec.parse(mergeGeneratedSpec({ greeting: { 'en-IN': 'Hello from our team.' } }, {
      description: 'Call existing customers about their recent orders.', businessName: 'Narmada Retail',
      languages: ['hi-IN', 'en-IN'], startLanguage: 'hi-IN',
    }));
    expect(spec.greeting['en-IN']).toBe('Hello from our team.');
    expect(spec.greeting['hi-IN']).toBeTruthy();
  });
});
