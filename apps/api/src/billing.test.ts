import { createHmac, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyRequest } from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '@voice/database';
import { loadConfig } from './config.js';
import { registerNumberRoutes } from './number-routes.js';
import { buildApp } from './create-app.js';
import {
  assertCountryChange,
  countryForTimezone,
  DodoPayments,
  registerBillingRoutes,
  verifyDodoWebhook,
  type DodoPayment,
} from './billing.js';

const pg = new PGlite();
const db = drizzle(pg);
const secretBytes = Buffer.from('dodo-webhook-signing-secret');
const WEBHOOK_KEY = `whsec_${secretBytes.toString('base64')}`;
const base = {
  DATABASE_URL: 'postgres://unused',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'internal-secret',
  APP_BASE_URL: 'https://app.example.test',
};
const config = loadConfig({
  ...base,
  DODO_PAYMENTS_API_KEY: 'dodo-key',
  DODO_PAYMENTS_WEBHOOK_KEY: WEBHOOK_KEY,
  DODO_CREDITS_PRODUCT_INR: 'pdt_inr',
  DODO_CREDITS_PRODUCT_USD: 'pdt_usd',
});

let app: ReturnType<typeof Fastify>;
let orgId: string;
let payments: Map<string, DodoPayment>;
const dodo = {
  createCheckout: vi.fn(),
  getPayment: vi.fn(async (id: string) => {
    const payment = payments.get(id);
    if (!payment) throw new Error('not found');
    return payment;
  }),
};
const headers = { role: 'admin' };

async function build(cfg = config) {
  app = Fastify();
  const rawBodies = new WeakMap<FastifyRequest, string>();
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (
      req: FastifyRequest,
      body: string | Buffer,
      done: (err: Error | null, value?: unknown) => void,
    ) => {
      rawBodies.set(req, String(body));
      done(null, String(body).trim() ? JSON.parse(String(body)) : {});
    },
  );
  const authorize = (req: FastifyRequest) => {
    if (req.headers.role !== 'admin')
      throw Object.assign(new Error('forbidden'), { statusCode: 403 });
    return {
      organisationId: typeof req.headers.org === 'string' ? req.headers.org : orgId,
      userId: 'owner',
      email: 'owner@example.test',
      name: 'Owner',
    };
  };
  registerNumberRoutes(app, cfg, db as never, authorize);
  registerBillingRoutes(
    app,
    cfg,
    db as never,
    rawBodies,
    authorize,
    dodo as unknown as DodoPayments,
  );
}

beforeAll(async () => {
  const dir = fileURLToPath(new URL('../../../packages/database/drizzle/', import.meta.url));
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort())
    await pg.exec(readFileSync(dir + file, 'utf8'));
}, 30000);
beforeEach(async () => {
  orgId = randomUUID();
  payments = new Map();
  dodo.createCheckout.mockReset();
  dodo.createCheckout.mockImplementation(async () => ({
    sessionId: `cks_${randomUUID()}`,
    checkoutUrl: 'https://checkout.dodopayments.com/session/abc',
  }));
  await db.insert(schema.organisation).values({ id: orgId, name: 'Billing test', country: 'IN' });
  await build();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});
afterAll(async () => {
  await pg.close();
});

async function balance(org = orgId) {
  const [a] = await db
    .select()
    .from(schema.creditAccount)
    .where(eq(schema.creditAccount.organisationId, org));
  return (a?.balanceUnits ?? 0) / 60;
}
const checkout = (credits: number, extra: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/billing/checkout',
    headers: { ...headers, ...extra },
    payload: { credits },
  });
