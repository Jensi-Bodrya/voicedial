import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { registerPlivoWebhooks } from './plivo-webhook.js';
import { plivoSignature } from './providers/plivo.js';

const config = loadConfig({
  DATABASE_URL: 'postgres://unused',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'test-internal',
  PLIVO_AUTH_TOKEN: 'test-plivo-secret',
});
const base = 'https://www.vanidial.com';
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(authToken = config.PLIVO_AUTH_TOKEN) {
  const app = Fastify();
  apps.push(app);
  await app.register(formbody);
  const select = vi.fn(() => ({ from: () => ({ where: async () => [] }) }));
  registerPlivoWebhooks(app, { ...config, PLIVO_AUTH_TOKEN: authToken }, { select } as never, base);
  return { app, select };
}

function signed(event: string, params: Record<string, string>, query = '') {
  const url = `/api/v1/webhooks/plivo/${event}${query}`;
  return {
    method: 'POST' as const,
    url,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-plivo-signature-v3-nonce': 'request-nonce',
      'x-plivo-signature-v3': plivoSignature(
        config.PLIVO_AUTH_TOKEN,
        base + url,
        'request-nonce',
        params,
      ),
    },
    payload: new URLSearchParams(params).toString(),
  };
}

function sessionDb(rawConfigJson: Record<string, unknown>) {
  const session = {
    id: 'pss_1',
    callId: 'call_1',
    organisationId: 'org_1',
    provider: 'plivo',
    providerCallId: 'call-uuid',
    connectionToken: 'tok_1',
    reconciliationState: 'open',
    rawConfigJson,
  };
  const traces: unknown[] = [];
  const db = {
    select: () => ({ from: () => ({ where: async () => [session] }) }),
    insert: () => ({ values: async (row: unknown) => void traces.push(row) }),
  };
  return { db, traces };
}

describe('retrying a stream that never connected', () => {
  async function redirectAfterStream(rawConfigJson: Record<string, unknown>) {
    const app = Fastify();
    apps.push(app);
    await app.register(formbody);
    const { db, traces } = sessionDb(rawConfigJson);
    registerPlivoWebhooks(app, { ...config, PLIVO_MEDIA_WSS_URL: 'wss://realtime.example.com' }, db as never, base);
    const res = await app.inject(signed('answer', { CallUUID: 'call-uuid' }, '?token=tok_1&record=false&attempt=2'));
    return { res, traces };
  }

  it('streams again when no audio ever flowed, and records the retry', async () => {
    const { res, traces } = await redirectAfterStream({});
    expect(res.body).toContain('wss://realtime.example.com/media/plivo/tok_1');
    expect(res.body).toContain('stream-status?attempt=2');
    expect(res.body).not.toContain('<Redirect');
    expect(traces).toEqual([expect.objectContaining({ callId: 'call_1', event: 'stream_retry' })]);
  });

  it('hangs up when the stream had connected, because the call is simply over', async () => {
    const { res, traces } = await redirectAfterStream({ mediaStarted: true });
    expect(res.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    expect(traces).toEqual([]);
  });
});

describe('Plivo HTTP callback boundary', () => {
  it('rejects missing credentials before querying sessions', async () => {
    const { app, select } = await setup('');
    const res = await app.inject(signed('answer', { CallUUID: 'call' }));
    expect(res.statusCode).toBe(503);
    expect(select).not.toHaveBeenCalled();
  });

  it('requires V3 signatures on every callback endpoint', async () => {
    const { app, select } = await setup();
    for (const event of ['answer', 'hangup', 'fallback', 'status', 'stream-status', 'recording']) {
      const request = signed(event, { CallUUID: 'call' });
      request.headers['x-plivo-signature-v3'] = 'tampered';
      expect((await app.inject(request)).statusCode).toBe(401);
    }
    expect(select).not.toHaveBeenCalled();
  });

  it('validates the public canonical URL behind a proxy and hangs up unknown inbound calls', async () => {
    const { app } = await setup();
    const res = await app.inject({
      ...signed('answer', { CallUUID: 'call', Direction: 'inbound' }),
      headers: {
        ...signed('answer', { CallUUID: 'call', Direction: 'inbound' }).headers,
        host: 'internal-proxy.local',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/xml');
    expect(res.body).toContain('<Hangup/>');
    expect(res.body).not.toContain('<Stream');
  });

  it('protects callback query parameters and payloads from tampering', async () => {
    const { app, select } = await setup();
    const request = signed('answer', { CallUUID: 'call' }, '?token=original');
    expect(
      (await app.inject({ ...request, url: request.url.replace('original', 'changed') }))
        .statusCode,
    ).toBe(401);
    expect((await app.inject({ ...request, payload: 'CallUUID=changed' })).statusCode).toBe(401);
    expect(select).not.toHaveBeenCalled();
  });

  it('acknowledges unrelated signed events without creating a call', async () => {
    const { app, select } = await setup();
    const res = await app.inject(
      signed('hangup', { CallUUID: 'unrelated', CallStatus: 'completed' }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, ignored: true });
    expect(select).toHaveBeenCalledOnce();
  });

  it('refuses events without CallUUID and malformed bodies', async () => {
    const { app, select } = await setup();
    expect((await app.inject(signed('answer', { From: '919123456789' }))).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/webhooks/plivo/answer',
          payload: { CallUUID: { nested: true } },
        })
      ).statusCode,
    ).toBe(400);
    expect(select).not.toHaveBeenCalled();
  });
});
