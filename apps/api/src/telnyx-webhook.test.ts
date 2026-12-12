import { agentBusinessFixture } from '@voice/test-fixtures';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  callAttempt,
  createDb,
  organisation,
  providerSession,
  providerWebhookReceipt,
  recording,
} from '@voice/database';
import { sessionCookie, tryCreateTestApp, type TestApp } from './test-app.js';

let ctx: TestApp | undefined;
let database: ReturnType<typeof createDb> | undefined;
const keys = generateKeyPairSync('ed25519');
const prefix = randomUUID();
const orgId = `telnyx-org-${prefix}`;

beforeAll(async () => {
  ctx = await tryCreateTestApp();
  if (!ctx) return;
  ctx.config.TELNYX_PUBLIC_KEY = keys.publicKey
    .export({ type: 'spki', format: 'der' })
    .subarray(-32)
    .toString('base64');
  database = createDb(ctx.config.DATABASE_URL);
  await database.db.insert(organisation).values({ id: orgId, name: 'Telnyx webhook test' });
}, 60_000);

afterAll(async () => {
  await database?.client.end({ timeout: 5 });
  await ctx?.close();
});

async function seedCall() {
  const id = randomUUID();
  const callId = `call-${id}`;
  const providerCallId = `v3:${id}`;
  const token = `token-${id}`;
  await database!.db.insert(callAttempt).values({
    id: callId,
    organisationId: orgId,
    provider: 'telnyx',
    providerCallId,
    idempotencyKey: id,
    state: 'REQUESTED',
  });
  await database!.db.insert(providerSession).values({
    id: `session-${id}`,
    callId,
    organisationId: orgId,
    provider: 'telnyx',
    providerCallId,
    connectionToken: token,
  });
  return { callId, providerCallId, token };
}

function webhook(
  event_type: string,
  providerCallId: string,
  extra: Record<string, unknown> = {},
  eventId = randomUUID(),
) {
  const body = JSON.stringify(
    {
      data: {
        id: eventId,
        event_type,
        occurred_at: new Date().toISOString(),
        payload: { call_control_id: providerCallId, ...extra },
      },
    },
    null,
    2,
  );
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    method: 'POST' as const,
    url: '/api/v1/webhooks/telnyx',
    payload: body,
    headers: {
      'content-type': 'application/json',
      'telnyx-timestamp': timestamp,
      'telnyx-signature-ed25519': sign(
        null,
        Buffer.from(`${timestamp}|${body}`),
        keys.privateKey,
      ).toString('base64'),
    },
  };
}