function sign(body: string, id = `msg_${randomUUID()}`, timestamp = Math.floor(Date.now() / 1000)) {
  const signature = createHmac('sha256', secretBytes)
    .update(`${id}.${timestamp}.${body}`)
    .digest('base64');
  return {
    'content-type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': `v1,${signature}`,
  };
}
function webhook(type: string, paymentId: string, signed = true) {
  const body = JSON.stringify({
    business_id: 'bus_1',
    type,
    timestamp: new Date().toISOString(),
    data: { payload_type: 'Payment', payment_id: paymentId },
  });
  return app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/dodo',
    headers: signed ? sign(body) : { 'content-type': 'application/json' },
    payload: body,
  });
}
function payment(orderId: string, overrides: Partial<DodoPayment> = {}): DodoPayment {
  const value: DodoPayment = {
    payment_id: `pay_${randomUUID()}`,
    status: 'succeeded',
    currency: 'INR',
    total_amount: 100000,
    metadata: { credit_order_id: orderId, organisation_id: orgId },
    checkout_session_id: 'cks_1',
    product_cart: [{ product_id: 'pdt_inr', quantity: 10 }],
    ...overrides,
  };
  payments.set(value.payment_id, value);
  return value;
}

describe('workspace pricing by location', () => {
  it('prices an India workspace in rupees: ₹300 per number and ₹5 per minute', async () => {
    const plan = (await app.inject({ method: 'GET', url: '/api/v1/plan', headers })).json();
    expect(plan.numberCredits).toBe(300);
    expect(plan.billing).toMatchObject({
      country: 'IN',
      currency: 'INR',
      creditsPerPack: 100,
      packPriceMinor: 10000,
      numberPriceMinor: 30000,
      minutePriceMinor: 500,
      checkoutEnabled: true,
    });
    expect(plan.billing.packs[0]).toEqual({ credits: 300, amountMinor: 30000 });
  });

  it('prices US and Canada workspaces in dollars', async () => {
    for (const country of ['US', 'CA']) {
      await db
        .update(schema.organisation)
        .set({ country })
        .where(eq(schema.organisation.id, orgId));
      const plan = (await app.inject({ method: 'GET', url: '/api/v1/plan', headers })).json();
      expect(plan.billing).toMatchObject({
        country,
        currency: 'USD',
        packPriceMinor: 100,
        numberPriceMinor: 300,
        minutePriceMinor: 5,
      });
    }
  });

  it('reports checkout as unavailable until Dodo is configured', async () => {
    await app.close();
    await build(loadConfig(base));
    const plan = (await app.inject({ method: 'GET', url: '/api/v1/plan', headers })).json();
    expect(plan.billing.checkoutEnabled).toBe(false);
    expect((await checkout(1000)).statusCode).toBe(503);
    expect(dodo.createCheckout).not.toHaveBeenCalled();
  });

  it('rejects database values outside the supported locations', async () => {
    await expect(
      db
        .update(schema.organisation)
        .set({ country: 'GB' })
        .where(eq(schema.organisation.id, orgId)),
    ).rejects.toThrow();
  });
});

