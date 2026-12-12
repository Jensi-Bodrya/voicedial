import { describe, expect, it } from 'vitest';
import { percentile, summarizeVoiceLatency } from './index.js';


describe('voice latency aggregation', () => {
  it('computes measured nearest-rank p50 and p95 values', () => {
    const turns = Array.from({ length: 20 }, (_, index) => ({
      latencyJson: {
        eos_to_audio_ms: 100 + index * 10,
        llm_total_ms: 50 + index,
        request_id: `request-${index}`,
      },
    }));
    expect(summarizeVoiceLatency(turns)).toMatchObject({
      eos_to_audio_ms_p50: 190,
      eos_to_audio_ms_p95: 280,
      llm_total_ms_p50: 59,
      llm_total_ms_p95: 68,
    });
  });

  it('ignores missing and non-numeric placeholder values', () => {
    expect(
      summarizeVoiceLatency([
        { latencyJson: { eos_to_audio_ms: 240, request_id: 'req-1' } },
        { latencyJson: { eos_to_audio_ms: -1 } },
        { latencyJson: null },
      ]),
    ).toEqual({
      eos_to_audio_ms_p50: 240,
      eos_to_audio_ms_p95: 240,
    });
    expect(percentile([], 0.95)).toBeUndefined();
  });
});
