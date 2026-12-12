import { randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '@voice/database';
import { reserveCallCredits, settleCallCredits, confirmedStartRejection, startFailureLogMessage, startFailureReason } from './call-credits.js';
import { registerPlivoWebhooks } from './plivo-webhook.js';
import { registerTelnyxWebhook } from './telnyx-webhook.js';
import { plivoSignature } from './providers/plivo.js';
import { buildApp } from './create-app.js';
import { PlivoTelephony } from './providers/plivo.js';
import { loadConfig } from './config.js';

const pg = new PGlite();
const db = drizzle(pg);
const dir = fileURLToPath(new URL('../../../packages/database/drizzle/', import.meta.url));
const config = loadConfig({
  DATABASE_URL: 'postgres://unused',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'internal-test',
  PLIVO_AUTH_TOKEN: 'signing-key',
});
let org: string;
beforeAll(async () => {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files.filter((f) => f < '0005'))
    await pg.exec(readFileSync(dir + file, 'utf8'));
  await pg.exec(
    "INSERT INTO organisation(id,name) VALUES ('historical','Historical'); INSERT INTO credit_account(organisation_id,balance) VALUES ('historical',200); INSERT INTO credit_ledger(id,organisation_id,amount,reference) VALUES ('old','historical',200,'old');",
  );
  await pg.exec(readFileSync(dir + '0005_call_credits.sql', 'utf8'));
  for (const file of files.filter((f) => f > '0005_call_credits.sql'))
    await pg.exec(readFileSync(dir + file, 'utf8'));
}, 30000);
beforeEach(async () => {
  org = randomUUID();
  await db.insert(schema.organisation).values({ id: org, name: 'Billing test' });
  await db.insert(schema.creditAccount).values({ organisationId: org, balanceUnits: 6000 });
});
afterAll(() => pg.close());
async function call(provider = 'plivo', credits = 100) {
  const id = randomUUID();
  await db
    .update(schema.creditAccount)
    .set({ balanceUnits: credits * 60 })
    .where(eq(schema.creditAccount.organisationId, org));
  await db
    .insert(schema.callAttempt)
    .values({ id, organisationId: org, idempotencyKey: id, provider, providerCallId: id });
  await db.insert(schema.providerSession).values({
    id,
    organisationId: org,
    callId: id,
    provider,
    providerCallId: id,
    connectionToken: id,
  });
  return id;
}
async function balance() {
  return (
    (
      await db
        .select()
        .from(schema.creditAccount)
        .where(eq(schema.creditAccount.organisationId, org))
    )[0]!.balanceUnits / 60
  );
}
const reserve = (id: string, max = 180) =>
  db.transaction((tx) => reserveCallCredits(tx as never, org, id, max));
const settle = (id: string, seconds: number) =>
  db.transaction((tx) => settleCallCredits(tx as never, id, seconds));

