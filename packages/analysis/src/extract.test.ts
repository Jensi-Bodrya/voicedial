import { afterEach, describe, expect, it, vi } from 'vitest';
import { CUSTOMER_FEEDBACK_GOAL } from '@voice/contracts';
import { extractFromTurns, extractWithLlm, parseLlmExtractionRows } from './extract.js';
import { summarizeCall } from './summary.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('post-call extraction', () => {
  it('extracts a confirmed rating from hinglish turns', () => {
    const r = extractFromTurns([
      'Haan, boliye.',
      'Rating four de do.',
      'Haan, four is right',
      'issue was not resolved',
    ]);
    const sat = r.find((x) => x.field_id === 'satisfaction');
    expect(sat?.value).toBe(4);
    expect(sat?.status).toBe('confirmed');
    expect(r.find((x) => x.field_id === 'issue_resolved')?.value).toBe(false);
  });

  it('flags unconfirmed ratings for review', () => {
    const r = extractFromTurns(['maybe three']);
    const sat = r.find((x) => x.field_id === 'satisfaction');
    expect(sat?.value).toBe(3);
    expect(sat?.status).toBe('needs_review');
  });

  it('quotes a single turn for the comment field', () => {
    const r = extractFromTurns(['Rating four', 'Delivery late thi, packaging bhi kharab']);
    expect(r.find((x) => x.field_id === 'comment')?.verbatim_quote).toBe(
      'Delivery late thi, packaging bhi kharab',
    );
  });
});

describe('LLM extraction rows', () => {
  it('sends Gemini extraction to Google and parses caller evidence', async () => {
    vi.stubEnv('LLM_PROVIDER', 'gemini');
    vi.stubEnv('LLM_API_KEY', 'gemini-test-key');
    vi.stubEnv('LLM_MODEL', 'gemini-2.5-flash-lite');
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent',
      );
      expect(init?.headers).toMatchObject({ 'x-goog-api-key': 'gemini-test-key' });
      expect(init?.headers).not.toHaveProperty('Authorization');
      const body = JSON.parse(String(init?.body));
      expect(body.contents[0].parts[0].text).toContain('caller: I would rate it four.');
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    fields: [
                      {
                        field_id: 'satisfaction',
                        value: 4,
                        confidence: 0.9,
                        verbatim_quote: 'I would rate it four.',
                      },
                    ],
                  }),
                },
              ],
            },
          },
        ],
      });
    });
    const result = await extractWithLlm(CUSTOMER_FEEDBACK_GOAL, ['caller: I would rate it four.']);
    expect(result?.[0]).toMatchObject({
      field_id: 'satisfaction',
      value: 4,
      verbatim_quote: 'I would rate it four.',
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('asks DeepSeek for JSON with thinking off, for extraction and the summary', async () => {
    vi.stubEnv('LLM_PROVIDER', 'deepseek');
    vi.stubEnv('LLM_API_KEY', 'deepseek-test-key');
    vi.stubEnv('LLM_MODEL', 'deepseek-v4-pro');
    const bodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const content = JSON.stringify({
        fields: [{ field_id: 'satisfaction', value: 4, confidence: 0.9, verbatim_quote: 'Four.' }],
        summary: 'The caller rated the service four.',
        sentiment: 'positive',
      });
      return Response.json({ choices: [{ message: { content } }] });
    });
    const fields = await extractWithLlm(CUSTOMER_FEEDBACK_GOAL, ['caller: Four.']);
    const summary = await summarizeCall(['caller: Four.']);
    expect(fields?.[0]).toMatchObject({ field_id: 'satisfaction', value: 4 });
    expect(summary?.summary).toBe('The caller rated the service four.');
    for (const body of bodies) {
      expect(body).toMatchObject({
        thinking: { type: 'disabled' },
        response_format: { type: 'json_object' },
      });
    }
  });

  it('does not send unknown provider credentials to a default host', async () => {
    vi.stubEnv('LLM_PROVIDER', 'unsupported');
    vi.stubEnv('LLM_API_KEY', 'test-key');
    const request = vi.spyOn(globalThis, 'fetch');
    expect(await extractWithLlm(CUSTOMER_FEEDBACK_GOAL, ['caller: Four.'])).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('never invents a quote from the value', () => {
    const [row] = parseLlmExtractionRows([{ field_id: 'satisfaction', value: 4, confidence: 0.9 }]);
    expect(row?.verbatim_quote).toBeUndefined();
    expect(row?.status).toBe('captured');
  });

  it('keeps skipped status and clamps confidence', () => {
    const [row] = parseLlmExtractionRows([
      { field_id: 'comment', status: 'skipped', confidence: 3, verbatim_quote: ' nahi bas ' },
    ]);
    expect(row).toMatchObject({ status: 'skipped', confidence: 1, verbatim_quote: 'nahi bas' });
  });
});
