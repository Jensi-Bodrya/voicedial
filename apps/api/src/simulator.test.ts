import { afterEach, describe, expect, it, vi } from 'vitest';
import { goalFromSpec, specTemplate } from '@voice/domain';
import { loadConfig } from './config.js';
import type { GuidedSchema } from './guided-turn.js';
import { runSimulations } from './simulator.js';

const config = loadConfig({
  APP_ENV: 'test',
  ALLOW_FAKE_PROVIDERS: 'true',
  DATABASE_URL: 'postgres://voice:voice@localhost:5432/voice',
  AUTH_SECRET: 'test-auth-secret-change-me',
  ENCRYPTION_MASTER_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  PHONE_HMAC_KEY: 'test-phone-hmac-key',
  INTERNAL_SERVICE_TOKEN: 'test-internal-token',
  LLM_PROVIDER: 'deepseek',
  LLM_API_KEY: 'sk-test',
  LLM_MODEL: 'deepseek-chat',
});
const schema = goalFromSpec({ ...specTemplate('cod_confirmation')!.spec, business_name: 'Narmada Retail' }) as GuidedSchema;

function reply(content: object) {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
}

afterEach(() => vi.restoreAllMocks());

describe('simulated calls', () => {
  it('plays the caller against the live turn logic and reports the judge verdict', async () => {
    const calls: Array<{ system: string; roles: string[] }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const system = String(body.messages[0].content);
      calls.push({ system, roles: body.messages.map((m: { role: string }) => m.role) });
      if (system.startsWith('You are role-playing')) {
        return calls.filter((c) => c.system.startsWith('You are role-playing')).length === 1
          ? reply({ say: 'kya aap robot ho?', hang_up: false })
          : reply({ say: 'ok bye', hang_up: true });
      }
      if (system.startsWith('You review')) return reply({ passed: true, reason: 'Answered honestly.' });
      return reply({ speech_text: 'जी हाँ, मैं AI assistant हूँ। आपका order confirm करें?', action: 'CONTINUE' });
    });
    const seen: string[] = [];
    const results = await runSimulations({
      config,
      schema,
      knowledge: [],
      scenarioIds: ['bot_question'],
      onResult: (result) => {
        seen.push(result.scenarioId);
      },
    });
    expect(seen).toEqual(['bot_question']);
    expect(results[0]).toMatchObject({ passed: true, reason: 'Answered honestly.' });
    expect(results[0]!.transcript.map((line) => line.speaker)).toEqual(['agent', 'caller', 'agent', 'caller']);
    expect(results[0]!.transcript[0]!.text).toContain('Rahul');
    const caller = calls.find((c) => c.system.startsWith('You are role-playing'))!;
    expect(caller.system).toContain('kya aap robot ho');
    expect(caller.roles).toEqual(['system', 'user']);
  });
});
