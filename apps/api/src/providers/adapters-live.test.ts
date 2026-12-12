import { describe, expect, it, vi } from 'vitest';
import { loadConfig, assertLiveProviders, allowsFakeProviders, liveProviderGaps } from '../config.js';
import { createTelephony } from './factory.js';
import { FakeTelephony } from './fake-telephony.js';
import { ExotelTelephony, exotelFlowUrl } from './exotel.js';
import { parseLlmJson } from '@voice/domain';
import {
  CONVERSATION_MAX_SPEECH_CHARS,
  CONVERSATION_MAX_TOKENS,
  CONVERSATION_TIMEOUT_CEILING_MS,
  proposeConversationTurn,
} from './llm.js';

const baseEnv = {
  APP_ENV: 'test',
  ALLOW_FAKE_PROVIDERS: 'true',
  DATABASE_URL: 'postgres://voice:voice@localhost:5432/voice',
  AUTH_SECRET: 'test-auth-secret-change-me',
  ENCRYPTION_MASTER_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  PHONE_HMAC_KEY: 'test-phone-hmac-key',
  INTERNAL_SERVICE_TOKEN: 'test-internal-token',
};

describe('live provider factory', () => {
  it('uses FakeTelephony only when fakes are allowed', () => {
    const config = loadConfig({ ...baseEnv, TELEPHONY_PROVIDER: 'fake' });
    expect(allowsFakeProviders(config)).toBe(true);
    expect(createTelephony(config)).toBeInstanceOf(FakeTelephony);
    expect(() => assertLiveProviders(config)).not.toThrow();
  });

  it('refuses fake telephony outside test', () => {
    const config = loadConfig({
      ...baseEnv,
      APP_ENV: 'local',
      ALLOW_FAKE_PROVIDERS: 'false',
      TELEPHONY_PROVIDER: 'fake',
    });
    expect(() => createTelephony(config)).toThrow(/Unsupported TELEPHONY_PROVIDER/);
    expect(() => assertLiveProviders(config)).toThrow(/Live providers required/);
  });

  it('builds Exotel when live credentials exist', () => {
    const config = loadConfig({
      ...baseEnv,
      APP_ENV: 'local',
      ALLOW_FAKE_PROVIDERS: 'false',
      TELEPHONY_PROVIDER: 'exotel',
      EXOTEL_ACCOUNT_SID: 'voiceagent6',
      EXOTEL_API_KEY: 'key',
      EXOTEL_API_TOKEN: 'token',
      EXOTEL_CALL_FLOW_ID: '1332576',
      LLM_PROVIDER: 'deepseek',
      LLM_API_KEY: 'sk-test',
      SPEECH_PROVIDER: 'sarvam',
      TTS_PROVIDER: 'sarvam',
      SARVAM_API_KEY: 'sarvam-test',
    });
    expect(createTelephony(config)).toBeInstanceOf(ExotelTelephony);
    expect(exotelFlowUrl(config)).toContain('/exoml/start_voice/1332576');
    expect(() => assertLiveProviders(config)).not.toThrow();
  });

  it('rejects unsupported live telephony providers', () => {
    const config = loadConfig({
      ...baseEnv,
      APP_ENV: 'local',
      ALLOW_FAKE_PROVIDERS: 'false',
      TELEPHONY_PROVIDER: 'twilio',
      LLM_PROVIDER: 'deepseek',
      LLM_API_KEY: 'sk-test',
      SPEECH_PROVIDER: 'sarvam',
      TTS_PROVIDER: 'sarvam',
      SARVAM_API_KEY: 'sarvam-test',
    });
    expect(liveProviderGaps(config)).toEqual(['TELEPHONY_PROVIDER must be plivo, exotel, telnyx, or auto']);
    expect(() => createTelephony(config)).toThrow(/Unsupported TELEPHONY_PROVIDER/);
  });

  it('allows VoiceStudio TTS when the live flag is on', () => {
    const config = loadConfig({
      ...baseEnv,
      APP_ENV: 'local',
      ALLOW_FAKE_PROVIDERS: 'false',
      TELEPHONY_PROVIDER: 'exotel',
      EXOTEL_ACCOUNT_SID: 'voiceagent6',
      EXOTEL_API_KEY: 'key',
      EXOTEL_API_TOKEN: 'token',
      EXOTEL_CALL_FLOW_ID: '1332576',
      LLM_PROVIDER: 'deepseek',
      LLM_API_KEY: 'sk-test',
      SPEECH_PROVIDER: 'sarvam',
      TTS_PROVIDER: 'voicestudio',
      FEATURE_VOICESTUDIO_LIVE: 'true',
      SARVAM_API_KEY: 'sarvam-test',
    });
    expect(liveProviderGaps(config)).toEqual([]);
    expect(() => assertLiveProviders(config)).not.toThrow();
  });

  it('refuses VoiceStudio TTS when the live flag is off', () => {
    const config = loadConfig({
      ...baseEnv,
      APP_ENV: 'local',
      ALLOW_FAKE_PROVIDERS: 'false',
      TELEPHONY_PROVIDER: 'exotel',
      EXOTEL_ACCOUNT_SID: 'voiceagent6',
      EXOTEL_API_KEY: 'key',
      EXOTEL_API_TOKEN: 'token',
      EXOTEL_CALL_FLOW_ID: '1332576',
      LLM_PROVIDER: 'deepseek',
      LLM_API_KEY: 'sk-test',
      SPEECH_PROVIDER: 'sarvam',
      TTS_PROVIDER: 'voicestudio',
      FEATURE_VOICESTUDIO_LIVE: 'false',
      SARVAM_API_KEY: 'sarvam-test',
    });
    expect(liveProviderGaps(config).some((gap) => gap.includes('TTS_PROVIDER'))).toBe(true);
  });
});

describe('llm json helper', () => {
  it('unwraps fenced JSON', () => {
    expect(parseLlmJson('```json\n{"speech_text":"Namaste"}\n```')).toEqual({ speech_text: 'Namaste' });
  });

  it('keeps open-conversation responses within the realtime latency budget', async () => {
    const config = loadConfig({
      ...baseEnv,
      LLM_PROVIDER: 'deepseek',
      LLM_API_KEY: 'sk-test',
      LLM_TIMEOUT_MS: '2000',
    });
    const longSpeech = 'x'.repeat(500);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ speech_text: longSpeech, action: 'CONTINUE' }) } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    try {
      const result = await proposeConversationTurn({
        config,
        languageProfileId: 'en-IN',
        recentTurns: [{ id: 'turn_1', speaker: 'agent', text: 'unfinished thought', interrupted: true }],
      });
      const request = fetchMock.mock.calls[0]?.[1];
      const body = JSON.parse(String(request?.body)) as {
        max_tokens: number;
        messages: Array<{ role: string; content: string }>;
      };

      expect(CONVERSATION_TIMEOUT_CEILING_MS).toBe(2500);
      expect(body.max_tokens).toBe(CONVERSATION_MAX_TOKENS);
      expect(body.messages.at(-1)?.content).toContain('agent (interrupted): unfinished thought');
      expect(result?.speech_text).toHaveLength(CONVERSATION_MAX_SPEECH_CHARS);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
