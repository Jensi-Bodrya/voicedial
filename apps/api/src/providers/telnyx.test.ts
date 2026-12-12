import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, liveProviderGaps } from '../config.js';
import { createTelephony, telephonyProviderForDestination } from './factory.js';
import {
  TelnyxEvent,
  TelnyxTelephony,
  telnyxEventStatus,
  telnyxMediaUrl,
  verifyTelnyxWebhook,
} from './telnyx.js';

const config = loadConfig({
  APP_ENV: 'test',
  DATABASE_URL: 'postgres://localhost/voice_test',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-phone-hmac',
  INTERNAL_SERVICE_TOKEN: 'test-internal',
  TELEPHONY_PROVIDER: 'auto',
  TELNYX_API_KEY: 'test-key',
  TELNYX_CONNECTION_ID: 'test-connection',
  TELNYX_MEDIA_WSS_URL: 'wss://realtime.example.com/media/telnyx/',
  TELNYX_FROM_NUMBER: '+12125550100',
});
const input = {
  toE164: '+442079460123',
  fromNumberId: '+12125550100',
  campaignContactId: 'contact',
  attemptNumber: 1,
  idempotencyKey: 'campaign:contact:1',
  statusCallbackUrl: 'https://api.example.com/api/v1/webhooks/telnyx',
  mediaFlowId: 'token',
  maxDurationSeconds: 180,
  record: true,
};
afterEach(() => vi.restoreAllMocks());

describe('Telnyx outbound adapter', () => {
  it('routes India to Plivo and international numbers to Telnyx', () => {
    expect(telephonyProviderForDestination(config, '+919123456789')).toBe('plivo');
    for (const to of ['+12125550123', '+442079460123', '+61412345678']) {
      expect(telephonyProviderForDestination(config, to)).toBe('telnyx');
    }
    expect(createTelephony(config, 'telnyx')).toBeInstanceOf(TelnyxTelephony);
  });

  it('sends bidirectional PCMU audio, caller ID, callbacks, limits, and stable command IDs', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ data: { call_control_id: 'v3:call/id' } }));
    const tel = new TelnyxTelephony(config);
    expect(await tel.startOutboundCall(input)).toMatchObject({
      providerCallId: 'v3:call/id',
      status: 'initiated',
    });
    await tel.startOutboundCall(input);
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.telnyx.com/v2/calls');
    expect(body).toMatchObject({
      connection_id: 'test-connection',
      to: input.toE164,
      from: input.fromNumberId,
      webhook_url: input.statusCallbackUrl,
      stream_url: 'wss://realtime.example.com/media/telnyx/token',
      stream_track: 'inbound_track',
      stream_codec: 'PCMU',
      stream_bidirectional_mode: 'rtp',
      stream_bidirectional_codec: 'PCMU',
      time_limit_secs: 180,
      record: 'record-from-answer',
    });
    expect(body.command_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).command_id).toBe(body.command_id);
    expect(JSON.parse(Buffer.from(body.client_state, 'base64').toString())).toEqual({
      connectionToken: 'token',
    });
  });

  it('refuses Indian destinations before making a provider request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    await expect(
      new TelnyxTelephony(config).startOutboundCall({ ...input, toE164: '+919123456789' }),
    ).rejects.toThrow('use_plivo');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not leak provider response bodies and refuses missing call IDs', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('secret token and phone', { status: 401 }))
      .mockResolvedValueOnce(Response.json({ data: {} }));
    const tel = new TelnyxTelephony(config);
    await expect(tel.startOutboundCall(input)).rejects.toThrow(/^telnyx_request_failed:401$/);
    await expect(tel.startOutboundCall(input)).rejects.toThrow('missing_call_control_id');
  });

  it('keeps the Telnyx error code, title and detail without phone numbers', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json(
        { errors: [{ code: 'D13', title: 'Destination +1 857 707 7948 not allowed', detail: 'Enable: US' }] },
        { status: 403 },
      ),
    );
    await expect(new TelnyxTelephony(config).startOutboundCall(input)).rejects.toThrow(
      /^telnyx_request_failed:403:D13:Destination \[number\] not allowed - Enable - US$/,
    );
  });

  it('keeps the Telnyx detail when the title is empty', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ errors: [{ code: '10010', detail: 'You do not have permission.' }] }, { status: 403 }),
    );
    await expect(new TelnyxTelephony(config).startOutboundCall(input)).rejects.toThrow(
      /^telnyx_request_failed:403:10010:You do not have permission\.$/,
    );
  });

  it('issues hangup to the escaped call control ID', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ data: { result: 'ok' } }));
    await new TelnyxTelephony(config).hangup('v3:call/id');
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://api.telnyx.com/v2/calls/v3%3Acall%2Fid/actions/hangup',
    );
    expect(fetchMock.mock.calls[0]![1]?.method).toBe('POST');
  });

  it('requires a public WSS URL and reports Telnyx configuration gaps', () => {
    expect(() =>
      telnyxMediaUrl({ ...config, TELNYX_MEDIA_WSS_URL: 'http://localhost:8088' }, 'token'),
    ).toThrow('wss://');
    expect(
      liveProviderGaps({ ...config, TELEPHONY_PROVIDER: 'telnyx', TELNYX_API_KEY: '' }),
    ).toContain('TELNYX_API_KEY');
  });
});

describe('Telnyx webhook verification', () => {
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey
    .export({ type: 'spki', format: 'der' })
    .subarray(-32)
    .toString('base64');
  const raw = '{ "data": {"event_type":"call.answered"} }';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(`${timestamp}|${raw}`), keys.privateKey).toString(
    'base64',
  );

  it('verifies the original bytes and rejects tampering, stale timestamps, and invalid keys', () => {
    expect(verifyTelnyxWebhook(publicKey, raw, signature, timestamp)).toBe(true);
    expect(
      verifyTelnyxWebhook(publicKey, JSON.stringify(JSON.parse(raw)), signature, timestamp),
    ).toBe(false);
    expect(verifyTelnyxWebhook(publicKey, raw, signature, timestamp, Date.now() + 301_000)).toBe(
      false,
    );
    expect(verifyTelnyxWebhook(publicKey, raw, signature, 'NaN')).toBe(false);
    expect(verifyTelnyxWebhook('invalid', raw, signature, timestamp)).toBe(false);
  });

  it.each([
    ['call.initiated', undefined, 'initiated'],
    ['call.answered', undefined, 'answered'],
    ['call.hangup', 'normal_clearing', 'completed'],
    ['call.hangup', 'user_busy', 'busy'],
    ['call.hangup', 'timeout', 'no-answer'],
    ['call.hangup', 'call_rejected', 'failed'],
    ['call.hangup', 'originator_cancel', 'cancelled'],
    ['call.recording.saved', undefined, null],
  ])('maps %s / %s to %s', (event_type, hangup_cause, expected) => {
    const event = TelnyxEvent.parse({
      data: {
        id: 'event-id',
        event_type,
        occurred_at: new Date().toISOString(),
        payload: { call_control_id: 'call', hangup_cause },
      },
    });
    expect(telnyxEventStatus(event.data)).toBe(expected);
  });
});
