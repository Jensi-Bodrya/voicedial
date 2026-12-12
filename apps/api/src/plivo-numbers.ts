import { createId } from '@voice/contracts';
import { and, eq, sql } from 'drizzle-orm';
import {
  creditAccount,
  creditLedger,
  numberPool,
  numberPurchase,
  numberRequest,
  phoneNumber,
  type createDb,
} from '@voice/database';
import { CREDIT_UNITS } from './call-credits.js';
import type { Config } from './config.js';

// One credit is ₹1 for India workspaces, so a number costs ₹300 (or the USD equivalent).
export const NUMBER_CREDITS = 300;
const INSUFFICIENT_CREDITS = `You need ${NUMBER_CREDITS} available credits to add a number.`;
type Db = ReturnType<typeof createDb>['db'];
export class NumberError extends Error {
  constructor(
    message: string,
    public statusCode = 400,
  ) {
    super(message);
  }
}
export class PlivoNumbers {
  constructor(private config: Config) {}
  async request(path: string, body?: Record<string, string>) {
    if (!this.config.PLIVO_AUTH_ID || !this.config.PLIVO_AUTH_TOKEN)
      throw new NumberError('Number provisioning is not configured.', 503);
    const res = await fetch(
      `https://api.plivo.com/v1/Account/${encodeURIComponent(this.config.PLIVO_AUTH_ID)}/${path}`,
      {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.config.PLIVO_AUTH_ID}:${this.config.PLIVO_AUTH_TOKEN}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!res.ok) {
      const error = new NumberError('The number provider could not complete this request.', 502);
      Object.assign(error, { providerStatus: res.status });
      throw error;
    }
    return res.json();
  }
  async search(pattern = '') {
    const query = new URLSearchParams({
      country_iso: 'IN',
      services: 'voice',
      type: 'fixed',
      limit: '20',
      ...(pattern ? { pattern } : {}),
    });
    const result = (await this.request(`PhoneNumber/?${query}`)) as {
      objects?: Array<{ number: string; city?: string; region?: string; voice_enabled?: boolean }>;
    };
    // Deliberately whitelist fields: supplier rates never reach the dashboard.
    return (result.objects ?? [])
      .filter((n) => /^91\d{10}$/.test(n.number.replace(/^\+/, '')) && n.voice_enabled === true)
      .map((n) => ({
        e164: `+${n.number.replace(/^\+/, '')}`,
        city: n.city || n.region || 'India',
      }));
  }
  async buy(e164: string, account: typeof creditAccount.$inferSelect) {
    const result = (await this.request(`PhoneNumber/${e164.slice(1)}/`, {
      subaccount: account.plivoSubaccount!,
      compliance_application_id: account.plivoComplianceId!,
      app_id: account.plivoApplicationId!,
    })) as { numbers?: Array<{ number: string; status: string }>; status?: string };
    if (
      !result.numbers?.some(
        (n) =>
          n.number.replace(/^\+/, '') === e164.slice(1) && n.status.toLowerCase() === 'success',
      )
    )
      throw new NumberError('Purchase is awaiting confirmation.', 202);
  }
  async owns(e164: string, subaccount: string) {
    const result = (await this.request(`Number/${e164.slice(1)}/`)) as {
      subaccount?: string;
      voice_enabled?: boolean;
    };
    return result.subaccount === subaccount && result.voice_enabled === true;
  }
}

// Calling lanes: India goes through Plivo, US/Canada (+1) through Telnyx.
export type NumberLane = 'IN' | 'US_CA';
export function numberLane(e164: string): NumberLane | null {
  if (/^\+91\d{10}$/.test(e164)) return 'IN';
  if (/^\+1\d{10}$/.test(e164)) return 'US_CA';
  return null;
}
export function laneProvider(lane: NumberLane): 'plivo' | 'telnyx' {
  return lane === 'IN' ? 'plivo' : 'telnyx';
}

