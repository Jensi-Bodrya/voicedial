import { describe, expect, it } from 'vitest';
import { CUSTOMER_FEEDBACK_GOAL, hasPermission, type Role } from '@voice/contracts';
import {
  assertServerValidated,
  createInitialDialogueState,
  decideTurn,
} from './goal-controller.js';
import { detectHoldMessage, detectOptOut, detectVoicemail, detectWrongPerson } from './opt-out.js';
import { decideRetry } from './retry-policy.js';

const ROLES: Role[] = [
  'OWNER',
  'ADMIN',
  'AGENT_EDITOR',
  'CAMPAIGN_MANAGER',
  'REVIEWER',
  'ANALYST',
  'VIEWER',
];

function freshState() {
  return createInitialDialogueState({
    callId: 'call_policy',
    agentVersionId: 'av_1',
    languageProfileVersionId: 'lp_1',
    schema: CUSTOMER_FEEDBACK_GOAL,
  });
}

describe('policy precedence', () => {
  it('ranks opt-out above disclosure, limits, and confirmation', () => {
    const state = freshState();
    const disclosure = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state });
    expect(disclosure.precedence).toBe(2);
    expect(disclosure.decision.action).toBe('ACKNOWLEDGE');

    const opted = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: disclosure.state,
      callerText: 'unsubscribe me and also my rating is four',
      proposed: {
        action: 'ASK_FIELD',
        speech_text: 'ok',
        language_profile_id: 'lp_1',
        proposed_field_updates: [
          { field_id: 'satisfaction', value: 4, confidence: 0.99, supporting_turn_ids: ['t1'] },
        ],
      },
    });
    expect(opted.precedence).toBe(1);
    expect(opted.decision.action).toBe('OPT_OUT');
    expect(opted.state.policyState).toBe('OPTED_OUT');
  });

  it('honors Hindi/Hinglish opt-out phrases and never retries them', () => {
    expect(detectOptOut('mat phone karo please')).toBe(true);
    expect(detectOptOut('band karo')).toBe(true);
    expect(detectOptOut('nahi call karna')).toBe(true);
    expect(detectOptOut('dnc')).toBe(true);
    expect(detectOptOut('the delivery was late')).toBe(false);
    expect(decideRetry('opt_out', false)).toMatchObject({ retry: false, suppress: true });
  });

  it('wrong-person identity beats goal progress and does not suppress', () => {
    expect(detectWrongPerson('Sorry, this is the wrong number')).toBe(true);
    expect(detectWrongPerson('galat number hai')).toBe(true);
    expect(detectWrongPerson('four out of five')).toBe(false);
    expect(detectWrongPerson('main Rahul nahi hoon')).toBe(true);
    expect(detectWrongPerson('main interested nahi hoon')).toBe(false);
    expect(detectWrongPerson('main abhi free nahi hoon')).toBe(false);
    expect(detectWrongPerson('main busy nahi hoon')).toBe(false);
    const disclosed = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state: freshState() });
    const result = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: disclosed.state,
      callerText: 'You have the wrong person',
    });
    expect(result.precedence).toBe(2);
    expect(result.decision.action).toBe('END_CALL');
    expect(result.state.policyState).toBe('ENDING');
    expect(decideRetry('wrong_person', false)).toMatchObject({ retry: false, suppress: false });
  });

  it('ends on a recording without calling it a wrong person, and only on calls the agent placed', () => {
    for (const text of [
      'The person you are calling is not available. Please leave your message after the tone.',
      'The number you have dialled is currently switched off.',
      'Please record your message.',
      'Press one for English.',
      'आप जिस नंबर पर कॉल कर रहे हैं वह अभी उपलब्ध नहीं है',
    ])
      expect(detectVoicemail(text), text).toBe(true);
    for (const text of [
      'He is not available right now, call later',
      'woh abhi available nahi hain',
      'I left you a voicemail yesterday',
      'can I leave a message for him',
    ])
      expect(detectVoicemail(text), text).toBe(false);

    const disclosed = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state: freshState() });
    const recording = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: disclosed.state,
      callerText: 'The person you are calling is not available',
    });
    expect(recording.decision.action).toBe('END_CALL');
    expect(recording.state.endReason).toBe('voicemail');

    const heardByModel = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: disclosed.state,
      callerText: 'Hi, this is Kaushal, I will get back to you',
      proposed: { action: 'END_CALL', speech_text: 'Bye.', voicemail: true },
    });
    expect(heardByModel.state.endReason).toBe('voicemail');
    expect(heardByModel.decision.speech_text).toBe('Bye.');

    const person = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: disclosed.state,
      callerText: 'You have the wrong person',
    });
    expect(person.state.endReason).toBeUndefined();
  });

  it('turn and duration limits beat asking the next field', () => {
    let state = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state: freshState() }).state;
    state = {
      ...state,
      turnCount: CUSTOMER_FEEDBACK_GOAL.max_turns,
      policyState: 'ACTIVE',
    };
    const overTurns = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state,
      callerText: 'hello',
    });
    expect(overTurns.precedence).toBe(3);
    expect(overTurns.decision.action).toBe('END_CALL');

    const shortSchema = { ...CUSTOMER_FEEDBACK_GOAL, max_duration_seconds: 1 };
    const started = createInitialDialogueState({
      callId: 'call_timeout',
      agentVersionId: 'av_1',
      languageProfileVersionId: 'lp_1',
      schema: shortSchema,
      startedAt: new Date(Date.now() - 5000).toISOString(),
    });
    const afterDisclosure = decideTurn({ schema: shortSchema, state: started });
    const timedOut = decideTurn({
      schema: shortSchema,
      state: { ...afterDisclosure.state, policyState: 'ACTIVE' },
      now: new Date(),
      callerText: 'yes',
    });
    expect(timedOut.decision.action).toBe('END_CALL');
  });

  it('forces OPT_OUT when the policy state is already opted out', () => {
    const forced = assertServerValidated(
      {
        action: 'ASK_FIELD',
        speech_text: 'What is your rating?',
        proposed_field_updates: [],
        language_profile_id: 'lp_1',
        requires_confirmation: false,
        safe_fallback_key: 'retry_line',
      },
      'OPTED_OUT',
    );
    expect(forced.action).toBe('OPT_OUT');
  });
});

