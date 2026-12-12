import type {
  CompactTurn,
  DialogueDecision,
  DialogueState,
  GoalSchema,
  PolicyState,
} from '@voice/contracts';
import { classifyConfirmation } from './confirmation.js';
import {
  isGoalComplete,
  needsConfirmation,
  nextPendingField,
  validateFieldValue,
} from './field-validation.js';
import { detectHoldMessage, detectOptOut, detectVoicemail, detectWrongPerson } from './opt-out.js';
import {
  claimsToBeHuman,
  detectAiQuestion,
  genderFromVoice,
  phrase,
  type PhraseKey,
} from './prompt/phrases.js';
import { contactAddress } from './prompt/variables.js';

const OPT_OUT_PRECEDENCE = 1;
const SAFETY_PRECEDENCE = 2;
const LIMIT_PRECEDENCE = 3;
const CONFIRM_PRECEDENCE = 4;

export function createInitialDialogueState(input: {
  callId: string;
  agentVersionId: string;
  languageProfileVersionId: string;
  schema: GoalSchema;
  startedAt?: string;
}): DialogueState {
  const fieldStates: DialogueState['fieldStates'] = {};
  for (const field of input.schema.fields) {
    fieldStates[field.id] = { status: 'PENDING', attempts: 0, confirmed: false };
  }
  return {
    callId: input.callId,
    agentVersionId: input.agentVersionId,
    languageProfileVersionId: input.languageProfileVersionId,
    policyState: 'DISCLOSURE',
    fieldStates,
    recentTurns: [],
    attemptCounts: {},
    confirmedCriticalValues: [],
    interruptedTurnIds: [],
    startedAt: input.startedAt ?? new Date().toISOString(),
    turnCount: 0,
  };
}

// Enough for a whole call (40 turns at most), so the agent never forgets what it was told early on.
const MAX_KEPT_TURNS = 80;

export function recordTurn(state: DialogueState, turn: CompactTurn): DialogueState {
  const recentTurns = [...state.recentTurns, turn].slice(-MAX_KEPT_TURNS);
  return {
    ...state,
    recentTurns,
    turnCount: state.turnCount + 1,
    interruptedTurnIds: turn.interrupted
      ? [...state.interruptedTurnIds, turn.id]
      : state.interruptedTurnIds,
  };
}

export function markInterrupted(state: DialogueState, turnId: string): DialogueState {
  return {
    ...state,
    interruptedTurnIds: state.interruptedTurnIds.includes(turnId)
      ? state.interruptedTurnIds
      : [...state.interruptedTurnIds, turnId],
    recentTurns: state.recentTurns.map((t) => (t.id === turnId ? { ...t, interrupted: true } : t)),
  };
}

export interface ControllerInput {
  schema: GoalSchema;
  state: DialogueState;
  callerText?: string;
  now?: Date;
  /** `voicemail`: the model heard a recording or phone menu rather than a person. */
  proposed?: Partial<DialogueDecision> & { voicemail?: boolean };
  knowledgeHit?: { title: string; answer: string } | null;
  /** A runtime event with no caller words, e.g. the caller went quiet after the agent spoke. */
  systemEvent?: 'silence' | 'unclear' | 'resume';
  /** v2 agents: the rendered opening line for the active language. */
  greeting?: string;
}

export interface ControllerResult {
  state: DialogueState;
  decision: DialogueDecision;
  precedence: number;
}

function elapsedSeconds(state: DialogueState, now: Date): number {
  return (now.getTime() - new Date(state.startedAt).getTime()) / 1000;
}

export function isOpenConversation(schema: GoalSchema): boolean {
  return schema.goal_type === 'open_conversation';
}

/** Silence nudges before the agent politely hangs up. */
export const MAX_SILENCE_NUDGES = 2;

