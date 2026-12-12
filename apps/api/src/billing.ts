import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, desc, eq, sql } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import {
  creditAccount,
  creditLedger,
  creditOrder,
  organisation,
  type createDb,
} from '@voice/database';
import type { Config } from './config.js';
import { CALL_CREDITS_PER_MINUTE, CREDIT_UNITS } from './call-credits.js';
import { NUMBER_CREDITS } from './plivo-numbers.js';

type Db = ReturnType<typeof createDb>['db'];
export type Currency = 'INR' | 'USD';
export const WORKSPACE_COUNTRIES = ['IN', 'US', 'CA'] as const;
export type WorkspaceCountry = (typeof WORKSPACE_COUNTRIES)[number];
// Dodo products are priced per pack; a checkout buys `credits / CREDITS_PER_PACK` packs.
export const CREDITS_PER_PACK = 100;
export const CREDIT_PACKS = [300, 1000, 2500, 5000];
export const MAX_CREDITS_PER_ORDER = 100000;

export class BillingError extends Error {
  constructor(
    message: string,
    public statusCode = 400,
  ) {
    super(message);
  }
}

/** A new workspace opened in India starts in rupees; anywhere else it starts in dollars. */
export function countryForTimezone(timezone: unknown): WorkspaceCountry | undefined {
  if (typeof timezone !== 'string' || !timezone) return undefined;
  return timezone === 'Asia/Kolkata' || timezone === 'Asia/Calcutta' ? 'IN' : 'US';
}
// India pays in rupees; US and Canada workspaces pay in dollars.
export function workspaceCurrency(country: string | null | undefined): Currency {
  return country === 'US' || country === 'CA' ? 'USD' : 'INR';
}
export function packPriceMinor(config: Config, currency: Currency) {
  return currency === 'USD'
    ? config.CREDIT_PACK_PRICE_USD_CENTS
    : config.CREDIT_PACK_PRICE_INR_PAISE;
}
export function creditsProduct(config: Config, currency: Currency) {
  return currency === 'USD' ? config.DODO_CREDITS_PRODUCT_USD : config.DODO_CREDITS_PRODUCT_INR;
}
export function checkoutConfigured(config: Config, currency: Currency) {
  return Boolean(
    config.DODO_PAYMENTS_API_KEY &&
    config.DODO_PAYMENTS_WEBHOOK_KEY &&
    creditsProduct(config, currency),
  );
}
const priceOf = (credits: number, perPack: number) => (credits / CREDITS_PER_PACK) * perPack;

/** Everything the dashboard needs to show prices in the workspace's own currency. */
export function billingSummary(config: Config, country: string | null | undefined) {
  const currency = workspaceCurrency(country);
  const perPack = packPriceMinor(config, currency);
  return {
    country: (WORKSPACE_COUNTRIES as readonly string[]).includes(country ?? '') ? country : 'IN',
    currency,
    creditsPerPack: CREDITS_PER_PACK,
    packPriceMinor: perPack,
    numberPriceMinor: priceOf(NUMBER_CREDITS, perPack),
    minutePriceMinor: priceOf(CALL_CREDITS_PER_MINUTE, perPack),
    packs: CREDIT_PACKS.map((credits) => ({ credits, amountMinor: priceOf(credits, perPack) })),
    maxCredits: MAX_CREDITS_PER_ORDER,
    checkoutEnabled: checkoutConfigured(config, currency),
  };
}

export const DodoPayment = z.object({
  payment_id: z.string().min(1),
  status: z.string().nullable().optional(),
  currency: z.string(),
  total_amount: z.number().int().min(0).max(2_147_483_647),
  metadata: z.record(z.unknown()).nullable().optional(),
  checkout_session_id: z.string().nullable().optional(),
  product_cart: z
    .array(z.object({ product_id: z.string(), quantity: z.number().int() }))
    .nullable()
    .optional(),
});
export type DodoPayment = z.infer<typeof DodoPayment>;

