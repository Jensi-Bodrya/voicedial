import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import {
  guidedMaxTokens,
  conversationPrompt,
  proposeConversationTurnStream,
  proposeGuidedTurn,
  proposeGuidedTurnStream,
  SpeechTextExtractor,
} from './llm.js';
import { agentBusinessFixture } from '@voice/test-fixtures';

const baseEnv = {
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
};

describe('streaming conversation LLM', () => {
  it('aborts the upstream model request when playback is interrupted', async () => {
    const stopped = new AbortController();
    let modelSignal: AbortSignal | undefined;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      modelSignal = options?.signal as AbortSignal;
      return await new Promise<Response>((_resolve, reject) => {
        modelSignal!.addEventListener('abort', () => reject(modelSignal!.reason), { once: true });
      });
    });
    try {
      const pending = proposeConversationTurnStream(
        { config: loadConfig(baseEnv), callerText: 'hello', languageProfileId: 'en-IN' },
        () => undefined,
        stopped.signal,
      );
      stopped.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(modelSignal?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('extracts safe speech deltas from fragmented JSON', () => {
    const extractor = new SpeechTextExtractor();
    expect(extractor.push('{"speech_')).toBe('');
    expect(extractor.push('text":"Namaste, ')).toBe('Namaste, ');
    expect(extractor.push('kaise hain?","action":"CONTINUE"}')).toBe('kaise hain?');
  });

  it('forwards speech into TTS-sized chunks before returning the final proposal', async () => {
    const encoder = new TextEncoder();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"{\\\"speech_text\\\":\\\"Fast "}}]}\n\n',
            ),
          );
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"reply.\\\",\\\"action\\\":\\\"CONTINUE\\\"}"}}]}\n\n',
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      }),
      { status: 200 },
    );
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    const deltas: string[] = [];
    try {
      const proposal = await proposeConversationTurnStream(
        {
          config: loadConfig(baseEnv),
          callerText: 'hello',
          languageProfileId: 'en-IN',
          recentTurns: [],
          agentContext: { ...agentBusinessFixture, useCase: 'custom' },
        },
        (delta) => {
          deltas.push(delta);
        },
      );
      expect(deltas).toEqual(['Fast ', 'reply.']);
      expect(proposal).toMatchObject({
        speech_text: 'Fast reply.',
        action: 'CLARIFY',
      });
      const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(request.stream).toBe(true);
      expect(request.messages[0].content).toContain('MUST be the first key');
      expect(request.messages[1].content).toContain(agentBusinessFixture.businessName);
      expect(request.messages[1].content).toContain(agentBusinessFixture.instructions);
      expect(request.messages[1].content).toContain(agentBusinessFixture.handoff);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('flushes Hindi speech at the danda', () => {
    const extractor = new SpeechTextExtractor();
    expect(extractor.push('{"speech_text":"जी हाँ।')).toBe('जी हाँ।');
  });

  it('sends guided turns as alternating chat messages in JSON mode', async () => {
    const encoder = new TextEncoder();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"{\\\"speech_text\\\":\\\"जी, आपका order कल आएगा।\\\",\\\"action\\\":\\\"CONTINUE\\\"}"}}]}\n\n',
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      }),
      { status: 200 },
    );
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    const deltas: string[] = [];
    try {
      const proposal = await proposeGuidedTurnStream(
        {
          config: loadConfig(baseEnv),
          systemPrompt: '# Voice rules\nReply in JSON.',
          language: 'hi-IN',
          messages: [
            { role: 'user', content: '(Call connected.)' },
            { role: 'assistant', content: '{"speech_text":"नमस्ते","action":"CONTINUE"}' },
            { role: 'user', content: 'order kab aayega?' },
          ],
        },
        (delta) => {
          deltas.push(delta);
        },
      );
      expect(proposal?.speech_text).toBe('जी, आपका order कल आएगा।');
      expect(deltas.join('')).toBe('जी, आपका order कल आएगा।');
      const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(request.response_format).toEqual({ type: 'json_object' });
      expect(request.max_tokens).toBe(guidedMaxTokens('hi-IN'));
      expect(request.thinking).toEqual({ type: 'disabled' });
      expect(request.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
      expect(request.messages[0].content).toContain('# Voice rules');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('keeps the words already spoken when the reply is cut off at the token limit', async () => {
    const encoder = new TextEncoder();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"{\\\"speech_text\\\":\\\"Sure, it ships tomorrow. And the"}}]}\n\n',
            ),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      }),
      { status: 200 },
    );
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    const deltas: string[] = [];
    try {
      const proposal = await proposeGuidedTurnStream(
        {
          config: loadConfig({ ...baseEnv, LLM_PROVIDER: 'openai', LLM_MODEL: 'gpt-test' }),
          systemPrompt: '# Voice rules',
          language: 'en-IN',
          messages: [{ role: 'user', content: 'when does it ship?' }],
        },
        (delta) => {
          deltas.push(delta);
        },
      );
      expect(proposal).toMatchObject({ speech_text: deltas.join('').trim(), action: 'CLARIFY' });
      expect(proposal?.speech_text).toContain('Sure, it ships tomorrow.');
      // Only DeepSeek understands the thinking switch.
      const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(request).not.toHaveProperty('thinking');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('maps guided turns onto Gemini user/model contents', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"speech_text":"Sure.","action":"CONTINUE"}' }] } }],
        }),
        { status: 200 },
      ),
    );
    try {
      await proposeGuidedTurn({
        config: loadConfig({ ...baseEnv, LLM_PROVIDER: 'gemini', LLM_MODEL: 'gemini-2.5-flash-lite' }),
        systemPrompt: 'rules',
        language: 'en-IN',
        messages: [
          { role: 'user', content: '(Call connected.)' },
          { role: 'assistant', content: '{"speech_text":"Hi"}' },
          { role: 'user', content: 'hello' },
        ],
      });
      const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(request.contents.map((c: { role: string }) => c.role)).toEqual(['user', 'model', 'user']);
      expect(request.systemInstruction.parts[0].text).toBe('rules');
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe('conversation prompt', () => {
  const base = { config: {} as never, languageProfileId: 'en-IN', callerText: 'Hello?' };

  it('tells the model it already opened the call, and who it called', () => {
    const prompt = conversationPrompt({
      ...base,
      recentTurns: [{ id: 'turn_1', speaker: 'agent', text: 'Hi, is this Kaushal?', interrupted: false }],
      contact: { customer_name: 'Kaushal Desai', company: "McDonald's" },
      disclosureAhead: true,
    });
    expect(prompt).toContain('Do not greet them or say hello again');
    expect(prompt).toContain("- company: McDonald's");
    expect(prompt).toContain('Do not repeat that');
    expect(prompt).not.toContain('This is the opening turn');
  });

  it('only asks for a greeting when nothing has been said', () => {
    const prompt = conversationPrompt(base);
    expect(prompt).toContain('This is the opening turn');
    expect(prompt).not.toContain('Do not greet');
  });
});