function speaker(schema: GoalSchema) {
  const spec = schema.agent_spec;
  const gender = spec?.persona.gender ?? genderFromVoice(schema.speech?.voice);
  const ctx = {
    agent_name: spec?.persona.name ?? '',
    business_name: spec?.business_name ?? schema.agent_context?.businessName ?? 'your service team',
  };
  return (profile: string, key: PhraseKey, seed: number, extra: Record<string, string> = {}) =>
    phrase(profile, key, { ...ctx, ...extra }, seed, gender);
}

function briefDisclosure(schema: GoalSchema, profile: string, seed: number): string {
  return speaker(schema)(profile, 'disclosure_prefix', seed, {
    business_name: schema.agent_context?.businessName ?? '',
  }).replace(/ for \./, '.');
}

/**
 * The opening for a call to a known person on an agent without a written greeting: it checks they
 * reached the right person and nothing else. Their next reply carries the AI and recording notice.
 */
export function contactOpening(
  schema: GoalSchema,
  state: DialogueState,
  variables: Record<string, unknown> = {},
): string | undefined {
  if (schema.agent_spec || !isOpenConversation(schema) || state.policyState !== 'DISCLOSURE') return undefined;
  const { name, company } = contactAddress(variables);
  if (!name) return undefined;
  return speaker(schema)(
    state.languageProfileVersionId,
    company ? 'contact_opening_company' : 'contact_opening',
    state.turnCount,
    { contact_name: name, contact_company: company ?? '' },
  );
}

/** The notice owed at the start of the caller's next reply, streamed ahead of the model's words. */
export function pendingDisclosure(schema: GoalSchema, state: DialogueState): string {
  return state.disclosurePending
    ? briefDisclosure(schema, state.languageProfileVersionId, state.turnCount)
    : '';
}

/** Put the disclosure after the greeting's first sentence, so the opening still ends on its question. */
function withDisclosure(greeting: string, disclosure: string): string {
  if (!disclosure) return greeting;
  const match = /^(.+?[.!?।])\s+(.+)$/su.exec(greeting);
  return match ? `${match[1]} ${disclosure} ${match[2]}` : `${greeting} ${disclosure}`;
}