export class DodoPayments {
  constructor(private config: Config) {}
  private get base() {
    return this.config.DODO_PAYMENTS_ENVIRONMENT === 'live_mode'
      ? 'https://live.dodopayments.com'
      : 'https://test.dodopayments.com';
  }
  private async request(path: string, body?: unknown): Promise<unknown> {
    if (!this.config.DODO_PAYMENTS_API_KEY)
      throw new BillingError('Online credit purchases are not configured.', 503);
    const res = await fetch(`${this.base}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${this.config.DODO_PAYMENTS_API_KEY}`,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const error = new BillingError('The payment service could not complete this request.', 502);
      Object.assign(error, { providerStatus: res.status });
      throw error;
    }
    return res.json();
  }
  async createCheckout(input: {
    productId: string;
    quantity: number;
    email: string;
    name: string;
    country: string;
    returnUrl: string;
    cancelUrl: string;
    metadata: Record<string, string>;
  }) {
    const result = z.object({ session_id: z.string(), checkout_url: z.string().url() }).parse(
      await this.request('/checkouts', {
        product_cart: [{ product_id: input.productId, quantity: input.quantity }],
        customer: { email: input.email, name: input.name },
        billing_address: { country: input.country },
        return_url: input.returnUrl,
        cancel_url: input.cancelUrl,
        metadata: input.metadata,
      }),
    );
    return { sessionId: result.session_id, checkoutUrl: result.checkout_url };
  }
  async getPayment(paymentId: string) {
    return DodoPayment.parse(await this.request(`/payments/${encodeURIComponent(paymentId)}`));
  }
}

