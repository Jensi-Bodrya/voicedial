import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { playbackUrl, recordingRef, telnyxRecordingKey } from './recordings.js';

const config = loadConfig({
  DATABASE_URL: 'postgres://unused',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'test-internal',
  TELNYX_API_KEY: 'test-telnyx-key',
});

function session(provider: string, recording?: Record<string, unknown>) {
  return {
    id: 'pss_1',
    callId: 'call_1',
    organisationId: 'org_1',
    provider,
    providerCallId: 'provider-call',
    streamId: null,
    connectionToken: null,
    rawConfigJson: recording ? { recording } : {},
    runtimeVersion: null,
    reconciliationState: 'closed',
    createdAt: new Date(),
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('finding a call recording', () => {
  it('keys a Telnyx recording by its id, else by call session, never by its expiring link', () => {
    expect(telnyxRecordingKey({ recording_id: 'r1', call_session_id: 's1' })).toBe('id:r1');
    expect(
      telnyxRecordingKey({ call_session_id: 's1', recording_urls: { wav: 'https://x/a.wav' } }),
    ).toBe('session:s1');
    expect(telnyxRecordingKey({ recording_urls: { wav: 'https://x/a.wav' } })).toBeNull();
  });

  it('prefers the recording row and falls back to the provider callback on older calls', () => {
    const row = {
      id: 'rec_1',
      callId: 'call_1',
      organisationId: 'org_1',
      provider: 'plivo',
      objectKey: 'https://media.plivo.com/a.wav',
      durationMs: 42_000,
      codec: 'wav',
      checksum: null,
      redactionStatus: 'none',
      retentionDate: null,
    };
    expect(recordingRef(row, session('plivo'))).toEqual({
      provider: 'plivo',
      objectKey: 'https://media.plivo.com/a.wav',
      durationMs: 42_000,
    });
    expect(recordingRef(undefined, session('plivo', { url: 'https://media.plivo.com/b.wav' }))).toEqual({
      provider: 'plivo',
      objectKey: 'https://media.plivo.com/b.wav',
    });
    expect(recordingRef(undefined, session('telnyx', { call_session_id: 's9' }))).toEqual({
      provider: 'telnyx',
      objectKey: 'session:s9',
    });
    expect(recordingRef(undefined, session('plivo'))).toBeNull();
    expect(recordingRef(undefined, undefined)).toBeNull();
  });
});

describe('a playable link', () => {
  it('uses the stored Plivo URL as it is and refuses anything that is not https', async () => {
    const fetcher = vi.fn();
    expect(
      await playbackUrl(config, { provider: 'plivo', objectKey: 'https://media.plivo.com/a.wav' }, fetcher),
    ).toBe('https://media.plivo.com/a.wav');
    expect(
      await playbackUrl(config, { provider: 'plivo', objectKey: 'javascript:alert(1)' }, fetcher),
    ).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('asks Telnyx for a fresh link by recording id', async () => {
    const fetcher = vi.fn(async () =>
      json({ data: { download_urls: { wav: 'https://signed.example/r1.wav' } } }),
    );
    expect(await playbackUrl(config, { provider: 'telnyx', objectKey: 'id:r1' }, fetcher)).toBe(
      'https://signed.example/r1.wav',
    );
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.telnyx.com/v2/recordings/r1',
      expect.objectContaining({ headers: { Authorization: 'Bearer test-telnyx-key' } }),
    );
  });

  it('finds a Telnyx recording by call session when the event carried no id', async () => {
    const fetcher = vi.fn(async () =>
      json({ data: [{ download_urls: { mp3: 'https://signed.example/s1.mp3' } }] }),
    );
    expect(await playbackUrl(config, { provider: 'telnyx', objectKey: 'session:s1' }, fetcher)).toBe(
      'https://signed.example/s1.mp3',
    );
    expect(fetcher).toHaveBeenCalledWith(
      'https://api.telnyx.com/v2/recordings?filter[call_session_id]=s1&page[size]=1',
      expect.anything(),
    );
  });

  it('reports a Telnyx failure and returns nothing when no recording matches', async () => {
    await expect(
      playbackUrl(config, { provider: 'telnyx', objectKey: 'id:r1' }, async () => json({}, 404)),
    ).rejects.toThrow('telnyx_recording_lookup_failed:404');
    expect(
      await playbackUrl(config, { provider: 'telnyx', objectKey: 'session:s1' }, async () =>
        json({ data: [] }),
      ),
    ).toBeNull();
    expect(
      await playbackUrl({ ...config, TELNYX_API_KEY: '' }, { provider: 'telnyx', objectKey: 'id:r1' }),
    ).toBeNull();
    expect(await playbackUrl(config, { provider: 'exotel', objectKey: 'x' })).toBeNull();
  });
});