export function decideTurn(input: ControllerInput): ControllerResult {
  const now = input.now ?? new Date();
  let state = input.state;
  const schema = input.schema;
  const profileId = state.languageProfileVersionId;
  const callerText = input.callerText?.trim() ?? '';
  const say = speaker(schema);
  const seed = state.turnCount;

  if (callerText) {
    state = { ...state, silenceCount: 0 };
    state = recordTurn(state, {
      id: `turn_${state.turnCount + 1}`,
      speaker: 'caller',
      text: callerText,
      interrupted: false,
    });
  }

  const fallback = (
    action: DialogueDecision['action'],
    speech: string,
    extra?: Partial<DialogueDecision>,
  ): DialogueDecision => ({
    action,
    speech_text: speech,
    proposed_field_updates: [],
    language_profile_id: profileId,
    requires_confirmation: false,
    safe_fallback_key: 'retry_line',
    ...extra,
  });

  if (callerText && detectOptOut(callerText)) {
    state = { ...state, policyState: 'OPTED_OUT' };
    return {
      state,
      precedence: OPT_OUT_PRECEDENCE,
      decision: fallback('OPT_OUT', say(profileId, 'opt_out', seed)),
    };
  }

  // A recording answered a call the agent placed: hang up, and the call does not count as reached.
  if (
    callerText &&
    input.schema.agent_spec?.direction !== 'inbound' &&
    (detectVoicemail(callerText) || input.proposed?.voicemail)
  ) {
    state = { ...state, policyState: 'ENDING', endReason: 'voicemail' };
    return {
      state,
      precedence: SAFETY_PRECEDENCE,
      decision: fallback(
        'END_CALL',
        (input.proposed?.voicemail && input.proposed.speech_text?.trim()) || say(profileId, 'goodbye', seed),
      ),
    };
  }

  // On hold or being put through: a person is coming. Talking to the recording, or taking
  // anything it says as an answer, is how an agent "hears" a yes nobody gave.
  if (
    callerText &&
    input.schema.agent_spec?.direction !== 'inbound' &&
    detectHoldMessage(callerText)
  ) {
    return { state, precedence: SAFETY_PRECEDENCE, decision: fallback('WAIT', '') };
  }

  if (callerText && detectWrongPerson(callerText)) {
    state = { ...state, policyState: 'ENDING' };
    return {
      state,
      precedence: SAFETY_PRECEDENCE,
      decision: fallback('END_CALL', say(profileId, 'wrong_person', seed)),
    };
  }

  if (state.policyState === 'OPTED_OUT') {
    return {
      state: { ...state, policyState: 'ENDING' },
      precedence: OPT_OUT_PRECEDENCE,
      decision: fallback('END_CALL', say(profileId, 'goodbye', seed)),
    };
  }

  if (input.systemEvent === 'silence' && !callerText && state.policyState === 'ACTIVE') {
    const silenceCount = (state.silenceCount ?? 0) + 1;
    if (silenceCount > MAX_SILENCE_NUDGES) {
      state = { ...state, silenceCount, policyState: 'ENDING' };
      return {
        state,
        precedence: LIMIT_PRECEDENCE,
        decision: fallback('END_CALL', say(profileId, 'silence_end', seed)),
      };
    }
    const nudge = say(profileId, 'silence_nudge', silenceCount - 1);
    state = recordTurn(
      { ...state, silenceCount },
      { id: `turn_${state.turnCount + 1}`, speaker: 'agent', text: nudge, interrupted: false },
    );
    return { state, precedence: 5, decision: fallback('ACKNOWLEDGE', nudge) };
  }

  // The caller clearly spoke but no words were recognised: ask once rather than leave them in silence.
  if (input.systemEvent === 'unclear' && !callerText && state.policyState === 'ACTIVE') {
    const line = say(profileId, 'say_again', seed);
    state = recordTurn(state, {
      id: `turn_${state.turnCount + 1}`,
      speaker: 'agent',
      text: line,
      interrupted: false,
    });
    return { state, precedence: 5, decision: fallback('CLARIFY', line) };
  }

  if (isOpenConversation(schema)) {
    return decideOpenConversation(input, state, fallback, now);
  }

  if (state.policyState === 'DISCLOSURE') {
    state = { ...state, policyState: 'ACTIVE' };
    return {
      state,
      precedence: SAFETY_PRECEDENCE,
      decision: fallback('ACKNOWLEDGE', say(profileId, 'scripted_greeting', seed)),
    };
  }

  if (
    state.turnCount >= schema.max_turns ||
    elapsedSeconds(state, now) >= schema.max_duration_seconds
  ) {
    state = { ...state, policyState: 'ENDING' };
    return {
      state,
      precedence: LIMIT_PRECEDENCE,
      decision: fallback('END_CALL', say(profileId, 'limit_end', seed)),
    };
  }

  const proposedUpdates = input.proposed?.proposed_field_updates ?? [];
  // Fields that got a value the caller has not yet been asked to confirm.
  const freshValueFieldIds = new Set<string>();
  for (const update of proposedUpdates) {
    const field = schema.fields.find((f) => f.id === update.field_id);
    if (!field) continue;
    const validated = validateFieldValue(field, update.value);
    if (!validated.ok) continue;
    const current = state.fieldStates[field.id] ?? {
      status: 'PENDING' as const,
      attempts: 0,
      confirmed: false,
    };
    const confirm = needsConfirmation(field, update.confidence, current.confirmed);
    if (
      confirm &&
      (current.status !== 'NEEDS_CONFIRMATION' ||
        JSON.stringify(current.value) !== JSON.stringify(validated.value))
    ) {
      freshValueFieldIds.add(field.id);
    }
    state = {
      ...state,
      fieldStates: {
        ...state.fieldStates,
        [field.id]: {
          status: confirm
            ? 'NEEDS_CONFIRMATION'
            : field.confirmation === 'never'
              ? 'CAPTURED'
              : 'CONFIRMED',
          value: validated.value,
          confidence: update.confidence,
          // Attempts count questions asked, not answers heard; a denied read-back must still get a re-ask.
          attempts: current.attempts ?? 0,
          confirmed: !confirm,
        },
      },
      confirmedCriticalValues:
        !confirm && field.confirmation === 'always'
          ? Array.from(new Set([...state.confirmedCriticalValues, field.id]))
          : state.confirmedCriticalValues,
    };
  }

  const pendingConfirm = schema.fields.find(
    (f) => state.fieldStates[f.id]?.status === 'NEEDS_CONFIRMATION',
  );
  if (pendingConfirm) {
    const current = state.fieldStates[pendingConfirm.id];
    // A value captured or corrected this turn ("four", "no, it's four") must be read back before
    // any yes/no in the same utterance can confirm it.
    const intent =
      freshValueFieldIds.has(pendingConfirm.id) || !callerText
        ? 'unclear'
        : classifyConfirmation(callerText);
    if (intent === 'yes') {
      state = {
        ...state,
        fieldStates: {
          ...state.fieldStates,
          [pendingConfirm.id]: { ...current!, status: 'CONFIRMED', confirmed: true },
        },
        confirmedCriticalValues: Array.from(
          new Set([...state.confirmedCriticalValues, pendingConfirm.id]),
        ),
        currentFieldId: undefined,
      };
    } else if (intent === 'no') {
      state = {
        ...state,
        fieldStates: {
          ...state.fieldStates,
          [pendingConfirm.id]: {
            status: 'PENDING',
            attempts: current?.attempts ?? 0,
            confirmed: false,
          },
        },
      };
    } else {
      return {
        state,
        precedence: CONFIRM_PRECEDENCE,
        decision: fallback(
          'CONFIRM_VALUE',
          say(profileId, 'confirm', seed, {
            label: pendingConfirm.label,
            value: String(current?.value),
          }),
          { target_field_id: pendingConfirm.id, requires_confirmation: true },
        ),
      };
    }
  }

  if (isGoalComplete(schema, state.fieldStates)) {
    state = { ...state, policyState: 'ENDING' };
    return {
      state,
      precedence: 5,
      decision: fallback('END_CALL', say(profileId, 'goal_end', seed)),
    };
  }

  if (input.knowledgeHit && !nextPendingField(schema, state.fieldStates)?.required) {
    return {
      state,
      precedence: 6,
      decision: fallback('ANSWER_KNOWLEDGE', input.knowledgeHit.answer),
    };
  }

  const next = nextPendingField(schema, state.fieldStates);
  if (!next) {
    state = { ...state, policyState: 'ENDING' };
    return {
      state,
      precedence: 5,
      decision: fallback('END_CALL', say(profileId, 'all_done_end', seed)),
    };
  }

  const attempts = (state.fieldStates[next.id]?.attempts ?? 0) + 1;
  state = {
    ...state,
    currentFieldId: next.id,
    fieldStates: {
      ...state.fieldStates,
      [next.id]: {
        ...state.fieldStates[next.id]!,
        status: 'ASKED',
        attempts,
      },
    },
  };

  const speech =
    input.proposed?.speech_text?.trim() ||
    say(profileId, questionKey(next.type), seed, {
      label: next.label.toLowerCase(),
      label_raw: next.label,
    });
  return {
    state,
    precedence: 5,
    decision: fallback('ASK_FIELD', speech, { target_field_id: next.id }),
  };
}

