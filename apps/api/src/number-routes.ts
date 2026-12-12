import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, eq, desc, inArray, like, sql } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import {
  callCreditHold,
  creditAccount,
  creditLedger,
  numberPool,
  organisation,
  numberPurchase,
  numberRequest,
  phoneNumber,
  type createDb,
} from '@voice/database';
import type { Config } from './config.js';
import {
  NUMBER_CREDITS,
  PlivoNumbers,
  NumberError,
  reserveNumber,
  finishNumber,
  claimPoolNumber,
  cancelNumberRequest,
  createNumberRequest,
  fulfilNumberRequest,
  numberLane,
  laneProvider,
  type NumberLane,
} from './plivo-numbers.js';
import { TelnyxNumbers, isTollFree } from './telnyx-numbers.js';

import { CALL_CREDITS_PER_MINUTE, CREDIT_UNITS } from './call-credits.js';
import { billingSummary, recentCreditOrders } from './billing.js';
import { recentCrmFees } from './crm-fee.js';

type Db = ReturnType<typeof createDb>['db'];
export function registerNumberRoutes(
  app: FastifyInstance,
  config: Config,
  db: Db,
  authorize: (req: FastifyRequest) => { organisationId: string; userId: string },
) {
  const provider = new PlivoNumbers(config);
  const telnyx = new TelnyxNumbers(config);
  const plivoMainAccount = () => Boolean(config.PLIVO_AUTH_ID.startsWith('MA') && config.PLIVO_AUTH_TOKEN);
  // Plivo sells Indian numbers to a reseller only under each customer's own accepted KYC.
  const canBuyIndia = (account?: typeof creditAccount.$inferSelect) =>
    Boolean(plivoMainAccount() && account?.plivoSubaccount && account.plivoComplianceId && account.plivoApplicationId);
  const canBuy = (lane: NumberLane, account?: typeof creditAccount.$inferSelect) =>
    lane === 'IN' ? canBuyIndia(account) : telnyx.configured();
  const poolCount = async (lane: NumberLane) => {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(numberPool)
      .where(
        and(
          eq(numberPool.status, 'available'),
          lane === 'IN' ? eq(numberPool.country, 'IN') : inArray(numberPool.country, ['US', 'CA']),
        ),
      );
    return row?.count ?? 0;
  };
  app.get('/api/v1/plan', async (req) => {
    const { organisationId } = authorize(req);
    const readAccount = () =>
      db.select().from(creditAccount).where(eq(creditAccount.organisationId, organisationId));
    // Independent reads go out together; each one is a round trip to a distant database.
    const [accountRows, [org], creditOrders, holds, counts, numbers, requests, purchases, crmFees] = await Promise.all([
      readAccount(),
      db.select({ country: organisation.country }).from(organisation).where(eq(organisation.id, organisationId)),
      recentCreditOrders(db, organisationId),
      db
        .select({
          callId: callCreditHold.callId,
          durationSeconds: callCreditHold.durationSeconds,
          billedUnits: callCreditHold.billedUnits,
          reservedUnits: callCreditHold.reservedUnits,
          settledAt: callCreditHold.settledAt,
        })
        .from(callCreditHold)
        .where(eq(callCreditHold.organisationId, organisationId))
        .orderBy(desc(callCreditHold.createdAt))
        .limit(30),
      db
        .select({ country: numberPool.country, count: sql<number>`count(*)::int` })
        .from(numberPool)
        .where(eq(numberPool.status, 'available'))
        .groupBy(numberPool.country),
      db
        .select({ id: phoneNumber.id, e164: phoneNumber.e164, provider: phoneNumber.provider })
        .from(phoneNumber)
        .where(and(eq(phoneNumber.organisationId, organisationId), eq(phoneNumber.complianceStatus, 'approved'))),
      db
        .select({
          id: numberRequest.id,
          country: numberRequest.country,
          preference: numberRequest.preference,
          status: numberRequest.status,
          credits: numberRequest.credits,
          createdAt: numberRequest.createdAt,
        })
        .from(numberRequest)
        .where(eq(numberRequest.organisationId, organisationId))
        .orderBy(desc(numberRequest.createdAt))
        .limit(30),
      db
        .select({
          id: numberPurchase.id,
          e164: numberPurchase.e164,
          status: numberPurchase.status,
          credits: numberPurchase.credits,
        })
        .from(numberPurchase)
        .where(eq(numberPurchase.organisationId, organisationId))
        .orderBy(desc(numberPurchase.createdAt))
        .limit(30),
      recentCrmFees(db, organisationId),
    ]);
    let account = accountRows[0];
    if (!account) {
      // Only a workspace's first visit writes; every later GET stays read-only.
      await db.insert(creditAccount).values({ organisationId }).onConflictDoNothing();
      [account] = await readAccount();
    }
    const pooled = (countries: string[]) =>
      counts.filter((c) => countries.includes(c.country)).reduce((sum, c) => sum + c.count, 0);
    return {
      billing: billingSummary(config, org?.country),
      creditOrders,
      crmFees,
      balance: account!.balanceUnits / CREDIT_UNITS,
      callCreditsPerMinute: CALL_CREDITS_PER_MINUTE,
      callUsage: holds.map((row) => ({
        callId: row.callId,
        durationSeconds: row.durationSeconds,
        credits: (row.billedUnits ?? row.reservedUnits) / CREDIT_UNITS,
        status: row.settledAt ? 'settled' : 'reserved',
      })),
      numberCredits: NUMBER_CREDITS,
      provisioningEnabled: Boolean(
        config.PLIVO_AUTH_ID.startsWith('MA') &&
        config.PLIVO_AUTH_TOKEN &&
        account?.plivoSubaccount &&
        account.plivoComplianceId &&
        account.plivoApplicationId,
      ),
      lanes: {
        IN: { pool: pooled(['IN']), purchase: canBuyIndia(account) },
        US_CA: { pool: pooled(['US', 'CA']), purchase: canBuy('US_CA', account) },
      },
      numbers,
      requests,
      purchases,
    };
  });
  const LaneQuery = z.object({
    country: z.enum(['IN', 'US_CA']).default('IN'),
    pattern: z
      .string()
      .regex(/^\d{0,12}$/)
      .default(''),
  });
  async function availableNumbers(req: FastifyRequest, reply: FastifyReply, forced?: NumberLane) {
    const { organisationId } = authorize(req);
    const query = LaneQuery.safeParse({ ...(req.query as object), ...(forced ? { country: forced } : {}) });
    if (!query.success)
      return reply.code(400).send({ error: 'Enter digits only for the number prefix.' });
    const { country, pattern } = query.data;
    // Platform pool first: numbers the VoiceDial team already owns and has connected.
    const pool = await db
      .select()
      .from(numberPool)
      .where(
        and(
          eq(numberPool.status, 'available'),
          country === 'IN' ? eq(numberPool.country, 'IN') : inArray(numberPool.country, ['US', 'CA']),
          ...(pattern ? [like(numberPool.e164, `+${pattern}%`)] : []),
        ),
      )
      .orderBy(numberPool.e164)
      .limit(50);
    if (pool.length)
      return {
        source: 'pool',
        numbers: pool.map((n) => ({ id: n.id, e164: n.e164, city: n.locality ?? n.country })),
        credits: NUMBER_CREDITS,
      };
    // Fall back to a live provider search only when this workspace can actually buy from that lane.
    const [account] = await db
      .select()
      .from(creditAccount)
      .where(eq(creditAccount.organisationId, organisationId));
    if (!canBuy(country, account)) return { source: 'none', numbers: [], credits: NUMBER_CREDITS };
    const numbers = country === 'US_CA' ? await telnyx.search(pattern) : await provider.search(pattern);
    return { source: 'provider', numbers, credits: NUMBER_CREDITS };
  }
  app.get('/api/v1/phone-numbers/available', (req, reply) => availableNumbers(req, reply));
  app.get('/api/v1/phone-numbers/india/available', (req, reply) => availableNumbers(req, reply, 'IN'));

  app.post('/api/v1/phone-numbers/claims', async (req, reply) => {
    const auth = authorize(req);
    const input = z
      .object({
        poolId: z.string().min(1),
        idempotencyKey: z.string().uuid(),
        confirmCredits: z.literal(NUMBER_CREDITS),
      })
      .safeParse(req.body);
    if (!input.success)
      return reply
        .code(400)
        .send({ error: `Choose a number and confirm the ${NUMBER_CREDITS}-credit charge.` });
    return {
      purchase: await claimPoolNumber(db, auth.organisationId, input.data.poolId, input.data.idempotencyKey),
    };
  });

  // Only when the providers cannot sell this workspace a number right now. See docs/runbooks/number-credits.md.
  app.post('/api/v1/phone-numbers/requests', async (req, reply) => {
    const auth = authorize(req);
    const input = z
      .object({
        country: z.enum(['IN', 'US_CA']),
        preference: z.string().trim().max(120).optional(),
        idempotencyKey: z.string().uuid(),
        confirmCredits: z.literal(NUMBER_CREDITS),
      })
      .safeParse(req.body);
    if (!input.success)
      return reply
        .code(400)
        .send({ error: `Choose a country and confirm the ${NUMBER_CREDITS}-credit charge.` });
    const { country, preference, idempotencyKey } = input.data;
    const [account] = await db
      .select()
      .from(creditAccount)
      .where(eq(creditAccount.organisationId, auth.organisationId));
    if (await numbersOnSale(country, account))
      return reply
        .code(409)
        .send({ error: 'Numbers for this country are available to buy now. Pick one from the list.' });
    const { request, fresh } = await createNumberRequest(db, {
      orgId: auth.organisationId,
      country,
      preference,
      key: idempotencyKey,
      requestedBy: auth.userId,
    });
    if (fresh) notifyNumberRequest(request);
    return { request };
  });

  async function numbersOnSale(lane: NumberLane, account?: typeof creditAccount.$inferSelect) {
    if (await poolCount(lane)) return true;
    if (!canBuy(lane, account)) return false;
    try {
      return (await (lane === 'US_CA' ? telnyx.search() : provider.search())).length > 0;
    } catch {
      return false; // The provider cannot be reached, so a request is the way to get a number today.
    }
  }

  function notifyNumberRequest(request: typeof numberRequest.$inferSelect) {
    console.warn('number_request_created', request.id, request.country);
    const url = process.env.NUMBER_REQUEST_WEBHOOK_URL;
    if (!url) return;
    const text = `New ${request.country === 'IN' ? 'India' : 'US/Canada'} number request ${request.id} from workspace ${request.organisationId}. Fulfil within 24 hours.`;
    void fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(5000),
    }).catch((err) => console.warn('number_request_notify_failed', (err as Error).message));
  }

  async function purchaseNumber(req: FastifyRequest, reply: FastifyReply) {
    const auth = authorize(req);
    const input = z
      .object({
        e164: z.string().regex(/^\+(91|1)\d{10}$/),
        idempotencyKey: z.string().uuid(),
        confirmCredits: z.literal(NUMBER_CREDITS),
      })
      .safeParse(req.body);
    if (!input.success)
      return reply
        .code(400)
        .send({
          error: `Choose an Indian or US/Canada number and confirm the ${NUMBER_CREDITS}-credit charge.`,
        });
    const lane = numberLane(input.data.e164)!;
    if (isTollFree(input.data.e164))
      return reply.code(400).send({ error: 'Toll-free numbers are not available. Choose a local number.' });
    const via = laneProvider(lane);
    if (via === 'plivo' && (!config.PLIVO_AUTH_ID.startsWith('MA') || !config.PLIVO_AUTH_TOKEN))
      throw new NumberError('Number provisioning is not configured.', 503);
    if (via === 'telnyx' && !telnyx.configured())
      throw new NumberError('Number provisioning is not configured.', 503);
    const { purchase, account, fresh } = await reserveNumber(
      db,
      auth.organisationId,
      input.data.e164,
      input.data.idempotencyKey,
      via,
    );
    if (!fresh) return reply.code(purchase.status === 'pending' ? 202 : 200).send({ purchase });
    let submitted = false;
    try {
      if (via === 'telnyx') {
        const order = await telnyx.order(purchase.e164);
        submitted = true;
        await db
          .update(numberPurchase)
          .set({ providerOrderId: order.orderId })
          .where(eq(numberPurchase.id, purchase.id));
        if (order.status === 'failure') {
          await finishNumber(db, purchase.id, false);
          return reply.code(409).send({ error: refusedMessage });
        }
        if (order.status !== 'success') throw new NumberError('Activation pending.', 202);
      } else {
        await provider.buy(purchase.e164, account);
        submitted = true;
        if (!(await provider.owns(purchase.e164, account.plivoSubaccount!)))
          throw new NumberError('Activation pending.', 202);
      }
    } catch (error) {
      const status = (error as { providerStatus?: number }).providerStatus;
      if (!submitted && status && status >= 400 && status < 500 && status !== 408) {
        await finishNumber(db, purchase.id, false);
        return reply.code(409).send({ error: refusedMessage });
      }
      // A timeout is not proof that the purchase failed. Never issue a second buy.
      return reply.code(202).send({
        purchase,
        message:
          `Purchase is awaiting confirmation. Your ${NUMBER_CREDITS} credits are reserved; check its status before trying again.`,
      });
    }
    return { purchase: await finishNumber(db, purchase.id, true) };
  }
  const refusedMessage =
    `The service declined this purchase. Your ${NUMBER_CREDITS} credits were returned. Check number availability and workspace verification.`;
  app.post('/api/v1/phone-numbers/purchases', purchaseNumber);
  app.post('/api/v1/phone-numbers/india/purchases', purchaseNumber);

  async function reconcilePurchase(req: FastifyRequest, reply: FastifyReply) {
    const { organisationId } = authorize(req);
    const { id } = req.params as { id: string };
    const [purchase] = await db
      .select()
      .from(numberPurchase)
      .where(and(eq(numberPurchase.id, id), eq(numberPurchase.organisationId, organisationId)));
    if (!purchase) return reply.code(404).send({ error: 'Purchase not found.' });
    if (purchase.status !== 'pending') return { purchase };
    try {
      if (purchase.provider === 'telnyx') {
        const status = purchase.providerOrderId ? await telnyx.orderStatus(purchase.providerOrderId) : 'pending';
        if (status === 'success') return { purchase: await finishNumber(db, id, true) };
        if (status === 'failure') return { purchase: await finishNumber(db, id, false) };
      } else {
        const [account] = await db
          .select()
          .from(creditAccount)
          .where(eq(creditAccount.organisationId, organisationId));
        if (!account?.plivoSubaccount)
          return reply.code(409).send({ error: 'Workspace provisioning is unavailable.' });
        if (await provider.owns(purchase.e164, account.plivoSubaccount))
          return { purchase: await finishNumber(db, id, true) };
      }
    } catch {
      /* Keep the reservation until ownership can be confirmed. */
    }
    return reply.code(202).send({
      purchase,
      message: 'Still awaiting confirmation. Contact support if this continues.',
    });
  }
  app.post('/api/v1/phone-numbers/purchases/:id/reconcile', reconcilePurchase);
  app.post('/api/v1/phone-numbers/india/purchases/:id/reconcile', reconcilePurchase);

  // Ops: the queue of requested numbers, oldest first, and how each one ends.
  app.get('/api/v1/internal/number-requests', async (req, reply) => {
    if (req.headers['x-internal-token'] !== config.INTERNAL_SERVICE_TOKEN)
      return reply.code(401).send({ error: 'unauthorized' });
    return {
      requests: await db
        .select()
        .from(numberRequest)
        .where(eq(numberRequest.status, 'pending'))
        .orderBy(numberRequest.createdAt),
    };
  });
  app.post('/api/v1/internal/number-requests/:id/fulfil', async (req, reply) => {
    if (req.headers['x-internal-token'] !== config.INTERNAL_SERVICE_TOKEN)
      return reply.code(401).send({ error: 'unauthorized' });
    const { id } = req.params as { id: string };
    const { e164 } = (req.body ?? {}) as { e164?: string };
    return { request: await fulfilNumberRequest(db, id, String(e164 ?? '')) };
  });
  app.post('/api/v1/internal/number-requests/:id/cancel', async (req, reply) => {
    if (req.headers['x-internal-token'] !== config.INTERNAL_SERVICE_TOKEN)
      return reply.code(401).send({ error: 'unauthorized' });
    const { id } = req.params as { id: string };
    return { request: await cancelNumberRequest(db, id) };
  });

  // Ops: add numbers the platform already bought (Telnyx for US/Canada, Plivo for India) to the pool.
  app.post('/api/v1/internal/number-pool', async (req, reply) => {
    if (req.headers['x-internal-token'] !== config.INTERNAL_SERVICE_TOKEN)
      return reply.code(401).send({ error: 'unauthorized' });
    const input = z
      .object({
        numbers: z
          .array(
            z.object({
              e164: z.string().regex(/^\+(91|1)\d{10}$/),
              country: z.enum(['US', 'CA', 'IN']).optional(),
              locality: z.string().trim().max(80).optional(),
            }),
          )
          .min(1)
          .max(500),
      })
      .safeParse(req.body);
    if (!input.success)
      return reply.code(400).send({ error: 'Send numbers as +91XXXXXXXXXX or +1XXXXXXXXXX.' });
    const rows = input.data.numbers.map((n) => {
      const lane = numberLane(n.e164)!;
      const country = n.country ?? (lane === 'IN' ? 'IN' : 'US');
      if ((lane === 'IN') !== (country === 'IN'))
        throw new NumberError(`${n.e164} does not match country ${country}.`, 400);
      return { id: createId('pool'), e164: n.e164, provider: laneProvider(lane), country, locality: n.locality ?? null };
    });
    const added = await db.insert(numberPool).values(rows).onConflictDoNothing().returning();
    return { added: added.length, skipped: rows.length - added.length };
  });
  app.get('/api/v1/internal/number-pool', async (req, reply) => {
    if (req.headers['x-internal-token'] !== config.INTERNAL_SERVICE_TOKEN)
      return reply.code(401).send({ error: 'unauthorized' });
    return { numbers: await db.select().from(numberPool).orderBy(numberPool.country, numberPool.e164) };
  });
  app.post('/api/v1/internal/number-pool/:id/retire', async (req, reply) => {
    if (req.headers['x-internal-token'] !== config.INTERNAL_SERVICE_TOKEN)
      return reply.code(401).send({ error: 'unauthorized' });
    const { id } = req.params as { id: string };
    const [row] = await db
      .update(numberPool)
      .set({ status: 'retired' })
      .where(and(eq(numberPool.id, id), eq(numberPool.status, 'available')))
      .returning();
    if (!row) return reply.code(409).send({ error: 'Only an unassigned number can be retired.' });
    return { number: row };
  });
  app.post('/api/v1/internal/plan/purchases/:id/refund', async (req, reply) => {
    if (req.headers['x-internal-token'] !== config.INTERNAL_SERVICE_TOKEN)
      return reply.code(401).send({ error: 'unauthorized' });
    if ((req.body as { providerRejectionConfirmed?: boolean })?.providerRejectionConfirmed !== true)
      return reply.code(400).send({
        error:
          'Confirm the provider did not complete the purchase before returning reserved credits.',
      });
    const { id } = req.params as { id: string };
    const [purchase] = await db.select().from(numberPurchase).where(eq(numberPurchase.id, id));
    if (!purchase) return reply.code(404).send({ error: 'Purchase not found.' });
    if (purchase.status === 'succeeded')
      return reply
        .code(409)
        .send({ error: 'An activated number cannot be refunded through this endpoint.' });
    return { purchase: await finishNumber(db, id, false) };
  });
  // Only trusted plan/payment provisioning can allocate credits or connect a tenant.
  app.post('/api/v1/internal/plan/provision', async (req, reply) => {
    if (req.headers['x-internal-token'] !== config.INTERNAL_SERVICE_TOKEN)
      return reply.code(401).send({ error: 'unauthorized' });
    const input = z
      .object({
        organisationId: z.string().min(1),
        reference: z.string().min(1).max(200),
        credits: z.number().int().min(0).max(1000000),
        plivoSubaccount: z
          .string()
          .regex(/^SA[A-Za-z0-9]+$/)
          .optional(),
        plivoComplianceId: z.string().uuid().optional(),
        plivoApplicationId: z.string().regex(/^\d+$/).optional(),
      })
      .safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: 'invalid_plan_provisioning' });
    const b = input.data;
    await db.transaction(async (tx) => {
      await tx
        .insert(creditAccount)
        .values({ organisationId: b.organisationId })
        .onConflictDoNothing();
      const [account] = await tx
        .select()
        .from(creditAccount)
        .where(eq(creditAccount.organisationId, b.organisationId))
        .for('update');
      if (
        account?.plivoSubaccount &&
        b.plivoSubaccount &&
        account.plivoSubaccount !== b.plivoSubaccount
      )
        throw new NumberError('A connected workspace cannot change its number subaccount.', 409);
      const rows = await tx
        .insert(creditLedger)
        .values({
          id: createId('cl'),
          organisationId: b.organisationId,
          amountUnits: b.credits * CREDIT_UNITS,
          reference: `grant:${b.reference}`,
        })
        .onConflictDoNothing()
        .returning();
      if (!rows.length) return;
      await tx
        .update(creditAccount)
        .set({
          balanceUnits: sql`${creditAccount.balanceUnits} + ${b.credits * CREDIT_UNITS}`,
          ...(b.plivoSubaccount ? { plivoSubaccount: b.plivoSubaccount } : {}),
          ...(b.plivoComplianceId ? { plivoComplianceId: b.plivoComplianceId } : {}),
          ...(b.plivoApplicationId ? { plivoApplicationId: b.plivoApplicationId } : {}),
        })
        .where(eq(creditAccount.organisationId, b.organisationId));
    });
    return { ok: true };
  });
}
