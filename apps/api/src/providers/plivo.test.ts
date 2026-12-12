import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, liveProviderGaps } from '../config.js';
import { createTelephony, telephonyProviderForDestination } from './factory.js';
import {
  PlivoTelephony,
  plivoAnswerXml,
  plivoCallStatus,
  plivoMediaUrl,
  plivoSignature,
  verifyPlivoWebhook,
} from './plivo.js';

const config = loadConfig({
  APP_ENV: 'test',
  DATABASE_URL: 'postgres://localhost/unused',
  AUTH_SECRET: 'test-auth',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'test-token',
  TELEPHONY_PROVIDER: 'auto',
  PLIVO_AUTH_ID: 'MA-test',
  PLIVO_AUTH_TOKEN: 'test-secret',
  PLIVO_MEDIA_WSS_URL: 'wss://realtime.example.com/media/plivo/',
});
const input = {
  toE164: '+919123456789',
  fromNumberId: '+918012345678',
  campaignContactId: 'contact',
  attemptNumber: 1,
  idempotencyKey: 'campaign:contact:1',
  statusCallbackUrl: 'https://www.vanidial.com/api/v1/webhooks/plivo/status',
  mediaFlowId: 'session-token',
  maxDurationSeconds: 180,
  record: true,
};
afterEach(() => vi.restoreAllMocks());

describe('Plivo India calls', () => {
  it('routes +91 calls to Plivo and keeps explicit Exotel and international routing', () => {
    expect(telephonyProviderForDestination(config, input.toE164)).toBe('plivo');
    expect(telephonyProviderForDestination(config, '+12125550123')).toBe('telnyx');
    expect(
      telephonyProviderForDestination({ ...config, TELEPHONY_PROVIDER: 'exotel' }, input.toE164),
    ).toBe('exotel');
    expect(createTelephony(config, 'plivo')).toBeInstanceOf(PlivoTelephony);
    expect(() => createTelephony({ ...config, PLIVO_AUTH_TOKEN: '' }, 'plivo')).toThrow(
      'credentials',
    );
    expect(liveProviderGaps({ ...config, PLIVO_AUTH_TOKEN: '' })).toContain('PLIVO_AUTH_TOKEN');
    expect(liveProviderGaps(config)).not.toContain('EXOTEL_API_KEY');
  });

  it('creates a bounded domestic call with signed-callback destinations and a distinct request ID', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ request_uuid: 'request-uuid' }));
    const result = await new PlivoTelephony(config).startOutboundCall(input);
    expect(result.providerCallId).toBe('request:request-uuid');
    const [url, options] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.plivo.com/v1/Account/MA-test/Call/');
    expect(options?.method).toBe('POST');
    expect(options?.headers).toMatchObject({
      Authorization: `Basic ${Buffer.from('MA-test:test-secret').toString('base64')}`,
    });
    expect(JSON.parse(String(options?.body))).toMatchObject({
      from: input.fromNumberId,
      to: input.toE164,
      time_limit: 180,
      ring_timeout: 30,
      answer_url:
        'https://www.vanidial.com/api/v1/webhooks/plivo/answer?token=session-token&record=true',
      hangup_url: 'https://www.vanidial.com/api/v1/webhooks/plivo/hangup?token=session-token',
      fallback_url: 'https://www.vanidial.com/api/v1/webhooks/plivo/fallback?token=session-token',
    });
  });

  it('refuses non-Indian caller IDs/destinations and invalid media URLs before dialing', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    await expect(
      new PlivoTelephony(config).startOutboundCall({ ...input, toE164: '+12125550123' }),
    ).rejects.toThrow('india_numbers');
    await expect(
      new PlivoTelephony(config).startOutboundCall({ ...input, fromNumberId: '+12125550123' }),
    ).rejects.toThrow('india_numbers');
    await expect(
      new PlivoTelephony({ ...config, PLIVO_MEDIA_WSS_URL: 'http://localhost' }).startOutboundCall(
        input,
      ),
    ).rejects.toThrow('wss://');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cancels request UUIDs and hangs up real CallUUIDs using separate APIs', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 204 }));
    const adapter = new PlivoTelephony(config);
    await adapter.hangup('request:queued/id');
    await adapter.hangup('live/id');
    expect(fetchMock.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
      ['https://api.plivo.com/v1/Account/MA-test/Request/queued%2Fid/', 'DELETE'],
      ['https://api.plivo.com/v1/Account/MA-test/Call/live%2Fid/', 'DELETE'],
    ]);
    await expect(adapter.hangup('')).rejects.toThrow('call_id_required');
  });

  it('retrieves active calls using the live endpoint and leaves pending requests unbound', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ call_status: 'in-progress', call_duration: 12 }));
    const adapter = new PlivoTelephony(config);
    expect(await adapter.getCall('request:queued')).toMatchObject({ status: 'initiated' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await adapter.getCall('live-call')).toMatchObject({
      status: 'answered',
      durationSeconds: 12,
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://api.plivo.com/v1/Account/MA-test/Call/live-call/?status=live',
    );
  });

  it('redacts provider errors and refuses responses without a request UUID', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('secret phone and token', { status: 401 }))
      .mockResolvedValueOnce(Response.json({}));
    const adapter = new PlivoTelephony(config);
    await expect(adapter.startOutboundCall(input)).rejects.toThrow(/^plivo_request_failed:401$/);
    await expect(adapter.startOutboundCall(input)).rejects.toThrow('missing_request_uuid');
  });

  it('returns mu-law bidirectional XML, a tokenized WSS URL, recording callback and a final hangup', () => {
    const xml = plivoAnswerXml(config, 'token&value', 'https://www.vanidial.com', true);
    expect(xml).toContain('contentType="audio/x-mulaw;rate=8000"');
    expect(xml).toContain('bidirectional="true" keepCallAlive="true" audioTrack="inbound"');
    expect(xml).toContain('wss://realtime.example.com/media/plivo/token%26value');
    expect(xml).toContain('recordSession="true"');
    expect(xml).toContain('/plivo/recording');
    expect(xml.endsWith('</Stream><Hangup/></Response>')).toBe(true);
    expect(plivoAnswerXml(config, 'token', 'https://api.example.com')).not.toContain('<Record');
  });

  it('retries a stream that could not connect once, instead of hanging up', () => {
    const first = plivoAnswerXml(config, 'tok_1', 'https://api.example.com', true, true);
    expect(first).toContain('/plivo/stream-status?attempt=1');
    expect(first.endsWith(
      '</Stream><Redirect method="POST">https://api.example.com/api/v1/webhooks/plivo/answer?token=tok_1&amp;record=false&amp;attempt=2</Redirect></Response>',
    )).toBe(true);
    const retry = plivoAnswerXml(config, 'tok_1', 'https://api.example.com');
    expect(retry).toContain('/plivo/stream-status?attempt=2');
    expect(retry).not.toContain('<Redirect');
    expect(retry.endsWith('</Stream><Hangup/></Response>')).toBe(true);
    expect(
      plivoMediaUrl(
        {
          ...config,
          PLIVO_MEDIA_WSS_URL: '',
          REALTIME_PUBLIC_WSS_URL: 'wss://realtime.example.com/media/exotel',
        },
        'token',
      ),
    ).toBe('wss://realtime.example.com/media/plivo/token');
  });

  it.each([
    [{ CallStatus: 'in-progress' }, 'answered'],
    [{ CallStatus: 'completed', HangupCauseName: 'NORMAL_CLEARING' }, 'completed'],
    [{ CallStatus: 'completed', HangupCauseName: 'USER_BUSY' }, 'busy'],
    [{ CallStatus: 'completed', HangupCauseName: 'NO_ANSWER' }, 'no-answer'],
    [{ CallStatus: 'completed', HangupCauseName: 'CALL_REJECTED' }, 'failed'],
    [{ CallStatus: 'completed', HangupCauseName: 'ORIGINATOR_CANCEL' }, 'cancelled'],
  ])('maps Plivo status %j to %s', (params, status) => {
    expect(plivoCallStatus(params)).toBe(status);
  });
});

