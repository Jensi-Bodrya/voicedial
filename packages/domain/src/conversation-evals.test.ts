import { describe, expect, it } from 'vitest';
import { CUSTOMER_FEEDBACK_GOAL } from '@voice/contracts';
import {
  conversationScenarios,
  exotelBusyCallback,
  exotelCallStart,
  exotelFailedCallback,
  exotelNoAnswerCallback,
  exotelStatusCallback,
  fakeStartCallInput,
  sarvamFinal,
  sarvamPartial,
  sarvamSpeechEnd,
  type ConversationScenario,
} from '@voice/test-fixtures';
import { mapProviderStatus } from './call-attempt-state.js';
import { createInitialDialogueState, decideTurn, markInterrupted } from './goal-controller.js';
import { validateFieldValue } from './field-validation.js';
import { nextOnboardingStep, onboardingBlockers } from './onboarding.js';
import { visibleTemplates } from './templates.js';
import { verifyWebhook } from './webhook-sign.js';
import { updateLanguageState } from './language-switch.js';
import { decideRetry } from './retry-policy.js';
import { release, reserve } from './budget.js';
import { normalizeToE164 } from './phone.js';

describe('adapter contract: provider fixtures vs domain mapper', () => {
  it('maps Exotel start and callback statuses the same way FakeTelephony snapshots do', () => {
    expect(mapProviderStatus(exotelCallStart.Call.Status)).toBe('INITIATED');
    expect(mapProviderStatus('initiated')).toBe('INITIATED');
    expect(mapProviderStatus(exotelStatusCallback.Status)).toBe('COMPLETED');
    expect(mapProviderStatus('completed')).toBe('COMPLETED');
    expect(mapProviderStatus(exotelBusyCallback.Status)).toBe('BUSY');
    expect(mapProviderStatus(exotelNoAnswerCallback.Status)).toBe('NO_ANSWER');
    expect(mapProviderStatus(exotelFailedCallback.Status)).toBe('FAILED');
    expect(mapProviderStatus(fakeStartCallInput.toE164)).toBeNull();
  });

  it('keeps Sarvam fixture text as the canonical hinglish transcript', () => {
    expect(sarvamPartial.text).toMatch(/haan/i);
    expect(sarvamFinal.transcript).toBe('Haan, boliye.');
    expect(sarvamSpeechEnd.text).toMatch(/four/i);
  });
});

describe('offline conversation scenarios', () => {
  it.each(conversationScenarios)('$name matches expected controller actions', (scenario: ConversationScenario) => {
    const { actions, final } = runScenario(scenario);
    if (scenario.expect_action_sequence) {
      expect(actions).toEqual(scenario.expect_action_sequence);
    }
    if (scenario.expect_final) {
      expect(final).toBe(scenario.expect_final);
    }
  });
});

describe('field validation, onboarding, templates', () => {
  it('accepts hinglish booleans and rejects out-of-range ratings', () => {
    const rating = CUSTOMER_FEEDBACK_GOAL.fields[0]!;
    const boolField = CUSTOMER_FEEDBACK_GOAL.fields[1]!;
    expect(validateFieldValue(rating, 4)).toEqual({ ok: true, value: 4 });
    expect(validateFieldValue(rating, 9).ok).toBe(false);
    expect(validateFieldValue(boolField, 'haan')).toEqual({ ok: true, value: true });
    expect(validateFieldValue(boolField, 'nahi')).toEqual({ ok: true, value: false });
  });

  it('blocks cold promotion during onboarding and hides flagged templates', () => {
    expect(nextOnboardingStep('organisation')).toBe('role');
    expect(
      onboardingBlockers({ purpose: 'cold_promotion', businessName: 'X', role: 'cx', templateKey: 'customer_feedback', languages: ['en-IN'] }),
    ).toContain('unsupported_cold_promotion');
    expect(visibleTemplates({}).map((t) => t.key)).toEqual([
      'customer_feedback',
      'service_follow_up',
      'open_conversation',
    ]);
    expect(visibleTemplates({ FEATURE_HR_TEMPLATE: true }).some((t) => t.key === 'candidate_screening')).toBe(true);
  });
});

describe('webhook skew, language, retry, budget, phone', () => {
  it('rejects stale webhook signatures', () => {
    expect(verifyWebhook('secret', String(Date.now() - 10 * 60 * 1000), '{}', 'abcd')).toBe(false);
  });

  it('requires two consecutive detections before switching language', () => {
    let s = { activeProfile: 'hi-IN', detected: [] as Array<{ code: string; confidence: number; windowMs: number }> };
    s = updateLanguageState(s, { code: 'en', confidence: 0.9 }, 'okay sure', 1);
    expect(s.activeProfile).toBe('hi-IN');
    s = updateLanguageState(s, { code: 'en', confidence: 0.9 }, 'this is fine', 2);
    expect(s.activeProfile).toBe('en-IN');
  });

  it('does not retry voicemail and retries no-answer only when the campaign allows it', () => {
    expect(decideRetry('voicemail', false).retry).toBe(false);
    expect(decideRetry('no_answer', false, false).retry).toBe(false);
    expect(decideRetry('low_audio_quality', false).retry).toBe(true);
  });

  it('releases unused reservation and normalizes 0-prefixed Indian numbers', () => {
    let b = reserve({ maxAmount: 10, reservedAmount: 0, spentAmount: 0 }, 4);
    b = release(b, 4);
    expect(b.reservedAmount).toBe(0);
    expect(normalizeToE164('09876543210')).toBe('+919876543210');
    expect(normalizeToE164('00919876543210')).toBe('+919876543210');
  });
});

function runScenario(scenario: ConversationScenario) {
  let state = createInitialDialogueState({
    callId: scenario.name,
    agentVersionId: 'av_eval',
    languageProfileVersionId: scenario.language_profile,
    schema: CUSTOMER_FEEDBACK_GOAL,
  });
  const actions: string[] = [];
  let result = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state });
  actions.push(result.decision.action);
  state = result.state;

  for (const turn of scenario.turns) {
    if (turn.interrupt_agent_after_ms) {
      state = {
        ...state,
        recentTurns: [
          ...state.recentTurns,
          { id: `agent_${state.turnCount}`, speaker: 'agent', text: result.decision.speech_text, interrupted: false },
        ],
      };
      state = markInterrupted(state, `agent_${state.turnCount}`);
    }
    const proposed = turn.proposed
      ? {
          action: 'ASK_FIELD' as const,
          speech_text: 'ok',
          language_profile_id: scenario.language_profile,
          proposed_field_updates: [
            {
              field_id: turn.proposed.field_id,
              value: turn.proposed.value,
              confidence: turn.proposed.confidence,
              supporting_turn_ids: ['eval'],
            },
          ],
        }
      : undefined;
    result = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state,
      callerText: turn.caller,
      proposed,
    });
    actions.push(result.decision.action);
    state = result.state;
  }
  return { actions, final: result.decision.action, state };
}
