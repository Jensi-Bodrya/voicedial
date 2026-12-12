import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import * as schema from '@voice/database';
import { buildApp } from './create-app.js';
import { loadConfig } from './config.js';

const adminEmail = 'mitulxkaushal@gmail.com';
const mocked = vi.hoisted(() => ({
  identities: new Map<string, { email: string; verified: boolean }>(),
}));
vi.mock('@clerk/backend', () => ({
  createClerkClient: () => ({
    authenticateRequest: async (request: Request) => {
      const id = request.headers.get('authorization')?.replace('Bearer ', '');
      return {
        isAuthenticated: Boolean(id && mocked.identities.has(id)),
        toAuth: () => ({ userId: id }),
      };
    },
    users: {
      getUser: async (id: string) => {
        const identity = mocked.identities.get(id)!;
        return {
          firstName: 'Finance',
          primaryEmailAddressId: 'primary',
          emailAddresses: [
            {
              id: 'primary',
              emailAddress: identity.email,
              verification: { status: identity.verified ? 'verified' : 'unverified' },
            },
          ],
        };
      },
    },
  }),
}));

const pg = new PGlite();
const db = drizzle(pg);
const config = loadConfig({
  APP_ENV: 'test',
  DATABASE_URL: 'postgres://unused',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'internal-secret',
  TELEPHONY_PROVIDER: 'fake',
  LLM_PROVIDER: 'fake',
  SPEECH_PROVIDER: 'fake',
  TTS_PROVIDER: 'fake',
  CLERK_SECRET_KEY: 'test-clerk-key',
});
let app: Awaited<ReturnType<typeof buildApp>>;
let workspace: string;
let otherWorkspace: string;
const admin = { authorization: 'Bearer admin-account' };
const other = { authorization: 'Bearer workspace-owner', 'x-platform-admin': 'true' };
const reportUrl = '/api/v1/admin/finance?days=7';

beforeAll(async () => {
  const migrations = fileURLToPath(new URL('../../../packages/database/drizzle/', import.meta.url));
  for (const name of readdirSync(migrations)
    .filter((file) => file.endsWith('.sql'))
    .sort()) {
    await pg.exec(readFileSync(migrations + name, 'utf8'));
  }
  app = await buildApp(config, db as never);
  mocked.identities.set('admin-account', { email: adminEmail, verified: true });
  mocked.identities.set('workspace-owner', { email: 'workspace@example.test', verified: true });
  const me = await app.inject({ url: '/api/v1/me', headers: admin });
  expect(me.json()).toMatchObject({ email: adminEmail, platformAdmin: true });
  workspace = me.json().organisationId;
  otherWorkspace = (await app.inject({ url: '/api/v1/me', headers: other })).json().organisationId;
}, 30000);

afterAll(async () => {
  await app?.close();
  await pg.close();
});