describe('Plivo V3 signatures', () => {
  const params = { From: '+919123456789', CallUUID: 'call-id', CallStatus: 'in-progress' };
  it.each([
    [
      'https://www.vanidial.com/answer',
      'https://www.vanidial.com/answer?CallStatusin-progressCallUUIDcall-idFrom+919123456789.nonce',
    ],
    [
      'https://www.vanidial.com/answer?z=2&token=a%2Bb&z=1',
      'https://www.vanidial.com/answer?token=a+b&z=1&z=2.CallStatusin-progressCallUUIDcall-idFrom+919123456789.nonce',
    ],
  ])('matches the official SDK canonical string for %s', (url, canonical) => {
    const signature = createHmac('sha256', 'secret').update(canonical).digest('base64');
    expect(plivoSignature('secret', url, 'nonce', params)).toBe(signature);
    expect(verifyPlivoWebhook('secret', url, 'nonce', `old-signature,${signature}`, params)).toBe(
      true,
    );
    expect(
      verifyPlivoWebhook('secret', url, 'nonce', signature, { ...params, From: 'tampered' }),
    ).toBe(false);
    expect(
      verifyPlivoWebhook(
        'secret',
        url.replace('vanidial.com', 'attacker.com'),
        'nonce',
        signature,
        params,
      ),
    ).toBe(false);
    expect(verifyPlivoWebhook('', url, 'nonce', signature, params)).toBe(false);
  });
});