function decideOpenConversation(
  input: ControllerInput,
  state: DialogueState,
  fallback: (
    action: DialogueDecision['action'],
    speech: string,
    extra?: Partial<DialogueDecision>,
  ) => DialogueDecision,
  now: Date,
): ControllerResult {
  const schema = input.schema;
  const spec = schema.agent_spec;
  const profileId = state.languageProfileVersionId;
  const say = speaker(schema);
  const seed = state.turnCount;
  const proposedAction = input.proposed?.action;
  let speech =
    input.proposed?.speech_text?.trim() ||
    (input.callerText
      ? say(profileId, spec ? 'say_again' : 'listening', seed)
      : say(profileId, input.systemEvent === 'resume' ? 'listening' : 'open_fallback', seed));

  // Whatever the model drafted, the agent never claims to be human, and a sincere
  // "are you a bot?" always gets an honest answer.
  const askedIfAi = Boolean(input.callerText && detectAiQuestion(input.callerText));
  if (claimsToBeHuman(speech) || (askedIfAi && !input.proposed?.speech_text?.trim())) {
    speech = say(profileId, 'ai_honest', seed);
  }

  if (state.policyState === 'DISCLOSURE') {
    if (spec) {
      const opening = input.greeting?.trim() || speech;
      const disclosure = [
        spec.disclosure.mode === 'upfront' ? say(profileId, 'upfront_disclosure', seed) : '',
        spec.disclosure.recording_notice ? say(profileId, 'recording_notice', seed) : '',
      ]
        .filter(Boolean)
        .join(' ');
      speech = withDisclosure(opening, disclosure);
    } else if (input.greeting?.trim()) {
      speech = input.greeting.trim();
      state = { ...state, disclosurePending: true };
    } else {
      speech = `${briefDisclosure(schema, profileId, seed)} ${speech}`;
    }
    state = { ...state, policyState: 'ACTIVE' };
  } else if (
    state.disclosurePending &&
    input.callerText?.trim() &&
    proposedAction !== 'END_CALL' &&
    proposedAction !== 'OPT_OUT'
  ) {
    speech = `${pendingDisclosure(schema, state)} ${speech}`;
    state = { ...state, disclosurePending: false };
  }

  if (
    state.turnCount >= schema.max_turns ||
    elapsedSeconds(state, now) >= schema.max_duration_seconds
  ) {
    state = { ...state, policyState: 'ENDING' };
    return {
      state,
      precedence: LIMIT_PRECEDENCE,
      decision: fallback('END_CALL', say(profileId, 'chat_end', seed)),
    };
  }

  if (proposedAction === 'OPT_OUT' || proposedAction === 'END_CALL') {
    state = { ...state, policyState: proposedAction === 'OPT_OUT' ? 'OPTED_OUT' : 'ENDING' };
    return {
      state,
      precedence: proposedAction === 'OPT_OUT' ? OPT_OUT_PRECEDENCE : 5,
      decision: fallback(proposedAction, speech),
    };
  }

  state = recordTurn(state, {
    id: `turn_${state.turnCount + 1}`,
    speaker: 'agent',
    text: speech,
    interrupted: false,
  });
  return {
    state,
    precedence: 5,
    decision: fallback(input.callerText ? 'CLARIFY' : 'ACKNOWLEDGE', speech),
  };
}

function questionKey(type: string): PhraseKey {
  if (type === 'rating') return 'ask_rating';
  if (type === 'boolean') return 'ask_boolean';
  return 'ask_text';
}

export function assertServerValidated(
  decision: DialogueDecision,
  policyState: PolicyState,
): DialogueDecision {
  if (
    policyState === 'OPTED_OUT' &&
    decision.action !== 'OPT_OUT' &&
    decision.action !== 'END_CALL'
  ) {
    return {
      ...decision,
      action: 'OPT_OUT',
      speech_text: 'Understood. I will not call again. Goodbye.',
    };
  }
  if (decision.speech_text.length > 800) {
    return { ...decision, speech_text: decision.speech_text.slice(0, 800) };
  }
  return decision;
}