/** Standard Webhooks signature check used by Dodo: base64 HMAC-SHA256 of `id.timestamp.body`. */
export function verifyDodoWebhook(
  secret: string,
  raw: string,
  headers: Record<string, unknown>,
  nowMs = Date.now(),
): boolean {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signature = headers['webhook-signature'];
  if (typeof id !== 'string' || typeof timestamp !== 'string' || typeof signature !== 'string')
    return false;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(nowMs / 1000 - seconds) > 300) return false;
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${raw}`).digest();
  return signature.split(' ').some((part) => {
    const [version, value] = part.split(',');
    if (version !== 'v1' || !value) return false;
    const given = Buffer.from(value, 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/**
 * Apply a payment fetched from Dodo (never one taken from a request body) to its credit order.
 * Each succeeded payment is credited once via the ledger reference `dodo:<payment_id>`.
 */
export async function applyDodoPayment(db: Db, config: Config, payment: DodoPayment) {
  const orderId = payment.metadata?.credit_order_id;
  if (typeof orderId !== 'string') return null;
  return db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(creditOrder)
      .where(eq(creditOrder.id, orderId))
      .for('update');
    if (!order) return null;
    const status = payment.status ?? '';
    if (status === 'succeeded') {
      const currency = order.currency as Currency;
      if (payment.currency.toUpperCase() !== currency)
        throw new BillingError('This payment does not match the credit order.', 409);
      if (order.status === 'paid') {
        if (order.paymentId !== payment.payment_id || order.paidAmountMinor !== null) return order;
        const [updated] = await tx
          .update(creditOrder)
          .set({ paidAmountMinor: payment.total_amount, paymentMode: config.DODO_PAYMENTS_ENVIRONMENT })
          .where(eq(creditOrder.id, order.id))
          .returning();
        return updated!;
      }
      const line = payment.product_cart?.find(
        (item) => item.product_id === creditsProduct(config, currency),
      );
      // Credit what was actually paid for; fall back to the order only when the cart is absent.
      const credits = line
        ? line.quantity * CREDITS_PER_PACK
        : !payment.product_cart && payment.total_amount >= order.amountMinor
          ? order.credits
          : 0;
      if (credits < 1) throw new BillingError('This payment does not match the credit order.', 409);
      await tx
        .insert(creditAccount)
        .values({ organisationId: order.organisationId })
        .onConflictDoNothing();
      const granted = await tx
        .insert(creditLedger)
        .values({
          id: createId('cl'),
          organisationId: order.organisationId,
          amountUnits: credits * CREDIT_UNITS,
          reference: `dodo:${payment.payment_id}`,
        })
        .onConflictDoNothing()
        .returning();
      if (granted.length)
        await tx
          .update(creditAccount)
          .set({ balanceUnits: sql`${creditAccount.balanceUnits} + ${credits * CREDIT_UNITS}` })
          .where(eq(creditAccount.organisationId, order.organisationId));
      const [paid] = await tx
        .update(creditOrder)
        .set({
          status: 'paid',
          paymentId: payment.payment_id,
          paidAmountMinor: payment.total_amount,
          paymentMode: config.DODO_PAYMENTS_ENVIRONMENT,
          credited: credits,
          paidAt: new Date(),
        })
        .where(eq(creditOrder.id, order.id))
        .returning();
      return paid!;
    }
    if (['failed', 'cancelled'].includes(status) && order.status === 'pending') {
      const [failed] = await tx
        .update(creditOrder)
        .set({ status: 'failed' })
        .where(eq(creditOrder.id, order.id))
        .returning();
      return failed!;
    }
    return order;
  });
}

/** A workspace keeps its billing currency once it has paid for credits. */
export async function assertCountryChange(
  db: Db,
  organisationId: string,
  from: string,
  to: string,
) {
  if (workspaceCurrency(from) === workspaceCurrency(to)) return;
  const [paid] = await db
    .select({ id: creditOrder.id })
    .from(creditOrder)
    .where(and(eq(creditOrder.organisationId, organisationId), eq(creditOrder.status, 'paid')))
    .limit(1);
  if (paid)
    throw new BillingError(
      'This workspace has already bought credits in its current currency. Contact support to change its location.',
      409,
    );
}

export async function recentCreditOrders(db: Db, organisationId: string) {
  return db
    .select({
      id: creditOrder.id,
      credits: creditOrder.credits,
      credited: creditOrder.credited,
      currency: creditOrder.currency,
      amountMinor: creditOrder.amountMinor,
      status: creditOrder.status,
      createdAt: creditOrder.createdAt,
    })
    .from(creditOrder)
    .where(eq(creditOrder.organisationId, organisationId))
    .orderBy(desc(creditOrder.createdAt))
    .limit(20);
}

export function registerBillingRoutes(
  app: FastifyInstance,
  config: Config,
  db: Db,
  rawBodies: WeakMap<FastifyRequest, string>,
  authorize: (req: FastifyRequest) => {
    organisationId: string;
    userId: string;
    email: string;
    name: string;
  },
  dodo = new DodoPayments(config),
) {
  app.post('/api/v1/billing/checkout', async (req, reply) => {
    const auth = authorize(req);
    const input = z
      .object({
        credits: z
          .number()
          .int()
          .min(CREDITS_PER_PACK)
          .max(MAX_CREDITS_PER_ORDER)
          .refine((n) => n % CREDITS_PER_PACK === 0),
        // Where to come back to after paying, so a top-up mid-task returns to that task.
        returnPath: z
          .string()
          .max(300)
          .regex(/^\/app(\/[\w\-/]*)?(\?[\w\-=&%.+]*)?$/)
          .optional(),
      })
      .safeParse(req.body);
    if (!input.success)
      return reply.code(400).send({
        error: `Choose between ${CREDITS_PER_PACK} and ${MAX_CREDITS_PER_ORDER.toLocaleString('en-US')} credits, in steps of ${CREDITS_PER_PACK}.`,
      });
    const [org] = await db
      .select({ country: organisation.country })
      .from(organisation)
      .where(eq(organisation.id, auth.organisationId));
    const country = org?.country ?? 'IN';
    const currency = workspaceCurrency(country);
    if (!checkoutConfigured(config, currency))
      return reply.code(503).send({ error: 'Online credit purchases are not available yet.' });
    const { credits } = input.data;
    const id = createId('co');
    await db.insert(creditOrder).values({
      id,
      organisationId: auth.organisationId,
      createdBy: auth.userId,
      currency,
      credits,
      amountMinor: priceOf(credits, packPriceMinor(config, currency)),
    });
    const base = config.APP_BASE_URL.replace(/\/$/, '');
    const planUrl = `${base}/app/plan`;
    const back = input.data.returnPath ? `${base}${input.data.returnPath}` : planUrl;
    try {
      const checkout = await dodo.createCheckout({
        productId: creditsProduct(config, currency),
        quantity: credits / CREDITS_PER_PACK,
        email: auth.email,
        name: auth.name || auth.email,
        country,
        returnUrl: `${back}${back.includes('?') ? '&' : '?'}credit_order=${id}`,
        cancelUrl: back,
        metadata: { credit_order_id: id, organisation_id: auth.organisationId },
      });
      await db
        .update(creditOrder)
        .set({ checkoutSessionId: checkout.sessionId })
        .where(eq(creditOrder.id, id));
      return { orderId: id, checkoutUrl: checkout.checkoutUrl };
    } catch (error) {
      req.log.error({ err: error, orderId: id }, 'dodo_checkout_failed');
      await db.update(creditOrder).set({ status: 'failed' }).where(eq(creditOrder.id, id));
      return reply.code(502).send({ error: 'Checkout could not be started. Please try again.' });
    }
  });

  // The checkout return URL carries the payment id; confirm it with Dodo in case the webhook is late.
  app.post('/api/v1/billing/orders/:id/reconcile', async (req, reply) => {
    const { organisationId } = authorize(req);
    const { id } = req.params as { id: string };
    const paymentId = z
      .object({ paymentId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) })
      .safeParse(req.body);
    const [order] = await db
      .select()
      .from(creditOrder)
      .where(and(eq(creditOrder.id, id), eq(creditOrder.organisationId, organisationId)));
    if (!order) return reply.code(404).send({ error: 'Credit order not found.' });
    if (order.status === 'paid' || !paymentId.success) return { order };
    let payment: DodoPayment;
    try {
      payment = await dodo.getPayment(paymentId.data.paymentId);
    } catch {
      return reply.code(202).send({ order, message: 'Payment is still being confirmed.' });
    }
    if (payment.metadata?.credit_order_id !== order.id)
      return reply.code(409).send({ error: 'This payment does not belong to the credit order.' });
    try {
      return { order: (await applyDodoPayment(db, config, payment)) ?? order };
    } catch (error) {
      if (!(error instanceof BillingError)) throw error;
      return reply.code(error.statusCode).send({ error: error.message });
    }
  });

  app.post('/api/v1/webhooks/dodo', async (req, reply) => {
    if (!config.DODO_PAYMENTS_WEBHOOK_KEY)
      return reply.code(503).send({ error: 'dodo_webhook_key_missing' });
    const raw = rawBodies.get(req) ?? '';
    if (!verifyDodoWebhook(config.DODO_PAYMENTS_WEBHOOK_KEY, raw, req.headers))
      return reply.code(401).send({ error: 'invalid_dodo_signature' });
    const event = z
      .object({
        type: z.string(),
        data: z.object({ payment_id: z.string().optional() }).passthrough(),
      })
      .safeParse(req.body);
    if (!event.success) return reply.code(400).send({ error: 'invalid_dodo_event' });
    if (!event.data.type.startsWith('payment.') || !event.data.data.payment_id)
      return { ok: true, ignored: true };
    // Re-read the payment so credits always follow Dodo's current record.
    const payment = await dodo.getPayment(event.data.data.payment_id);
    try {
      const order = await applyDodoPayment(db, config, payment);
      return { ok: true, status: order?.status ?? 'unmatched' };
    } catch (error) {
      if (!(error instanceof BillingError)) throw error;
      // A mismatched payment needs support review; retries would not change the outcome.
      req.log.error({ paymentId: payment.payment_id }, 'dodo_payment_mismatch');
      return { ok: true, status: 'needs_review' };
    }
  });
}
