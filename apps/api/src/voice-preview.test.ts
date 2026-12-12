import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentSpeech } from '@voice/contracts';
import { SPEC_TEMPLATES } from '@voice/domain';
import { buildSpecDraft } from './agent-spec-draft.js';
import { loadConfig } from './config.js';
import { proxyVoicePreview } from './voice-preview.js';
import { speechOptions, speechSetupError } from './speech.js';
const config = loadConfig({
  APP_ENV: 'test',
  DATABASE_URL: 'postgres://test',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-master',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'test-internal',
});
const speech = { stack: 'azure', language: 'en-CA', voice: 'en-CA-ClaraNeural', pace: 0.92 };
afterEach(() => vi.restoreAllMocks());

describe('Azure voice choice and auditions', () => {
  it('accepts Canadian, US and Indian voices only for the matching locale', () => {
    expect(AgentSpeech.safeParse(speech).success).toBe(true);
    expect(AgentSpeech.safeParse({ ...speech, voice: 'en-US-JennyNeural' }).success).toBe(false);
    expect(AgentSpeech.safeParse({ ...speech, stack: 'workspace' }).success).toBe(false);
    expect(
      AgentSpeech.safeParse({ ...speech, language: 'hi-IN', voice: 'hi-IN-MadhurNeural' }).success,
    ).toBe(true);
  });
  it('gets Azure readiness from the worker without requiring free speech', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ ready: false, azureSpeech: { ready: true, reason: '' } })),
    );
    expect(await speechSetupError(config, speech)).toBeNull();
    const options = await speechOptions(config);
    expect(options.azureSpeech.ready).toBe(true);
    expect(options.freeSpeech.ready).toBe(false);
    expect(options.azureVoices['en-CA'][0].id).toBe('en-CA-ClaraNeural');
    expect(JSON.stringify(options)).not.toContain('test-internal');
  });
  it('validates input before calling any provider', async () => {
    const mock = vi.spyOn(globalThis, 'fetch');
    expect(
      (
        await proxyVoicePreview(config, 'org-invalid', {
          speech: { ...speech, voice: 'arbitrary' },
        })
      ).status,
    ).toBe(400);
    expect(
      (await proxyVoicePreview(config, 'org-invalid', { speech, text: 'a'.repeat(301) })).status,
    ).toBe(400);
    expect(mock).not.toHaveBeenCalled();
  });
  it('proxies the selected voice, speed and sample without leaking internal credentials', async () => {
    const mock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('RIFFsample', { headers: { 'Content-Type': 'audio/wav' } }));
    const result = await proxyVoicePreview(config, 'org-preview', {
      speech,
      text: 'Welcome to Toronto.',
    });
    expect(result.status).toBe(200);
    expect(result.headers['Cache-Control']).toBe('no-store');
    const request = mock.mock.calls[0]![1]!;
    expect(JSON.parse(request.body as string)).toMatchObject({
      ...speech,
      text: 'Welcome to Toronto.',
    });
    expect(JSON.stringify(result)).not.toContain('test-internal');
  });
  it('bounds preview spend and sanitises upstream errors', async () => {
    const mock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('sensitive provider details', { status: 401 }));
    const first = await proxyVoicePreview(config, 'org-rate', { speech });
    expect(first.status).toBe(503);
    expect(JSON.stringify(first)).not.toContain('sensitive');
    for (let i = 1; i < 20; i++) await proxyVoicePreview(config, 'org-rate', { speech });
    expect((await proxyVoicePreview(config, 'org-rate', { speech })).status).toBe(429);
    expect(mock).toHaveBeenCalledTimes(20);
  });
});

it('freezes the selected regional voice in the agent goal used by campaigns', () => {
  const template = SPEC_TEMPLATES[0]!.spec;
  for (const choice of [speech, { ...speech, language: 'en-US', voice: 'en-US-GuyNeural' }]) {
    const result = buildSpecDraft(
      {
        ...template,
        greeting: {
          ...template.greeting,
          [choice.language]: 'Hello, is this a good time to talk?',
        },
      },
      choice,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.languages.start).toBe(choice.language);
    expect(result.draft.speech).toMatchObject(choice);
    expect(result.draft.goal).toMatchObject({ speech: choice });
  }
});