describe('usage credits with isolated PostgreSQL', () => {
  it('preserves old balances and ledger values; migration is safe to repeat', async () => {
    await pg.exec(readFileSync(dir + '0005_call_credits.sql', 'utf8'));
    expect(
      (
        await db
          .select()
          .from(schema.creditAccount)
          .where(eq(schema.creditAccount.organisationId, 'historical'))
      )[0]!.balanceUnits,
    ).toBe(12000);
    expect(
      (await db.select().from(schema.creditLedger).where(eq(schema.creditLedger.id, 'old')))[0]!
        .amountUnits,
    ).toBe(12000);
  });
  it('reserves once, charges 2.5 credits for 30 seconds, and settles exactly once', async () => {
    const id = await call();
    expect(await reserve(id)).toBe(180);
    await reserve(id);
    expect(await balance()).toBe(85);
    await Promise.all([settle(id, 30), settle(id, 30)]);
    await settle(id, 90);
    expect(await balance()).toBe(97.5);
    const rows = await db
      .select()
      .from(schema.creditLedger)
      .where(eq(schema.creditLedger.organisationId, org));
    expect(rows).toHaveLength(2);
    expect(rows.reduce((sum, row) => sum + row.amountUnits, 0)).toBe(-150);
  });
  it('caps concurrent calls to the shared affordable duration, blocking overspending', async () => {
    const first = await call('plivo', 5);
    const second = randomUUID();
    await db
      .insert(schema.callAttempt)
      .values({ id: second, organisationId: org, idempotencyKey: second, provider: 'plivo' });
    const results = await Promise.allSettled([reserve(first), reserve(second)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'fulfilled')).toMatchObject({ value: 60 });
    expect(await balance()).toBe(0);
    await settle(first, 0);
    expect(await balance()).toBe(5);
  });
  it('preserves exact fractions across short calls and refunds no-answer usage', async () => {
    const id = await call();
    await reserve(id);
    await settle(id, 1);
    expect(
      (
        await db
          .select()
          .from(schema.creditAccount)
          .where(eq(schema.creditAccount.organisationId, org))
      )[0]!.balanceUnits,
    ).toBe(5995);
    const next = randomUUID();
    await db
      .insert(schema.callAttempt)
      .values({ id: next, organisationId: org, idempotencyKey: next });
    await reserve(next);
    await settle(next, 0);
    expect(await balance()).toBe(5995 / 60);
    await expect(settle(next, -1)).rejects.toThrow('invalid_call_duration');
    await expect(settle(next, 0.5)).rejects.toThrow('invalid_call_duration');
  });
  it('records an overrun rather than losing actual usage, and blocks further calling', async () => {
    const id = await call('plivo', 5);
    await reserve(id);
    await settle(id, 90);
    expect(await balance()).toBe(-2.5);
    const next = randomUUID();
    await db
      .insert(schema.callAttempt)
      .values({ id: next, organisationId: org, idempotencyKey: next });
    await expect(reserve(next)).rejects.toMatchObject({ statusCode: 402 });
  });
  it('does not retroactively charge historical calls or release unknown start failures', async () => {
    const id = await call();
    await settle(id, 60);
    expect(await balance()).toBe(100);
    expect(confirmedStartRejection(new Error('plivo_request_failed:400'))).toBe(true);
    expect(confirmedStartRejection(new Error('telnyx_request_failed:500'))).toBe(false);
    expect(confirmedStartRejection(new Error('telnyx_request_failed:403:D13:Not allowed'))).toBe(true);
    expect(startFailureReason(new Error('telnyx_request_failed:403:D13:Telnyx says no'))).toBe(
      'provider says no (code D13)',
    );
    expect(startFailureReason(new Error('telnyx_request_failed:401'))).toBeNull();
    expect(
      startFailureLogMessage('telnyx', new Error('telnyx_request_failed:403:10010:Authorization failed')),
    ).toMatch(/^Test call could not start: telnyx returned HTTP 403, code 10010 \(Authorization failed\)\. Likely cause: the account or API key is not allowed/);
    expect(startFailureLogMessage('telnyx', new Error('telnyx_request_failed:403:10010:'))).toMatch(
      /HTTP 403, code 10010\. Likely cause/,
    );
    expect(startFailureLogMessage('plivo', new Error('socket hang up'))).toBe(
      'Test call could not start on plivo: socket hang up',
    );
    expect(confirmedStartRejection(new Error('exotel_start_failed:408'))).toBe(false);
    expect(confirmedStartRejection(new Error('timeout'))).toBe(false);
  });
  it('enforces credits before the real dial route and exposes both rates in the plan', async () => {
    const id = randomUUID();
    await db
      .insert(schema.user)
      .values({ id, email: `${id}@example.test`, name: 'Owner', passwordHash: 'unused' });
    await db.insert(schema.membership).values({ organisationId: org, userId: id, role: 'OWNER' });
    await db
      .insert(schema.session)
      .values({ id, userId: id, expiresAt: new Date(Date.now() + 60000) });
    await db
      .insert(schema.agent)
      .values({ id, organisationId: org, name: 'Test', templateKey: 'test' });
    await db
      .insert(schema.agentVersion)
      .values({
        id,
        agentId: id,
        organisationId: org,
        versionNo: 1,
        contentHash: id,
        goalSchemaJson: {},
        policyJson: {},
      });
    const app = await buildApp(
      {
        ...config,
        APP_ENV: 'test',
        TELEPHONY_PROVIDER: 'plivo',
        PLIVO_AUTH_ID: 'MA-test',
        PLIVO_FROM_NUMBER: '+918012345678',
      },
      db as never,
    );
    const dial = vi
      .spyOn(PlivoTelephony.prototype, 'startOutboundCall')
      .mockRejectedValue(new Error('plivo_request_failed:400'));
    const cookies = { voice_session: id };
    const request = {
      method: 'POST' as const,
      url: '/api/v1/calls/test',
      cookies,
      payload: { toE164: '+919123456789', agentId: id },
    };
    try {
      await db
        .update(schema.creditAccount)
        .set({ balanceUnits: 0 })
        .where(eq(schema.creditAccount.organisationId, org));
      expect((await app.inject(request)).statusCode).toBe(402);
      expect(dial).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(schema.callAttempt)
          .where(eq(schema.callAttempt.organisationId, org)),
      ).toHaveLength(0);
      await db
        .update(schema.creditAccount)
        .set({ balanceUnits: 300 })
        .where(eq(schema.creditAccount.organisationId, org));
      expect((await app.inject(request)).statusCode).toBe(502);
      expect(await balance()).toBe(5);
      dial.mockResolvedValue({ providerCallId: 'accepted-call', status: 'initiated' });
      expect((await app.inject(request)).statusCode).toBe(200);
      expect(dial).toHaveBeenLastCalledWith(expect.objectContaining({ maxDurationSeconds: 60 }));
      expect(await balance()).toBe(0);
      const plan = await app.inject({ method: 'GET', url: '/api/v1/plan', cookies });
      expect(plan.json()).toMatchObject({
        balance: 0,
        numberCredits: 300,
        callCreditsPerMinute: 5,
      });
      expect(plan.json().callUsage).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ credits: 5, status: 'reserved' }),
          expect.objectContaining({ credits: 0, status: 'settled' }),
        ]),
      );
    } finally {
      dial.mockRestore();
      await app.close();
    }
  });
  it('only signed final duration settles a call; duplicate and reordered hangups do not charge twice', async () => {
    const id = await call();
    await reserve(id);
    const app = Fastify();
    const base = 'https://www.vanidial.com';
    registerPlivoWebhooks(app, config, db as never, base);
    const url = '/api/v1/webhooks/plivo/hangup';
    const send = (duration?: string, valid = true) => {
      const payload = {
        CallUUID: id,
        CallStatus: 'completed',
        ...(duration !== undefined ? { Duration: duration } : {}),
      };
      return app.inject({
        method: 'POST',
        url,
        payload,
        headers: {
          'x-plivo-signature-v3-nonce': 'nonce',
          'x-plivo-signature-v3': valid
            ? plivoSignature(config.PLIVO_AUTH_TOKEN, base + url, 'nonce', payload)
            : 'tampered',
        },
      });
    };
    try {
      expect((await send('30', false)).statusCode).toBe(401);
      expect(await balance()).toBe(85);
      expect((await send()).statusCode).toBe(200);
      expect(await balance()).toBe(85);
      expect((await send('30')).statusCode).toBe(200);
      expect(await balance()).toBe(97.5);
      await send('30');
      await send('60');
      expect(await balance()).toBe(97.5);
    } finally {
      await app.close();
    }
  });
  it('bills connected international duration even if answer arrives after hangup', async () => {
    const id = await call('telnyx');
    await reserve(id);
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const app = Fastify();
    const bodies = new WeakMap();
    app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
      bodies.set(req, String(body));
      done(null, JSON.parse(String(body)));
    });
    registerTelnyxWebhook(
      app,
      {
        ...config,
        TELNYX_PUBLIC_KEY: publicKey
          .export({ type: 'spki', format: 'der' })
          .subarray(-32)
          .toString('base64'),
      },
      db as never,
      bodies,
    );
    const send = async (type: string, occurred: string) => {
      const raw = JSON.stringify({
        data: {
          id: randomUUID(),
          event_type: type,
          occurred_at: occurred,
          payload: { call_control_id: id, hangup_cause: 'normal_clearing' },
        },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      return app.inject({
        method: 'POST',
        url: '/api/v1/webhooks/telnyx',
        payload: raw,
        headers: {
          'content-type': 'application/json',
          'telnyx-timestamp': timestamp,
          'telnyx-signature-ed25519': sign(
            null,
            Buffer.from(`${timestamp}|${raw}`),
            privateKey,
          ).toString('base64'),
        },
      });
    };
    try {
      expect((await send('call.hangup', '2026-10-24T10:00:30Z')).statusCode).toBe(200);
      expect(await balance()).toBe(85);
      expect((await send('call.answered', '2026-10-24T10:00:00Z')).statusCode).toBe(200);
      expect(await balance()).toBe(97.5);
      await send('call.hangup', '2026-10-24T10:00:31Z');
      expect(await balance()).toBe(97.5);
    } finally {
      await app.close();
    }
  });
});