describe('Telnyx webhook lifecycle (PostgreSQL)', () => {
  it('routes live test calls by country, uses separate caller IDs, and survives an early answered webhook', async ({
    skip,
  }) => {
    if (!ctx) skip();
    const originalConfig = { ...ctx!.config };
    Object.assign(ctx!.config, {
      TELEPHONY_PROVIDER: 'auto',
      EXOTEL_ACCOUNT_SID: 'account',
      EXOTEL_API_KEY: 'key',
      EXOTEL_API_TOKEN: 'token',
      EXOTEL_CALL_FLOW_ID: 'flow',
      EXOTEL_FROM_NUMBER: '',
      PLIVO_AUTH_ID: 'plivo-account',
      PLIVO_AUTH_TOKEN: 'plivo-token',
      PLIVO_FROM_NUMBER: '',
      PLIVO_MEDIA_WSS_URL: 'wss://media.example.com',
      TELNYX_FROM_NUMBER: '',
      TELNYX_API_KEY: 'key',
      TELNYX_CONNECTION_ID: 'application',
      TELNYX_MEDIA_WSS_URL: 'wss://media.example.com',
      TEST_CALLEE_ALLOWLIST: '+442079460123,+919111112222',
    });
    const registration = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: `routing-${prefix}@voice.test`,
        password: 'test-password-123',
        name: 'Owner',
        organisationName: 'Routing',
      },
    });
    const cookies = { voice_session: sessionCookie(registration)! };
    const funded = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/internal/plan/provision',
      headers: { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN },
      payload: {
        organisationId: registration.json().organisationId,
        reference: `routing-fixture-${prefix}`,
        credits: 100,
      },
    });
    expect(funded.statusCode, funded.body).toBe(200);
    const fakeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) === 'https://api.telnyx.com/v2/calls') {
        const body = JSON.parse(String(init?.body));
        expect(body.from).toBe('+12125550100');
        expect(body.webhook_url).toMatch(/\/api\/v1\/webhooks\/telnyx$/);
        const token = body.stream_url.split('/').at(-1);
        const [session] = await database!.db
          .select()
          .from(providerSession)
          .where(eq(providerSession.connectionToken, token));
        expect(session?.provider).toBe('telnyx');
        const res = await ctx!.app.inject(
          webhook('call.answered', `v3:routed-${prefix}`, { client_state: body.client_state }),
        );
        expect(res.statusCode).toBe(200);
        return Response.json({ data: { call_control_id: `v3:routed-${prefix}` } });
      }
      if (String(url).includes('/Calls/connect.json')) {
        expect(new URLSearchParams(String(init?.body)).get('From')).toBe('+919222223333');
        return Response.json({ Call: { Sid: `exotel-routed-${prefix}`, Status: 'queued' } });
      }
      if (String(url) === 'https://api.plivo.com/v1/Account/plivo-account/Call/') {
        const body = JSON.parse(String(init?.body));
        expect(body.from).toBe('+919333334444');
        expect(body.answer_url).toMatch(/\/api\/v1\/webhooks\/plivo\/answer\?token=/);
        return Response.json({ request_uuid: `plivo-routed-${prefix}` });
      }
      throw new Error(`Unexpected provider request: ${url}`);
    });
    try {
      for (const [provider, e164] of [
        ['telnyx', '+12125550100'],
        ['exotel', '+919222223333'],
        ['plivo', '+919333334444'],
      ]) {
        expect(
          (
            await ctx!.app.inject({
              method: 'POST',
              url: '/api/v1/internal/caller-ids',
              headers: { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN },
              payload: { organisationId: registration.json().organisationId, provider, e164 },
            })
          ).statusCode,
        ).toBe(200);
      }
      const numbers = await ctx!.app.inject({
        method: 'GET',
        url: '/api/v1/phone-numbers',
        cookies,
      });
      expect(numbers.json().numbers).toHaveLength(3);
      const agent = await ctx!.app.inject({
        method: 'POST',
        url: '/api/v1/agents',
        cookies,
        payload: {
          name: 'Routing test',
          templateKey: 'customer_feedback',
          business: { ...agentBusinessFixture, useCase: 'customer_feedback' },
        },
      });
      expect(
        (
          await ctx!.app.inject({
            method: 'POST',
            url: `/api/v1/agents/${agent.json().id}/publish`,
            cookies,
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      for (const [toE164, provider, expectedState, mode] of [
        ['+442079460123', 'telnyx', 'ANSWERED', 'auto'],
        ['+919111112222', 'plivo', 'REQUESTED', 'auto'],
        ['+919111112222', 'exotel', 'REQUESTED', 'exotel'],
      ] as const) {
        ctx!.config.TELEPHONY_PROVIDER = mode;
        const res = await ctx!.app.inject({
          method: 'POST',
          url: '/api/v1/calls/test',
          cookies,
          payload: { toE164, agentId: agent.json().id },
        });
        expect(res.statusCode, res.body).toBe(200);
        const [call] = await database!.db
          .select()
          .from(callAttempt)
          .where(eq(callAttempt.id, res.json().callId));
        expect(call).toMatchObject({ provider, state: expectedState });
        expect(call!.startedAt).toBeInstanceOf(Date);
      }
    } finally {
      fakeFetch.mockRestore();
      Object.assign(ctx!.config, originalConfig);
    }
  });

  it('rejects unsigned and altered requests before changing calls', async ({ skip }) => {
    if (!ctx) skip();
    const call = await seedCall();
    expect(
      (await ctx!.app.inject({ method: 'POST', url: '/api/v1/webhooks/telnyx', payload: {} }))
        .statusCode,
    ).toBe(401);
    const request = webhook('call.answered', call.providerCallId);
    expect((await ctx!.app.inject({ ...request, payload: request.payload + ' ' })).statusCode).toBe(
      401,
    );
    const [row] = await database!.db
      .select()
      .from(callAttempt)
      .where(eq(callAttempt.id, call.callId));
    expect(row!.state).toBe('REQUESTED');
  });

  it('accepts raw signed JSON, deduplicates concurrent retries, and ignores late initiated events', async ({
    skip,
  }) => {
    if (!ctx) skip();
    const call = await seedCall();
    const request = webhook('call.answered', call.providerCallId);
    const responses = await Promise.all([ctx!.app.inject(request), ctx!.app.inject(request)]);
    expect(responses.map((res) => res.statusCode)).toEqual([200, 200]);
    expect((await ctx!.app.inject(webhook('call.initiated', call.providerCallId))).statusCode).toBe(
      200,
    );
    const [row] = await database!.db
      .select()
      .from(callAttempt)
      .where(eq(callAttempt.id, call.callId));
    expect(row!.state).toBe('ANSWERED');
    const receipts = await database!.db
      .select()
      .from(providerWebhookReceipt)
      .where(
        and(
          eq(providerWebhookReceipt.providerCallId, call.providerCallId),
          eq(providerWebhookReceipt.providerEventId, JSON.parse(request.payload).data.id),
        ),
      );
    expect(receipts).toHaveLength(1);
  });

  it('maps busy calls and preserves terminal state when answered arrives late', async ({
    skip,
  }) => {
    if (!ctx) skip();
    const call = await seedCall();
    await ctx!.app.inject(
      webhook('call.hangup', call.providerCallId, { hangup_cause: 'user_busy' }),
    );
    await ctx!.app.inject(webhook('call.answered', call.providerCallId));
    const [row] = await database!.db
      .select()
      .from(callAttempt)
      .where(eq(callAttempt.id, call.callId));
    const [sess] = await database!.db
      .select()
      .from(providerSession)
      .where(eq(providerSession.callId, call.callId));
    expect(row!.state).toBe('BUSY');
    expect(row!.endedAt).toBeInstanceOf(Date);
    expect(sess!.reconciliationState).toBe('closed');
  });

  it('correlates callbacks arriving before the dial response using client_state', async ({
    skip,
  }) => {
    if (!ctx) skip();
    const call = await seedCall();
    await database!.db
      .update(providerSession)
      .set({ providerCallId: `pending:${call.callId}` })
      .where(eq(providerSession.callId, call.callId));
    await database!.db
      .update(callAttempt)
      .set({ providerCallId: null, state: 'RESERVED' })
      .where(eq(callAttempt.id, call.callId));
    const request = webhook('call.initiated', call.providerCallId, {
      client_state: Buffer.from(JSON.stringify({ connectionToken: call.token })).toString('base64'),
    });
    expect((await ctx!.app.inject(request)).statusCode).toBe(200);
    const [row] = await database!.db
      .select()
      .from(callAttempt)
      .where(eq(callAttempt.id, call.callId));
    expect(row).toMatchObject({ providerCallId: call.providerCallId, state: 'INITIATED' });
  });

  it('keeps one recording per call, keyed so a fresh link can be fetched later', async ({
    skip,
  }) => {
    if (!ctx) skip();
    const call = await seedCall();
    const saved = {
      call_session_id: `session-${call.callId}`,
      recording_started_at: '2026-11-27T10:00:00.000Z',
      recording_ended_at: '2026-11-27T10:01:30.000Z',
      recording_urls: { wav: 'https://expiring.example/a.wav' },
    };
    await ctx!.app.inject(webhook('call.recording.saved', call.providerCallId, saved));
    await ctx!.app.inject(
      webhook('call.recording.saved', call.providerCallId, { ...saved, recording_id: 'rec-9' }),
    );
    const rows = await database!.db
      .select()
      .from(recording)
      .where(eq(recording.callId, call.callId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organisationId: orgId,
      provider: 'telnyx',
      objectKey: 'id:rec-9',
      durationMs: 90_000,
    });
  });

  it('acknowledges unrelated inbound calls without creating sessions', async ({ skip }) => {
    if (!ctx) skip();
    const res = await ctx!.app.inject(webhook('call.initiated', `v3:unknown-${randomUUID()}`));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, ignored: true });
  });
});
