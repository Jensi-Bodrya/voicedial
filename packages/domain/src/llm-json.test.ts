import { parseLlmJson } from './llm-json.js';
import { describe, expect, it } from 'vitest';

describe('parseLlmJson', () => {
  it('parses fenced and raw objects', () => {
    expect(parseLlmJson('```json\n{"speech_text":"ok"}\n```')).toEqual({ speech_text: 'ok' });
    expect(parseLlmJson('prefix {"speech_text":"hi"} trailing')).toEqual({ speech_text: 'hi' });
  });
});