describe('Dodo credit checkout', () => {
  it('opens a checkout in the workspace currency for the chosen number of packs', async () => {
    const result = await checkout(1000);
    expect(result.statusCode).toBe(200);
    expect(result.json().checkoutUrl).toBe('https://checkout.dodopayments.com/session/abc');
    const orderId = result.json().orderId;
    expect(dodo.createCheckout).toHaveBeenCalledWith({
      productId: 'pdt_inr',
      quantity: 10,
      email: 'owner@example.test',
      name: 'Owner',
      country: 'IN',
      returnUrl: `https://app.example.test/app/plan?credit_order=${orderId}`,
      cancelUrl: 'https://app.example.test/app/plan',
      metadata: { credit_order_id: orderId, organisation_id: orgId },
    });
    const [order] = await db
      .select()
      .from(schema.creditOrder)
      .where(eq(schema.creditOrder.id, orderId));
    expect(order).toMatchObject({
      currency: 'INR',
      credits: 1000,
      amountMinor: 100000,
      status: 'pending',
    });
    expect(await balance()).toBe(0);
  });

  it('uses the USD product for a US workspace', async () => {
    await db
      .update(schema.organisation)
      .set({ country: 'US' })
      .where(eq(schema.organisation.id, orgId));
    const orderId = (await checkout(300)).json().orderId;
    expect(dodo.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ productId: 'pdt_usd', quantity: 3, country: 'US' }),
    );
    const [order] = await db
      .select()
      .from(schema.creditOrder)
      .where(eq(schema.creditOrder.id, orderId));
    expect(order).toMatchObject({ currency: 'USD', amountMinor: 300 });
  });

  it('accepts only whole packs within limits and requires an admin', async () => {
    for (const credits of [0, 50, 150, 100100])
      expect((await checkout(credits)).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/billing/checkout',
          payload: { credits: 300 },
        })
      ).statusCode,
    ).toBe(403);
    expect(dodo.createCheckout).not.toHaveBeenCalled();
  });

  it('marks the order failed when the checkout cannot be created', async () => {
    dodo.createCheckout.mockRejectedValueOnce(new Error('down'));
    expect((await checkout(300)).statusCode).toBe(502);
    const orders = await db
      .select()
      .from(schema.creditOrder)
      .where(eq(schema.creditOrder.organisationId, orgId));
    expect(orders.map((o) => o.status)).toEqual(['failed']);
  });

  it('sends the documented request to Dodo test mode', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json({
          session_id: 'cks_1',
          checkout_url: 'https://test.checkout.dodopayments.com/cks_1',
        }),
      );
    const result = await new DodoPayments(config).createCheckout({
      productId: 'pdt_inr',
      quantity: 3,
      email: 'owner@example.test',
      name: 'Owner',
      country: 'IN',
      returnUrl: 'https://app.example.test/app/plan?credit_order=co_1',
      cancelUrl: 'https://app.example.test/app/plan',
      metadata: { credit_order_id: 'co_1' },
    });
    expect(result).toEqual({
      sessionId: 'cks_1',
      checkoutUrl: 'https://test.checkout.dodopayments.com/cks_1',
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://test.dodopayments.com/checkouts');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer dodo-key');
    expect(JSON.parse(String(init?.body))).toEqual({
      product_cart: [{ product_id: 'pdt_inr', quantity: 3 }],
      customer: { email: 'owner@example.test', name: 'Owner' },
      billing_address: { country: 'IN' },
      return_url: 'https://app.example.test/app/plan?credit_order=co_1',
      cancel_url: 'https://app.example.test/app/plan',
      metadata: { credit_order_id: 'co_1' },
    });
  });
});

