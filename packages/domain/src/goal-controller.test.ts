import { describe, expect, it } from 'vitest';
import { CUSTOMER_FEEDBACK_GOAL, OPEN_CONVERSATION_GOAL } from '@voice/contracts';
import {
  contactOpening,
  createInitialDialogueState,
  decideTurn,
  markInterrupted,
  pendingDisclosure,
  recordTurn,
} from './goal-controller.js';
import { detectOptOut } from './opt-out.js';

describe('goal controller', () => {
  it('starts with mandatory AI disclosure', () => {
    const state = createInitialDialogueState({
      callId: 'call_1',
      agentVersionId: 'av_1',
      languageProfileVersionId: 'lp_1',
      schema: CUSTOMER_FEEDBACK_GOAL,
    });
    const result = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state });
    expect(result.decision.action).toBe('ACKNOWLEDGE');
    expect(result.decision.speech_text.toLowerCase()).toMatch(/ai assistant/);
    expect(result.state.policyState).toBe('ACTIVE');
  });

  it('opt-out takes precedence over goal completion', () => {
    let state = createInitialDialogueState({
      callId: 'call_1',
      agentVersionId: 'av_1',
      languageProfileVersionId: 'lp_1',
      schema: CUSTOMER_FEEDBACK_GOAL,
    });
    state = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state }).state;
    const result = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state,
      callerText: 'Please stop calling me, do not call again',
    });
    expect(result.decision.action).toBe('OPT_OUT');
    expect(result.state.policyState).toBe('OPTED_OUT');
    expect(detectOptOut('do not call')).toBe(true);
  });

  it('asks rating then requires confirmation for critical values', () => {
    let state = createInitialDialogueState({
      callId: 'call_1',
      agentVersionId: 'av_1',
      languageProfileVersionId: 'lp_1',
      schema: CUSTOMER_FEEDBACK_GOAL,
    });
    state = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state }).state;
    const asked = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state,
      callerText: 'Yes I have a minute',
    });
    expect(asked.decision.action).toBe('ASK_FIELD');
    expect(asked.decision.target_field_id).toBe('satisfaction');

    const captured = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: asked.state,
      callerText: 'four',
      proposed: {
        action: 'ASK_FIELD',
        speech_text: 'ok',
        language_profile_id: 'lp_1',
        proposed_field_updates: [
          { field_id: 'satisfaction', value: 4, confidence: 0.9, supporting_turn_ids: ['t1'] },
        ],
      },
    });
    expect(captured.decision.action).toBe('CONFIRM_VALUE');
    expect(captured.state.fieldStates.satisfaction?.status).toBe('NEEDS_CONFIRMATION');
  });

  function stateAwaitingRatingConfirmation() {
    let state = createInitialDialogueState({
      callId: 'call_1',
      agentVersionId: 'av_1',
      languageProfileVersionId: 'hinglish-IN',
      schema: CUSTOMER_FEEDBACK_GOAL,
    });
    state = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state }).state;
    state = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state, callerText: 'Haan, boliye' }).state;
    return decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state,
      callerText: 'three',
      proposed: {
        proposed_field_updates: [
          { field_id: 'satisfaction', value: 3, confidence: 0.9, supporting_turn_ids: [] },
        ],
      },
    }).state;
  }

  it('does not confirm on Hinglish negation like "theek nahi hai"', () => {
    const result = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: stateAwaitingRatingConfirmation(),
      callerText: 'theek nahi hai',
    });
    expect(result.state.fieldStates.satisfaction?.confirmed).toBe(false);
    expect(result.state.fieldStates.satisfaction?.status).not.toBe('CONFIRMED');
    expect(result.decision.action).toBe('ASK_FIELD');
    expect(result.decision.target_field_id).toBe('satisfaction');
  });

  it('confirms on "haan ji"', () => {
    const result = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: stateAwaitingRatingConfirmation(),
      callerText: 'haan ji',
    });
    expect(result.state.fieldStates.satisfaction?.status).toBe('CONFIRMED');
    expect(result.state.fieldStates.satisfaction?.value).toBe(3);
  });

  it('keeps a corrected value ("no, four") and reads it back', () => {
    const result = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: stateAwaitingRatingConfirmation(),
      callerText: 'no, four',
      proposed: {
        proposed_field_updates: [
          { field_id: 'satisfaction', value: 4, confidence: 0.9, supporting_turn_ids: [] },
        ],
      },
    });
    expect(result.decision.action).toBe('CONFIRM_VALUE');
    expect(result.state.fieldStates.satisfaction?.status).toBe('NEEDS_CONFIRMATION');
    expect(result.state.fieldStates.satisfaction?.value).toBe(4);
  });

  it('does not self-confirm a value captured in the same "haan, four" utterance', () => {
    const base = stateAwaitingRatingConfirmation();
    const asked = {
      ...base,
      fieldStates: { ...base.fieldStates, satisfaction: { status: 'ASKED' as const, attempts: 1, confirmed: false } },
    };
    const result = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: asked,
      callerText: 'haan, four',
      proposed: {
        proposed_field_updates: [
          { field_id: 'satisfaction', value: 4, confidence: 0.95, supporting_turn_ids: [] },
        ],
      },
    });
    expect(result.decision.action).toBe('CONFIRM_VALUE');
    expect(result.state.fieldStates.satisfaction?.confirmed).toBe(false);
  });

  it('does not put interrupted unspoken text into history as heard', () => {
    let state = createInitialDialogueState({
      callId: 'call_1',
      agentVersionId: 'av_1',
      languageProfileVersionId: 'lp_1',
      schema: CUSTOMER_FEEDBACK_GOAL,
    });
    state = {
      ...state,
      recentTurns: [{ id: 'a1', speaker: 'agent', text: 'On a scale of one to five', interrupted: false }],
    };
    state = markInterrupted(state, 'a1');
    expect(state.interruptedTurnIds).toContain('a1');
    expect(state.recentTurns[0]?.interrupted).toBe(true);
  });

  it('ends when max turns exceeded', () => {
    let state = createInitialDialogueState({
      callId: 'call_1',
      agentVersionId: 'av_1',
      languageProfileVersionId: 'lp_1',
      schema: { ...CUSTOMER_FEEDBACK_GOAL, max_turns: 2 },
    });
    state = { ...decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state }).state, turnCount: 2, policyState: 'ACTIVE' };
    const result = decideTurn({ schema: { ...CUSTOMER_FEEDBACK_GOAL, max_turns: 2 }, state, callerText: 'hello' });
    expect(result.decision.action).toBe('END_CALL');
  });

  it('lets an open conversation agent talk freely instead of running a survey', () => {
    const state = createInitialDialogueState({
      callId: 'call_open',
      agentVersionId: 'av_1',
      languageProfileVersionId: 'hinglish-IN',
      schema: OPEN_CONVERSATION_GOAL,
    });
    const opening = decideTurn({
      schema: OPEN_CONVERSATION_GOAL,
      state,
      proposed: { speech_text: 'Hey, I am here. What is on your mind?' },
    });
    expect(opening.decision.action).toBe('ACKNOWLEDGE');
    expect(opening.decision.speech_text).toMatch(/what is on your mind/i);
    expect(opening.decision.speech_text.toLowerCase()).not.toMatch(/brief feedback|scale of one to five/);

    const reply = decideTurn({
      schema: OPEN_CONVERSATION_GOAL,
      state: opening.state,
      callerText: 'I just wanted someone to talk to about my day',
      proposed: { speech_text: 'I am here with you. How did the day go?' },
    });
    expect(reply.decision.action).toBe('CLARIFY');
    expect(reply.decision.speech_text).toMatch(/how did the day go/i);
    expect(reply.decision.target_field_id).toBeUndefined();
    expect(reply.state.recentTurns.some((turn) => turn.speaker === 'agent')).toBe(true);
  });
});

