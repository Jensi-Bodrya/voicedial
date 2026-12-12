import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyRequest } from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '@voice/database';
import { loadConfig } from './config.js';
import { registerNumberRoutes } from './number-routes.js';
import { DodoPayments, registerBillingRoutes } from './billing.js';
import { nextSetupStep, registerWorkspaceGuideRoutes } from './workspace-guide.js';

const pg = new PGlite();
const db = drizzle(pg);
const secretBytes = Buffer.from('dodo-webhook-signing-secret');
const config = loadConfig({
  DATABASE_URL: 'postgres://unused',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'internal-secret',
  APP_BASE_URL: 'https://app.example.test',
  DODO_PAYMENTS_API_KEY: 'dodo-key',
  DODO_PAYMENTS_WEBHOOK_KEY: `whsec_${secretBytes.toString('base64')}`,
  DODO_CREDITS_PRODUCT_INR: 'pdt_inr',
  DODO_CREDITS_PRODUCT_USD: 'pdt_usd',
  MAX_CONCURRENT_CALLS: '10',
  LLM_PROVIDER: 'fake',
});

let app: ReturnType<typeof Fastify>;
let orgId: string;
const dodo = {
  createCheckout: vi.fn(),
};
const headers = { role: 'admin' };

beforeAll(async () => {
  const dir = fileURLToPath(new URL('../../../packages/database/drizzle/', import.meta.url));
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort())
    await pg.exec(readFileSync(dir + file, 'utf8'));
}, 30000);
beforeEach(async () => {
  orgId = randomUUID();
  dodo.createCheckout.mockReset();
  dodo.createCheckout.mockImplementation(async () => ({
    sessionId: `cks_${randomUUID()}`,
    checkoutUrl: 'https://checkout.dodopayments.com/session/abc',
  }));
  await db.insert(schema.organisation).values({ id: orgId, name: 'Plan test', country: 'IN' });
  app = Fastify();
  const rawBodies = new WeakMap<FastifyRequest, string>();
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (req: FastifyRequest, body: string | Buffer, done: (err: Error | null, value?: unknown) => void) => {
    rawBodies.set(req, String(body));
      done(null, String(body).trim() ? JSON.parse(String(body)) : {});
    },
  );
  const authorize = (req: FastifyRequest) => {
    if (req.headers.role !== 'admin') throw Object.assign(new Error('forbidden'), { statusCode: 403 });
    return {
      organisationId: typeof req.headers.org === 'string' ? req.headers.org : orgId,
      userId: 'owner',
      email: 'owner@example.test',
      name: 'Owner',
    };
  };
  registerNumberRoutes(app, config, db as never, authorize);
  registerBillingRoutes(app, config, db as never, rawBodies, authorize, dodo as unknown as DodoPayments);
  registerWorkspaceGuideRoutes(app, config, db as never, authorize);
});
afterEach(async () => {
  await app.close();
});
afterAll(async () => {
  await pg.close();
});

describe('top-up checkout return path', () => {
  it('returns to the page the top-up started from, and only inside the console', async () => {
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers,
      payload: { credits: 300, returnPath: '/app/plan?lane=US_CA&pick=%2B14155550100' },
    });
    expect(ok.statusCode).toBe(200);
    const call = dodo.createCheckout.mock.calls[0]![0];
    expect(call.returnUrl).toBe(
      `https://app.example.test/app/plan?lane=US_CA&pick=%2B14155550100&credit_order=${ok.json().orderId}`,
    );
    for (const returnPath of ['https://evil.example/app', '//evil.example/app', '/login', '/app/../x?a=<b>'])
      expect(
        (await app.inject({ method: 'POST', url: '/api/v1/billing/checkout', headers, payload: { credits: 300, returnPath } }))
          .statusCode,
      ).toBe(400);
  });
});

describe('setup guide', () => {
  it('starts a new workspace on the agent step and answers questions without a live model', async () => {
    const progress = (await app.inject({ method: 'GET', url: '/api/v1/onboarding/progress', headers })).json();
    expect(progress).toMatchObject({ agent: 'none', contacts: 0, numbers: 0, campaign: 'none', complete: false, next: 'agent' });
    const reply = await app.inject({
      method: 'POST',
      url: '/api/v1/assistant',
      headers,
      payload: { messages: [{ role: 'user', content: 'How do I get a phone number?' }], page: '/app' },
    });
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toMatchObject({ generated: false, faq: 'us-number', links: [{ href: '/app/plan' }] });
    const empty = await app.inject({ method: 'POST', url: '/api/v1/assistant', headers, payload: { messages: [] } });
    expect(empty.statusCode).toBe(400);
  });

  it('asks for credits before a number when the balance cannot pay for one', () => {
    const base = {
      agent: 'ready', agentId: 'a', contacts: 3, credits: 0, minuteCredits: 5, numberCredits: 300,
      numbers: 0, numberPending: false, campaign: 'none', draftCampaignId: null, complete: false,
    } as const;
    expect(nextSetupStep(base)).toBe('credits');
    expect(nextSetupStep({ ...base, credits: 400 })).toBe('number');
    expect(nextSetupStep({ ...base, credits: 0, numberPending: true })).toBe('number');
    expect(nextSetupStep({ ...base, credits: 2, numbers: 1 })).toBe('credits');
    expect(nextSetupStep({ ...base, credits: 100, numbers: 1 })).toBe('campaign');
    expect(nextSetupStep({ ...base, credits: 100, numbers: 1, campaign: 'started', complete: true })).toBe('done');
  });
});
