import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import {
  createLiveKitPlaygroundOffer,
  livekitCreateDispatchPayload,
  livekitHttpBase,
  livekitPlaygroundConfigured,
  mintLiveKitAccessToken,
  probeLiveKitCloud,
  parsePlaygroundVoicePath,
  playgroundVoicePaths,
} from './livekit-playground.js';

function config(overrides: Record<string, string> = {}) {
  return loadConfig({
    APP_ENV: 'test',
    DATABASE_URL: 'postgres://voice:voice@localhost:5432/voice_test',
    AUTH_SECRET: 'test-auth-secret-change-me',
    ENCRYPTION_MASTER_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    PHONE_HMAC_KEY: 'test-phone-hmac-key',
    INTERNAL_SERVICE_TOKEN: 'test-internal-token',
    ALLOW_FAKE_PROVIDERS: 'true',
    TELEPHONY_PROVIDER: 'fake',
    ...overrides,
  });
}

describe('livekit playground', () => {
  it('keeps unknown voice paths on the cascaded production lane', () => {
    expect(parsePlaygroundVoicePath(undefined)).toBe('cascaded');
    expect(parsePlaygroundVoicePath('browser')).toBe('cascaded');
    expect(parsePlaygroundVoicePath('livekit')).toBe('livekit');
  });

  it('lists LiveKit with Sarvam TTS even when Cloud credentials are missing', () => {
    const paths = playgroundVoicePaths(config());
    expect(paths.defaultPath).toBe('cascaded');
    expect(paths.paths.map((path) => path.id)).toEqual(['cascaded', 'livekit']);
    expect(paths.paths[1]).toMatchObject({
      id: 'livekit',
      tts: 'sarvam',
      available: false,
      unavailableReason: 'livekit_not_configured',
    });
  });

  it('mints a LiveKit room token and keeps Sarvam as the playground TTS', () => {
    const ready = config({
      LIVEKIT_URL: 'wss://demo.livekit.cloud',
      LIVEKIT_API_KEY: 'devkey',
      LIVEKIT_API_SECRET: 'devsecret',
      LIVEKIT_AGENT_NAME: 'voice-native-experiment',
    });
    expect(livekitPlaygroundConfigured(ready)).toBe(true);
    expect(livekitHttpBase(ready.LIVEKIT_URL)).toBe('https://demo.livekit.cloud');
    const offer = createLiveKitPlaygroundOffer(ready, {
      callId: 'call_123',
      identity: 'browser-user',
      metadata: { voicePath: 'livekit', ttsProvider: 'sarvam' },
    });
    expect(offer).toMatchObject({
      url: 'wss://demo.livekit.cloud',
      roomName: 'playground-call_123',
      agentName: 'voice-native-experiment',
      ttsProvider: 'sarvam',
    });
    const token = mintLiveKitAccessToken({
      apiKey: 'devkey',
      apiSecret: 'devsecret',
      identity: 'browser-user',
      room: 'playground-call_123',
    });
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
      video?: { room?: string; roomJoin?: boolean };
    };
    expect(payload.video).toMatchObject({ room: 'playground-call_123', roomJoin: true });
  });

  it('posts CreateDispatch as a flat LiveKit request, not a nested dispatch wrapper', () => {
    const ready = config({
      LIVEKIT_URL: 'wss://demo.livekit.cloud',
      LIVEKIT_API_KEY: 'devkey',
      LIVEKIT_API_SECRET: 'devsecret',
      LIVEKIT_AGENT_NAME: 'voice-native-experiment',
    });
    const offer = createLiveKitPlaygroundOffer(ready, {
      callId: 'call_123',
      identity: 'browser-user',
      metadata: { voicePath: 'livekit' },
    });
    expect(livekitCreateDispatchPayload(offer!, { mode: 'playground', callId: 'call_123' })).toEqual({
      agent_name: 'voice-native-experiment',
      room: 'playground-call_123',
      metadata: JSON.stringify({ mode: 'playground', callId: 'call_123' }),
    });
  });

  it('mints a room-scoped roomAdmin token for agent dispatch', () => {
    const token = mintLiveKitAccessToken({
      apiKey: 'devkey',
      apiSecret: 'devsecret',
      identity: 'playground-dispatch',
      room: 'playground-call_123',
      roomAdmin: true,
      roomCreate: true,
    });
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
      video?: { room?: string; roomAdmin?: boolean; roomCreate?: boolean; roomJoin?: boolean };
    };
    expect(payload.video).toMatchObject({
      room: 'playground-call_123',
      roomAdmin: true,
      roomCreate: true,
    });
  });

  it('reports a LiveKit probe gap when Cloud credentials are missing', async () => {
    await expect(probeLiveKitCloud(config())).resolves.toEqual({
      ok: false,
      detail: 'LIVEKIT_URL, API key, or secret missing',
    });
  });
});