describe('opening to a known contact', () => {
  const schema = {
    ...OPEN_CONVERSATION_GOAL,
    agent_context: { businessName: 'VoiceDial' },
  } as unknown as typeof OPEN_CONVERSATION_GOAL;
  const initial = () =>
    createInitialDialogueState({
      callId: 'call_1',
      agentVersionId: 'av_1',
      languageProfileVersionId: 'en-IN',
      schema,
    });
  const person = { customer_name: 'Kaushal Desai', company: "McDonald's" };

  it('addresses them by name and company, then says the notice in the next reply only', () => {
    const greeting = contactOpening(schema, initial(), person);
    expect(greeting).toBe("Hi, is this Kaushal Desai from McDonald's?");

    const opened = decideTurn({ schema, state: initial(), greeting });
    expect(opened.decision.speech_text).toBe(greeting);
    expect(opened.state.policyState).toBe('ACTIVE');
    expect(pendingDisclosure(schema, opened.state)).toMatch(/AI assistant for VoiceDial/);

    const proposed = { speech_text: 'I am calling about your order.', action: 'CLARIFY' as const, proposed_field_updates: [] };
    const reply = decideTurn({ schema, state: opened.state, callerText: 'Yes', proposed });
    expect(reply.decision.speech_text).toMatch(/^I am an AI assistant for VoiceDial\..*I am calling about your order\.$/);
    expect(reply.state.disclosurePending).toBe(false);

    const later = decideTurn({ schema, state: reply.state, callerText: 'Okay', proposed });
    expect(later.decision.speech_text).toBe(proposed.speech_text);
  });

  it('skips the company when there is none, and the fixed opening when there is no name', () => {
    expect(contactOpening(schema, initial(), { name: 'Kaushal Desai' })).toBe('Hi, is this Kaushal Desai?');
    expect(contactOpening(schema, initial(), { company: "McDonald's" })).toBeUndefined();
  });

  it('never opens twice, and a wrong number ends the call without the notice', () => {
    const opened = decideTurn({ schema, state: initial(), greeting: 'Hi, is this Kaushal?' });
    expect(contactOpening(schema, opened.state, person)).toBeUndefined();
    const wrong = decideTurn({ schema, state: opened.state, callerText: 'wrong number' });
    expect(wrong.decision.action).toBe('END_CALL');
    expect(wrong.decision.speech_text).not.toMatch(/AI assistant/);
  });

  it('remembers the whole call, not just the last few turns', () => {
    let state = createInitialDialogueState({
      callId: 'call_memory',
      agentVersionId: 'ver_1',
      languageProfileVersionId: 'en-IN',
      schema: CUSTOMER_FEEDBACK_GOAL,
    });
    for (let i = 1; i <= 40; i += 1)
      state = recordTurn(state, { id: `t${i}`, speaker: i % 2 ? 'agent' : 'caller', text: `turn ${i}`, interrupted: false });
    expect(state.recentTurns).toHaveLength(40);
    expect(state.recentTurns[1]?.text).toBe('turn 2');
  });
});