it('requires a current verified Clerk primary email for all platform finance routes', async () => {
  expect((await app.inject({ url: reportUrl })).statusCode).toBe(401);
  expect((await app.inject({ url: '/api/v1/me', headers: other })).json()).toMatchObject({
    role: 'OWNER',
    platformAdmin: false,
  });
  expect((await app.inject({ url: reportUrl, headers: other })).statusCode).toBe(403);
  for (const profile of [
    { email: adminEmail, verified: false },
    { email: 'different@example.test', verified: true },
  ]) {
    mocked.identities.set('admin-account', profile);
    try {
      expect((await app.inject({ url: '/api/v1/me', headers: admin })).json().platformAdmin).toBe(
        false,
      );
      expect((await app.inject({ url: reportUrl, headers: admin })).statusCode).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/admin/expenses',
            headers: admin,
            payload: {},
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      mocked.identities.set('admin-account', { email: adminEmail, verified: true });
    }
  }
  const passwordApp = await buildApp({ ...config, CLERK_SECRET_KEY: '' }, db as never);
  try {
    const existing = (await db.select().from(schema.user)).find((row) => row.email === adminEmail)!;
    await db.insert(schema.session).values({
      id: 'legacy-admin-session',
      userId: existing.id,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const cookies = { voice_session: 'legacy-admin-session' };
    expect((await passwordApp.inject({ url: '/api/v1/me', cookies })).json().platformAdmin).toBe(
      false,
    );
    expect((await passwordApp.inject({ url: reportUrl, cookies })).statusCode).toBe(403);
  } finally {
    await passwordApp.close();
  }
});

it('reports only finalized credits for each workspace and totals receipts and costs across workspaces', async () => {
  const now = new Date();
  const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  const yesterday = new Date(new Date(`${today}T00:00:00+05:30`).getTime() - 1);
  const old = new Date(now.getTime() - 20 * 86_400_000);
  const orders = {
    organisationId: workspace,
    createdBy: 'owner',
    credits: 300,
    amountMinor: 30000,
  };
  await db.insert(schema.creditOrder).values([
    {
      ...orders,
      id: 'paid-inr',
      currency: 'INR',
      status: 'paid',
      paidAt: now,
      paidAmountMinor: 35400,
      paymentMode: 'live_mode',
    },
    {
      ...orders,
      id: 'old-usd',
      organisationId: otherWorkspace,
      currency: 'USD',
      status: 'paid',
      paidAt: yesterday,
      amountMinor: 300,
    },
    {
      ...orders,
      id: 'paid-test',
      currency: 'INR',
      status: 'paid',
      paidAt: now,
      paidAmountMinor: 90000,
      paymentMode: 'test_mode',
    },
    { ...orders, id: 'pending-inr', currency: 'INR', status: 'pending' },
    { ...orders, id: 'outside-range', currency: 'INR', status: 'paid', paidAt: old },
  ]);
  const call = { organisationId: workspace };
  await db.insert(schema.callAttempt).values([
    { ...call, id: 'settled-call', idempotencyKey: 'settled-call' },
    { ...call, id: 'held-call', idempotencyKey: 'held-call' },
    { organisationId: otherWorkspace, id: 'other-call', idempotencyKey: 'other-call' },
  ]);
  const reserve = { ...call, reservedUnits: 1500, unitsPerSecond: 5 };
  await db.insert(schema.callCreditHold).values([
    { ...reserve, callId: 'settled-call', billedUnits: 315, settledAt: now },
    { ...reserve, callId: 'held-call' },
    {
      ...reserve,
      organisationId: otherWorkspace,
      callId: 'other-call',
      billedUnits: 300,
      settledAt: now,
    },
  ]);
  const number = { organisationId: workspace, credits: 300, e164: '+919876543210', createdAt: now };
  await db.insert(schema.numberPurchase).values([
    { ...number, id: 'number-purchased', idempotencyKey: 'number-purchased', status: 'succeeded' },
    {
      ...number,
      id: 'number-pending',
      e164: '+919876543211',
      idempotencyKey: 'number-pending',
      status: 'pending',
    },
  ]);
  await db.insert(schema.numberRequest).values({
    id: 'fulfilled',
    organisationId: otherWorkspace,
    credits: 300,
    country: 'IN',
    status: 'fulfilled',
    idempotencyKey: 'fulfilled',
    resolvedAt: now,
  });
  const usage = {
    organisationId: otherWorkspace,
    category: 'stt_seconds',
    quantity: 60,
    unit: 'seconds',
    price: 0.008,
    createdAt: now,
  };
  await db.insert(schema.usageLedgerEntry).values([
    { ...usage, id: 'metered-usage', provider: 'sarvam', cost: 0.48 },
    { ...usage, id: 'fake-usage', provider: 'fake', cost: 50 },
  ]);
  const expense = {
    id: '8bf226ea-c10b-4b81-806d-e56b97aa67eb',
    incurredOn: today,
    currency: 'INR',
    category: 'hosting',
    amountMinor: 12000,
    description: 'Compute',
  };
  const post = { method: 'POST' as const, url: '/api/v1/admin/expenses', payload: expense };
  expect((await app.inject({ ...post, headers: other })).statusCode).toBe(403);
  expect((await app.inject({ ...post, headers: admin })).statusCode).toBe(200);
  expect((await app.inject({ ...post, headers: admin })).statusCode).toBe(200);
  expect(
    (await app.inject({ ...post, headers: admin, payload: { ...expense, amountMinor: 500 } }))
      .statusCode,
  ).toBe(409);
  expect(
    (
      await app.inject({
        ...post,
        headers: admin,
        payload: { ...expense, incurredOn: '2026-02-31' },
      })
    ).statusCode,
  ).toBe(400);

  const customer = await app.inject({ url: '/api/v1/analytics/overview', headers: other });
  expect(customer.json().creditUsage).toEqual({ calls: 5, numbers: 300, crm: 0, total: 305 });
  const own = await app.inject({ url: '/api/v1/analytics/overview', headers: admin });
  expect(own.json().creditUsage).toEqual({ calls: 5.25, numbers: 300, crm: 0, total: 305.25 });

  const response = await app.inject({ url: reportUrl, headers: admin });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  const report = response.json();
  expect(report.days).toHaveLength(7);
  expect(report.days.at(-2).receipts).toEqual({ USD: 300 });
  expect(report.days.at(-1)).toMatchObject({
    day: today,
    receipts: { INR: 35400 },
    costs: { INR: 12048 },
    creditsSold: 300,
    creditsUsed: 610.25,
  });
  expect(report.estimatedPayments).toBe(1);
  expect(report.unclassifiedPayments).toBe(1);
  expect(report.expenses).toEqual([expense]);
});
