import { describe, expect, it } from 'vitest';
import { CUSTOMER_FEEDBACK_GOAL } from '@voice/contracts';
import { simulateSandboxConversation } from './sandbox.js';

describe('sandbox conversation', () => {
  it('runs a feedback loop with fake caller turns', async () => {
    const result = await simulateSandboxConversation({
      schema: CUSTOMER_FEEDBACK_GOAL,
      callerTurns: ['Yes', 'Four', 'Yes that is right', 'No it was not resolved', 'Packaging was damaged'],
      languageProfileId: 'en-IN',
    });
    expect(result.transcript[0]?.text.toLowerCase()).toMatch(/ai assistant/);
    expect(result.transcript.some((t) => t.speaker === 'caller')).toBe(true);
    expect(result.llm).toBe(false);
  });
});