describe('Dodo webhooks', () => {
  it('verifies Standard Webhooks signatures and rejects stale or forged ones', () => {
    const body = '{"type":"payment.succeeded"}';
    const good = sign(body);
    expect(verifyDodoWebhook(WEBHOOK_KEY, body, good)).toBe(true);
    expect(verifyDodoWebhook(WEBHOOK_KEY, `${body} `, good)).toBe(false);
    expect(
      verifyDodoWebhook(WEBHOOK_KEY, body, {
        ...good,
        'webhook-signature': `v1,bad v1,${good['webhook-signature'].slice(3)}`,
      }),
    ).toBe(true);
    const stale = sign(body, 'msg_old', Math.floor(Date.now() / 1000) - 600);
    expect(verifyDodoWebhook(WEBHOOK_KEY, body, stale)).toBe(false);
    expect(verifyDodoWebhook(WEBHOOK_KEY, body, { ...good, 'webhook-signature': undefined })).toBe(
      false,
    );
  });

  it('credits a succeeded payment exactly once, even when the webhook repeats', async () => {
    const orderId = (await checkout(1000)).json().orderId;
    const paid = payment(orderId, { total_amount: 118000 });
    expect((await webhook('payment.succeeded', paid.payment_id, false)).statusCode).toBe(401);
    expect(await balance()).toBe(0);
    const first = await webhook('payment.succeeded', paid.payment_id);
    expect(first.json()).toEqual({ ok: true, status: 'paid' });
    await webhook('payment.succeeded', paid.payment_id);
    expect(await balance()).toBe(1000);
    const [order] = await db
      .select()
      .from(schema.creditOrder)
      .where(eq(schema.creditOrder.id, orderId));
    expect(order).toMatchObject({
      status: 'paid',
      paymentId: paid.payment_id,
      credited: 1000,
      paidAmountMinor: 118000,
      paymentMode: 'test_mode',
    });
    const ledger = await db
      .select()
      .from(schema.creditLedger)
      .where(eq(schema.creditLedger.organisationId, orgId));
    expect(ledger.map((row) => [row.reference, row.amountUnits / 60])).toEqual([
      [`dodo:${paid.payment_id}`, 1000],
    ]);
    // Paid credits buy a ₹300 number.
    const plan = (await app.inject({ method: 'GET', url: '/api/v1/plan', headers })).json();
    expect(plan.creditOrders[0]).toMatchObject({
      status: 'paid',
      credited: 1000,
      amountMinor: 100000,
    });
  });

  it('follows Dodo’s record, not the webhook body, and ignores unrelated events', async () => {
    const orderId = (await checkout(300)).json().orderId;
    const pending = payment(orderId, {
      status: 'processing',
      product_cart: [{ product_id: 'pdt_inr', quantity: 3 }],
    });
    expect((await webhook('payment.succeeded', pending.payment_id)).json().status).toBe('pending');
    expect(await balance()).toBe(0);
    expect((await webhook('subscription.active', 'sub_1')).json()).toEqual({
      ok: true,
      ignored: true,
    });
  });

  it('does not credit a payment in the wrong currency or for another product', async () => {
    const orderId = (await checkout(1000)).json().orderId;
    const wrongCurrency = payment(orderId, { currency: 'USD' });
    expect((await webhook('payment.succeeded', wrongCurrency.payment_id)).json().status).toBe(
      'needs_review',
    );
    const wrongProduct = payment(orderId, {
      product_cart: [{ product_id: 'pdt_other', quantity: 10 }],
    });
    expect((await webhook('payment.succeeded', wrongProduct.payment_id)).json().status).toBe(
      'needs_review',
    );
    expect(await balance()).toBe(0);
  });

  it('marks a failed attempt and still credits a later successful retry', async () => {
    const orderId = (await checkout(300)).json().orderId;
    const failed = payment(orderId, { status: 'failed' });
    expect((await webhook('payment.failed', failed.payment_id)).json().status).toBe('failed');
    const retry = payment(orderId, { product_cart: [{ product_id: 'pdt_inr', quantity: 3 }] });
    expect((await webhook('payment.succeeded', retry.payment_id)).json().status).toBe('paid');
    // A late failure notice cannot undo a paid order.
    expect((await webhook('payment.failed', failed.payment_id)).json().status).toBe('paid');
    expect(await balance()).toBe(300);
  });
});

