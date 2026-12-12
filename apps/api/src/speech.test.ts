import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentSpeech } from '@voice/contracts';
import { loadConfig } from './config.js';
import { effectiveSpeech, speechOptions, speechSetupError } from './speech.js';
const config = (enabled = false) =>
  loadConfig({
    APP_ENV: 'test',
    DATABASE_URL: 'postgres://test',
    AUTH_SECRET: 'test-secret',
    ENCRYPTION_MASTER_KEY: 'test-encryption-master',
    PHONE_HMAC_KEY: 'test-hmac',
    INTERNAL_SERVICE_TOKEN: 'test-internal',
    FEATURE_FREE_SPEECH: String(enabled),
  });
const free = { stack: 'whisper_edge', language: 'hi-IN', voice: 'hi-IN-SwaraNeural', pace: 1.08 };
afterEach(() => vi.restoreAllMocks());
describe('speech setup', () => {
  it('validates voices against the selected language and rejects unknown properties', () => {
    expect(AgentSpeech.safeParse(free).success).toBe(true);
    expect(AgentSpeech.safeParse({ ...free, recognitionModel: 'small' }).success).toBe(true);
    expect(AgentSpeech.safeParse({ ...free, recognitionModel: 'remote-model' }).success).toBe(
      false,
    );
    expect(AgentSpeech.safeParse({ ...free, voice: 'en-IN-NeerjaNeural' }).success).toBe(false);
    expect(AgentSpeech.safeParse({ ...free, pace: 2 }).success).toBe(false);
    expect(AgentSpeech.safeParse({ ...free, endpoint: 'https://untrusted.example' }).success).toBe(
      false,
    );
  });
  it('keeps the workspace default compatible with existing agents', async () => {
    expect(await speechSetupError(config(), undefined)).toBeNull();
    const local = { ...config(true), SPEECH_PROVIDER: 'whisper', TTS_PROVIDER: 'edge' };
    expect(effectiveSpeech(local, {}).stack).toBe('whisper_edge');
  });
  it('does not test the network or silently use paid speech when disabled', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    expect(await speechSetupError(config(), free)).toContain('Enable free speech');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('requires the realtime worker to confirm models and dependencies', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ready: false, reason: 'Prepare Whisper models' })),
    );
    expect(await speechSetupError(config(true), free)).toBe('Prepare Whisper models');
  });
  it('returns only catalogue and readiness data to the browser', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ ready: true })));
    const result = await speechOptions(config(true));
    expect(result.freeSpeech.ready).toBe(true);
    expect(result.voices['hi-IN'][0]?.id).toBe('hi-IN-SwaraNeural');
    expect(result.premiumVoices['en-IN'][0]?.id).toBe('simran_en_customer');
    expect(JSON.stringify(result)).not.toContain('test-internal');
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({ 'x-internal-token': 'test-internal' });
  });
});