export async function reserveNumber(
  db: Db,
  orgId: string,
  e164: string,
  key: string,
  provider: 'plivo' | 'telnyx' = 'plivo',
) {
  return db.transaction(async (tx) => {
    await tx.insert(creditAccount).values({ organisationId: orgId }).onConflictDoNothing();
    const [account] = await tx
      .select()
      .from(creditAccount)
      .where(eq(creditAccount.organisationId, orgId))
      .for('update');
    if (!account) throw new NumberError('Number provisioning is not enabled for this workspace.', 409);
    if (
      provider === 'plivo' &&
      (!account.plivoSubaccount || !account.plivoComplianceId || !account.plivoApplicationId)
    )
      throw new NumberError('Number provisioning is not enabled for this workspace.', 409);
    const [existing] = await tx
      .select()
      .from(numberPurchase)
      .where(and(eq(numberPurchase.organisationId, orgId), eq(numberPurchase.idempotencyKey, key)));
    if (existing) {
      if (existing.e164 !== e164)
        throw new NumberError('This purchase reference belongs to another number.', 409);
      return { purchase: existing, account, fresh: false };
    }
    if (account.balanceUnits < NUMBER_CREDITS * CREDIT_UNITS)
      throw new NumberError(INSUFFICIENT_CREDITS, 402);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${e164}))`);
    // Failed attempts do not reserve the number.
    const active = await tx
      .select()
      .from(numberPurchase)
      .where(
        and(
          eq(numberPurchase.e164, e164),
          sql`${numberPurchase.status} in ('pending','succeeded')`,
        ),
      );
    if (active.length)
      throw new NumberError('This number already has a purchase in progress or is owned.', 409);
    const id = createId('np');
    const [purchase] = await tx
      .insert(numberPurchase)
      .values({ id, organisationId: orgId, e164, idempotencyKey: key, credits: NUMBER_CREDITS, provider })
      .returning();
    await tx
      .update(creditAccount)
      .set({ balanceUnits: account.balanceUnits - NUMBER_CREDITS * CREDIT_UNITS })
      .where(eq(creditAccount.organisationId, orgId));
    await tx.insert(creditLedger).values({
      id: createId('cl'),
      organisationId: orgId,
      amountUnits: -NUMBER_CREDITS * CREDIT_UNITS,
      reference: `number:${id}`,
    });
    return { purchase: purchase!, account, fresh: true };
  });
}

export async function finishNumber(db: Db, id: string, succeeded: boolean) {
  return db.transaction(async (tx) => {
    const [purchase] = await tx
      .select()
      .from(numberPurchase)
      .where(eq(numberPurchase.id, id))
      .for('update');
    if (!purchase || purchase.status !== 'pending') return purchase;
    if (succeeded) {
      const numberId = createId('num');
      await tx.insert(phoneNumber).values({
        id: numberId,
        organisationId: purchase.organisationId,
        provider: purchase.provider,
        e164: purchase.e164,
        providerNumberId: purchase.e164.slice(1),
        complianceStatus: 'approved',
        capabilitiesJson: { mediaStreaming: true },
      });
      const [result] = await tx
        .update(numberPurchase)
        .set({ status: 'succeeded', phoneNumberId: numberId })
        .where(eq(numberPurchase.id, id))
        .returning();
      return result;
    }
    await tx
      .update(creditAccount)
      .set({
        balanceUnits: sql`${creditAccount.balanceUnits} + ${purchase.credits * CREDIT_UNITS}`,
      })
      .where(eq(creditAccount.organisationId, purchase.organisationId));
    await tx.insert(creditLedger).values({
      id: createId('cl'),
      organisationId: purchase.organisationId,
      amountUnits: purchase.credits * CREDIT_UNITS,
      reference: `refund:${id}`,
    });
    const [result] = await tx
      .update(numberPurchase)
      .set({ status: 'failed' })
      .where(eq(numberPurchase.id, id))
      .returning();
    return result;
  });
}

/** Charges a requested number up front. Repeating the same key never charges twice. */
export async function createNumberRequest(
  db: Db,
  input: { orgId: string; country: NumberLane; preference?: string; key: string; requestedBy?: string },
) {
  return db.transaction(async (tx) => {
    await tx.insert(creditAccount).values({ organisationId: input.orgId }).onConflictDoNothing();
    const [account] = await tx
      .select()
      .from(creditAccount)
      .where(eq(creditAccount.organisationId, input.orgId))
      .for('update');
    const [existing] = await tx
      .select()
      .from(numberRequest)
      .where(and(eq(numberRequest.organisationId, input.orgId), eq(numberRequest.idempotencyKey, input.key)));
    if (existing) return { request: existing, fresh: false };
    if (!account || account.balanceUnits < NUMBER_CREDITS * CREDIT_UNITS)
      throw new NumberError(INSUFFICIENT_CREDITS, 402);
    const id = createId('nrq');
    const [request] = await tx
      .insert(numberRequest)
      .values({
        id,
        organisationId: input.orgId,
        country: input.country,
        preference: input.preference || null,
        idempotencyKey: input.key,
        credits: NUMBER_CREDITS,
        requestedBy: input.requestedBy ?? null,
      })
      .returning();
    await tx
      .update(creditAccount)
      .set({ balanceUnits: account.balanceUnits - NUMBER_CREDITS * CREDIT_UNITS })
      .where(eq(creditAccount.organisationId, input.orgId));
    await tx.insert(creditLedger).values({
      id: createId('cl'),
      organisationId: input.orgId,
      amountUnits: -NUMBER_CREDITS * CREDIT_UNITS,
      reference: `number-request:${id}`,
    });
    return { request: request!, fresh: true };
  });
}

/** Ops bought the number: it joins the workspace's caller IDs. The charge was taken with the request. */
export async function fulfilNumberRequest(db: Db, id: string, e164: string) {
  const lane = numberLane(e164);
  if (!lane) throw new NumberError('Send the number as +91XXXXXXXXXX or +1XXXXXXXXXX.', 400);
  return db.transaction(async (tx) => {
    const [request] = await tx.select().from(numberRequest).where(eq(numberRequest.id, id)).for('update');
    if (!request) throw new NumberError('Request not found.', 404);
    if (request.status === 'fulfilled') return request;
    if (request.status !== 'pending') throw new NumberError('This request was cancelled and refunded.', 409);
    if (lane !== request.country) throw new NumberError('That number is for a different country than the request.', 400);
    const phoneNumberId = createId('num');
    await tx.insert(phoneNumber).values({
      id: phoneNumberId,
      organisationId: request.organisationId,
      provider: laneProvider(lane),
      e164,
      providerNumberId: e164.slice(1),
      complianceStatus: 'approved',
      capabilitiesJson: { mediaStreaming: true },
    });
    const [done] = await tx
      .update(numberRequest)
      .set({ status: 'fulfilled', phoneNumberId, resolvedAt: new Date() })
      .where(eq(numberRequest.id, id))
      .returning();
    return done!;
  });
}

/** The team could not provide the number: the credits go back exactly once. */
export async function cancelNumberRequest(db: Db, id: string) {
  return db.transaction(async (tx) => {
    const [request] = await tx.select().from(numberRequest).where(eq(numberRequest.id, id)).for('update');
    if (!request) throw new NumberError('Request not found.', 404);
    if (request.status === 'cancelled') return request;
    if (request.status !== 'pending') throw new NumberError('A fulfilled request cannot be refunded here.', 409);
    await tx
      .update(creditAccount)
      .set({ balanceUnits: sql`${creditAccount.balanceUnits} + ${request.credits * CREDIT_UNITS}` })
      .where(eq(creditAccount.organisationId, request.organisationId));
    await tx.insert(creditLedger).values({
      id: createId('cl'),
      organisationId: request.organisationId,
      amountUnits: request.credits * CREDIT_UNITS,
      reference: `refund:${id}`,
    });
    const [done] = await tx
      .update(numberRequest)
      .set({ status: 'cancelled', resolvedAt: new Date() })
      .where(eq(numberRequest.id, id))
      .returning();
    return done!;
  });
}

// Claim a platform-owned number for a workspace, charging the same credits as a purchase.
export async function claimPoolNumber(db: Db, orgId: string, poolId: string, key: string) {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(numberPurchase)
      .where(and(eq(numberPurchase.organisationId, orgId), eq(numberPurchase.idempotencyKey, key)));
    if (existing) return existing;
    const [entry] = await tx
      .select()
      .from(numberPool)
      .where(eq(numberPool.id, poolId))
      .for('update');
    if (!entry || entry.status !== 'available')
      throw new NumberError('This number was just taken. Choose another number.', 409);
    await tx.insert(creditAccount).values({ organisationId: orgId }).onConflictDoNothing();
    const [account] = await tx
      .select()
      .from(creditAccount)
      .where(eq(creditAccount.organisationId, orgId))
      .for('update');
    if (!account || account.balanceUnits < NUMBER_CREDITS * CREDIT_UNITS)
      throw new NumberError(INSUFFICIENT_CREDITS, 402);
    const numberId = createId('num');
    const purchaseId = createId('np');
    await tx.insert(phoneNumber).values({
      id: numberId,
      organisationId: orgId,
      provider: entry.provider,
      e164: entry.e164,
      providerNumberId: entry.e164.slice(1),
      complianceStatus: 'approved',
      capabilitiesJson: { mediaStreaming: true },
    });
    await tx
      .update(numberPool)
      .set({ status: 'assigned', organisationId: orgId, phoneNumberId: numberId, assignedAt: new Date() })
      .where(eq(numberPool.id, poolId));
    await tx
      .update(creditAccount)
      .set({ balanceUnits: account.balanceUnits - NUMBER_CREDITS * CREDIT_UNITS })
      .where(eq(creditAccount.organisationId, orgId));
    await tx.insert(creditLedger).values({
      id: createId('cl'),
      organisationId: orgId,
      amountUnits: -NUMBER_CREDITS * CREDIT_UNITS,
      reference: `number:${purchaseId}`,
    });
    const [purchase] = await tx
      .insert(numberPurchase)
      .values({
        id: purchaseId,
        organisationId: orgId,
        e164: entry.e164,
        idempotencyKey: key,
        credits: NUMBER_CREDITS,
        provider: entry.provider,
        status: 'succeeded',
        phoneNumberId: numberId,
      })
      .returning();
    return purchase!;
  });
}
