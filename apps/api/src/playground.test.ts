import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import {
  DEFAULT_PLAYGROUND_VOICE,
  PLAYGROUND_TTS_PACE,
  isPlaygroundLanguage,
  mergePlaygroundAgents,
  parsePlaygroundVoice,
  playgroundVoiceCatalog,
} from './playground.js';

describe('playground voices and catalog', () => {
  it('keeps Rehan and Simran as the only playground voices, with Rehan default', () => {
    expect(parsePlaygroundVoice(undefined)).toBe('rehan');
    expect(parsePlaygroundVoice('rehan')).toBe('rehan');
    expect(parsePlaygroundVoice('simran')).toBe('simran');
    expect(parsePlaygroundVoice('priya')).toBe('rehan');
    expect(DEFAULT_PLAYGROUND_VOICE).toBe('rehan');
    expect(PLAYGROUND_TTS_PACE).toBe(1.15);
  });

  it('lists cascaded as the default path and the two playground voices', () => {
    const catalog = playgroundVoiceCatalog(
      loadConfig({
        APP_ENV: 'test',
        DATABASE_URL: 'postgres://voice:voice@localhost:5432/voice_test',
        AUTH_SECRET: 'test-auth-secret-change-me',
        ENCRYPTION_MASTER_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        PHONE_HMAC_KEY: 'test-phone-hmac-key',
        INTERNAL_SERVICE_TOKEN: 'test-internal-token',
        ALLOW_FAKE_PROVIDERS: 'true',
        TELEPHONY_PROVIDER: 'fake',
      }),
    );
    expect(catalog.defaultPath).toBe('cascaded');
    expect(catalog.defaultVoice).toBe('rehan');
    expect(catalog.pace).toBe(1.15);
    expect(catalog.voices).toEqual([
      { id: 'rehan', label: 'Rehan' },
      { id: 'simran', label: 'Simran' },
    ]);
  });

  it('keeps the public open conversation agent when a workspace has no free-talk agent', () => {
    const publicAgent = {
      id: 'agt_playgroundopen1',
      name: 'Open conversation',
      status: 'TESTED',
      templateKey: 'open_conversation',
    };
    const merged = mergePlaygroundAgents(publicAgent, [
      { id: 'agt_feedback', name: 'Survey', status: 'DRAFT', templateKey: 'customer_feedback' },
    ]);
    expect(merged[0]).toMatchObject({ id: 'agt_playgroundopen1', templateKey: 'open_conversation' });
    expect(merged).toHaveLength(2);
  });

  it('accepts the playground language profiles', () => {
    expect(isPlaygroundLanguage('hinglish-IN')).toBe(true);
    expect(isPlaygroundLanguage('fr-FR')).toBe(false);
  });
});