describe('tenant rbac matrix', () => {
  it('keeps campaign approval on owners and admins only', () => {
    for (const role of ROLES) {
      expect(hasPermission(role, 'approveCampaigns')).toBe(role === 'OWNER' || role === 'ADMIN');
    }
  });

  it('blocks viewers from mutating agents, contacts, and campaigns', () => {
    expect(hasPermission('VIEWER', 'editAgents')).toBe(false);
    expect(hasPermission('VIEWER', 'manageContacts')).toBe(false);
    expect(hasPermission('VIEWER', 'manageCampaigns')).toBe(false);
    expect(hasPermission('VIEWER', 'viewAnalytics')).toBe(true);
    expect(hasPermission('ANALYST', 'reviewCalls')).toBe(false);
    expect(hasPermission('CAMPAIGN_MANAGER', 'approveCampaigns')).toBe(false);
    expect(hasPermission('AGENT_EDITOR', 'publishAgents')).toBe(true);
    expect(hasPermission('REVIEWER', 'reviewCalls')).toBe(true);
  });
});

describe('callers asking not to be called again', () => {
  it.each([
    'do not call me again',
    "don't call me again",
    'don’t call me',
    'dont call me',
    'never call me again',
    'no more calls please',
    'take me off your list',
    'mujhe dobara call mat karna',
    'phone mat karo',
    'मुझे दोबारा कॉल मत करना',
    'ફોન ના કરશો',
  ])('detects "%s"', (text) => {
    expect(detectOptOut(text)).toBe(true);
  });

  it.each(['stop', 'Please stop.', 'stop calling me', 'please stop these calls', 'calls band karo', 'phone karna band karo'])(
    'detects "%s"',
    (text) => {
      expect(detectOptOut(text)).toBe(true);
    },
  );

  it.each([
    'call me tomorrow',
    'I never got the call',
    'please call back after five',
    'I am at the bus stop, call me in ten minutes',
    'one second, stop, let me get a pen',
    'ek minute, TV band karo',
  ])('leaves "%s" alone', (text) => {
    expect(detectOptOut(text)).toBe(false);
  });
});

describe('phone menus and hold messages', () => {
  it('hangs up on menus that put the option before the key', () => {
    for (const text of [
      'If you would like to contact our shipping department, please press 2.',
      'For all other inquiries or to speak to an operator, please press zero.',
      "You may dial your party's extension at any time or press 0 to speak to our receptionist.",
      'Thank you for calling Barkman. Please listen carefully to the following options so we can direct your call.',
      'You may press the number sign for the company directory.',
    ])
      expect(detectVoicemail(text), text).toBe(true);
    for (const text of ['Please press harder on the lid', 'I will press him for an answer'])
      expect(detectVoicemail(text), text).toBe(false);
  });

  it('waits quietly on hold, and answers the person who picks up', () => {
    for (const text of [
      'Thanks for calling Barkman. We value your call. Someone will be with you shortly.',
      'Let me transfer you to the operator.',
      'These calls can be recorded for training and quality assurance purposes.',
      'Your call is important to us, please stay on the line.',
      'Please hold.',
      'One moment, please.',
    ])
      expect(detectHoldMessage(text), text).toBe(true);
    for (const text of [
      'Thanks for calling Barkman, John speaking, how can I help you?',
      'Someone will be with you shortly. Barkman Concrete, John speaking, how may I help you?',
      'Good morning, Monarch Industries, Giselle speaking.',
      'Hold on, what is this about?',
    ])
      expect(detectHoldMessage(text), text).toBe(false);
  });

  it('says nothing to a hold message on a call it placed', () => {
    const disclosed = decideTurn({ schema: CUSTOMER_FEEDBACK_GOAL, state: freshState() });
    const hold = decideTurn({
      schema: CUSTOMER_FEEDBACK_GOAL,
      state: disclosed.state,
      callerText: 'Thanks for calling. Someone will be with you shortly.',
    });
    expect(hold.decision).toMatchObject({ action: 'WAIT', speech_text: '' });
    expect(hold.state.endReason).toBeUndefined();
    expect(hold.state.recentTurns.at(-1)).toMatchObject({ speaker: 'caller' });
  });
});