describe('checkout return reconciliation', () => {
  const reconcile = (orderId: string, paymentId: string, extra: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/billing/orders/${orderId}/reconcile`,
      headers: { ...headers, ...extra },
      payload: { paymentId },
    });

  it('confirms the payment with Dodo when the customer returns before the webhook', async () => {
    const orderId = (await checkout(1000)).json().orderId;
    const paid = payment(orderId);
    const result = await reconcile(orderId, paid.payment_id);
    expect(result.json().order).toMatchObject({ status: 'paid', credited: 1000 });
    await webhook('payment.succeeded', paid.payment_id);
    expect(await balance()).toBe(1000);
  });

  it('refuses another workspace’s order and payments for a different order', async () => {
    const orderId = (await checkout(1000)).json().orderId;
    const otherOrderId = (await checkout(300)).json().orderId;
    const paid = payment(otherOrderId, { product_cart: [{ product_id: 'pdt_inr', quantity: 3 }] });
    expect((await reconcile(orderId, paid.payment_id)).statusCode).toBe(409);
    const wrongCurrency = payment(orderId, { currency: 'USD' });
    const mismatch = await reconcile(orderId, wrongCurrency.payment_id);
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().error).toBe('This payment does not match the credit order.');
    expect(
      (await reconcile(otherOrderId, paid.payment_id, { org: 'someone-else' })).statusCode,
    ).toBe(404);
    expect(await balance()).toBe(0);
  });

  it('keeps the order pending when Dodo cannot be reached', async () => {
    const orderId = (await checkout(300)).json().orderId;
    const result = await reconcile(orderId, 'pay_unknown');
    expect(result.statusCode).toBe(202);
    expect(result.json().order.status).toBe('pending');
  });
});

describe('workspace location changes', () => {
  it('allows switching currency before any purchase and locks it after a paid order', async () => {
    await expect(assertCountryChange(db as never, orgId, 'IN', 'US')).resolves.toBeUndefined();
    const orderId = (await checkout(300)).json().orderId;
    await webhook(
      'payment.succeeded',
      payment(orderId, { product_cart: [{ product_id: 'pdt_inr', quantity: 3 }] }).payment_id,
    );
    await expect(assertCountryChange(db as never, orgId, 'IN', 'US')).rejects.toMatchObject({
      statusCode: 409,
    });
    // US ↔ Canada keeps the same currency, so it stays allowed.
    await expect(assertCountryChange(db as never, orgId, 'US', 'CA')).resolves.toBeUndefined();
  });
});

describe('workspace location setting in the full app', () => {
  it('saves a supported location, rejects others, and locks currency after payment', async () => {
    const userId = randomUUID();
    await db
      .insert(schema.user)
      .values({
        id: userId,
        email: `${userId}@example.test`,
        name: 'Owner',
        passwordHash: 'unused',
      });
    await db.insert(schema.membership).values({ organisationId: orgId, userId, role: 'OWNER' });
    await db
      .insert(schema.session)
      .values({ id: userId, userId, expiresAt: new Date(Date.now() + 60000) });
    const full = await buildApp(
      { ...config, APP_ENV: 'test', TELEPHONY_PROVIDER: 'fake' },
      db as never,
    );
    const cookies = { voice_session: userId };
    const patch = (country: string) =>
      full.inject({
        method: 'PATCH',
        url: `/api/v1/organisations/${orgId}`,
        cookies,
        payload: { country },
      });
    try {
      expect((await patch('GB')).statusCode).toBe(400);
      const saved = await patch('US');
      expect(saved.statusCode).toBe(200);
      expect(saved.json().country).toBe('US');
      const plan = (await full.inject({ method: 'GET', url: '/api/v1/plan', cookies })).json();
      expect(plan.billing).toMatchObject({ country: 'US', currency: 'USD', numberPriceMinor: 300 });
      // The Dodo webhook is public but signature-checked.
      expect(
        (
          await full.inject({
            method: 'POST',
            url: '/api/v1/webhooks/dodo',
            payload: { type: 'payment.succeeded', data: {} },
          })
        ).statusCode,
      ).toBe(401);
      await db.insert(schema.creditOrder).values({
        id: `co_${randomUUID()}`,
        organisationId: orgId,
        createdBy: userId,
        currency: 'USD',
        credits: 300,
        amountMinor: 300,
        status: 'paid',
      });
      expect((await patch('CA')).statusCode).toBe(200);
      const locked = await patch('IN');
      expect(locked.statusCode).toBe(409);
      expect(locked.json().error).toMatch(/already bought credits/);
    } finally {
      await full.close();
    }
  });
});

describe('a new workspace picks its currency from where it is opened', () => {
  it('starts in India for an Indian timezone and in the US anywhere else', () => {
    expect(countryForTimezone('Asia/Kolkata')).toBe('IN');
    expect(countryForTimezone('Asia/Calcutta')).toBe('IN');
    expect(countryForTimezone('America/New_York')).toBe('US');
    expect(countryForTimezone('Europe/London')).toBe('US');
    // No hint (API clients, old browsers) keeps the existing India default.
    expect(countryForTimezone(undefined)).toBeUndefined();
    expect(countryForTimezone('')).toBeUndefined();
  });
});
