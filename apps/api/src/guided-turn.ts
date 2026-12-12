import type { AgentSpec, DialogueState, GoalSchema } from '@voice/contracts';
import {
  buildChatMessages,
  compileSystemPrompt,
  contactFacts,
  decideTurn,
  detectAiQuestion,
  matchKnowledge,
  renderGreeting,
  resolveCallVariables,
  updateLanguageState,
  type ControllerResult,
  type KnowledgeEntry,
} from '@voice/domain';
import type { Config } from './config.js';
import { liveConfig } from './providers/models.js';
import {
  isLiveLlm,
  proposeGuidedTurn,
  proposeGuidedTurnStream,
  warmGuidedPrompt,
  type LlmProposal,
} from './providers/llm.js';

export type GuidedSchema = GoalSchema & { agent_spec: AgentSpec };

export function isGuided(schema: GoalSchema): schema is GuidedSchema {
  return Boolean(schema.agent_spec);
}

export type GuidedTurnInput = {
  /** Without a live LLM config the controller answers alone (offline rehearsal). */
  config?: Config;
  schema: GuidedSchema;
  state: DialogueState;
  callerText?: string | null;
  knowledge: KnowledgeEntry[];
  /** Per-call values (contact name, CSV columns) stored on the session at call creation. */
  variables?: Record<string, unknown>;
  systemEvent?: 'silence' | 'unclear' | 'resume';
  detected?: { language?: string | null; confidence?: number | null };
  /** When set, a normal reply streams speech as it is generated. */
  onSpeechDelta?: (text: string) => void | Promise<void>;
  /** Called before any speech when the caller's language changes, so TTS can switch first. */
  onLanguageChange?: (language: string) => void;
  signal?: AbortSignal;
};

export type GuidedTurnResult = {
  result: ControllerResult;
  proposed?: LlmProposal;
  /** The language the agent should speak from this turn on, when it changed. */
  languageChanged?: string;
  streamed: boolean;
};

const HINDI_FAMILY = new Set(['hi-IN', 'hinglish-IN']);

// The agent stopped mid-line because it heard the caller, who then said nothing it could answer.
const RESUME_CUE = '(They made a sound, then said nothing you could make out.)';
const RESUME_NOTE =
  'Pick the call back up in one short, natural sentence: finish the point you were making in fresh words, or ask your question again. No greeting and no long apology.';

/**
 * Follow the caller's language within what the spec allows. Hindi and Hinglish are one family:
 * speech recognition reports Hinglish as Hindi, and the model mirrors the mix anyway.
 */
export function followCallerLanguage(
  state: DialogueState,
  spec: AgentSpec,
  callerText: string,
  detected?: GuidedTurnInput['detected'],
): DialogueState {
  const active = state.languageProfileVersionId;
  const current = state.languageState ?? { activeProfile: active, detected: [] };
  let code = detected?.language ?? active;
  if (HINDI_FAMILY.has(active) && /^hi/i.test(code)) code = active;
  const next = updateLanguageState(
    { ...current, activeProfile: active },
    { code, confidence: detected?.language ? (detected.confidence ?? 0.85) : 0 },
    callerText,
    state.turnCount,
  );
  const allowed = spec.languages.allowed as string[];
  const profile = allowed.includes(next.activeProfile) ? next.activeProfile : active;
  return { ...state, languageState: { ...next, activeProfile: profile }, languageProfileVersionId: profile };
}

/** The values and system prompt a call runs with; stable for the whole call so prompts cache. */
export function guidedCallPrompt(
  schema: GuidedSchema,
  state: DialogueState,
  knowledge: KnowledgeEntry[],
  variables: Record<string, unknown> = {},
) {
  const values = resolveCallVariables(schema.agent_spec, variables, new Date(state.startedAt));
  const systemPrompt = compileSystemPrompt({
    spec: schema.agent_spec,
    values,
    language: state.languageState?.activeProfile ?? state.languageProfileVersionId,
    knowledge,
    contact: contactFacts(variables, values),
  });
  return { values, systemPrompt };
}

export async function decideGuidedTurn(input: GuidedTurnInput): Promise<GuidedTurnResult> {
  const { schema } = input;
  const config = input.config && liveConfig(input.config, schema.speech?.replyModel);
  const spec = schema.agent_spec;
  const callerText = input.callerText?.trim() ?? '';
  let state = input.state;
  const before = state.languageProfileVersionId;
  if (callerText) state = followCallerLanguage(state, spec, callerText, input.detected);
  const languageChanged = state.languageProfileVersionId !== before ? state.languageProfileVersionId : undefined;
  if (languageChanged) input.onLanguageChange?.(languageChanged);
  const { values, systemPrompt } = guidedCallPrompt(schema, input.state, input.knowledge, input.variables);

  // The opening line is the business's greeting, spoken exactly; no model call.
  if (state.policyState === 'DISCLOSURE' && !callerText) {
    const greeting = renderGreeting(spec, state.languageProfileVersionId, values);
    if (config) void warmGuidedPrompt(config, systemPrompt);
    return { result: decideTurn({ schema, state, greeting }), languageChanged, streamed: false };
  }

  if (input.systemEvent === 'resume' && !callerText && state.policyState === 'ACTIVE') {
    const drafted =
      config && isLiveLlm(config)
        ? await proposeGuidedTurn({
            config,
            systemPrompt,
            messages: buildChatMessages(state.recentTurns, RESUME_CUE, RESUME_NOTE),
            language: state.languageProfileVersionId,
          })
        : null;
    // Only the words are used: picking the call back up never ends it.
    const proposed = drafted?.speech_text ? { speech_text: drafted.speech_text } : undefined;
    return {
      result: decideTurn({ schema, state, systemEvent: 'resume', proposed }),
      proposed: drafted ?? undefined,
      languageChanged,
      streamed: false,
    };
  }

  // Safety, limits and silence are decided by the controller alone, in the caller's language.
  const preflight = decideTurn({ schema, state, callerText, systemEvent: input.systemEvent });
  if (
    input.systemEvent ||
    !callerText ||
    preflight.decision.action === 'OPT_OUT' ||
    preflight.decision.action === 'END_CALL' ||
    preflight.decision.action === 'WAIT' ||
    !config ||
    !isLiveLlm(config)
  ) {
    return { result: preflight, languageChanged, streamed: false };
  }

  const askedIfAi = detectAiQuestion(callerText);
  const hit = matchKnowledge(input.knowledge, callerText);
  const notes = [
    askedIfAi
      ? 'They are asking whether you are an AI. Say yes in one short, natural sentence, then carry on with the call.'
      : '',
    hit ? `Approved answer you can use: ${hit.answer}` : '',
    languageChanged ? `Reply in ${languageChanged.replace('-IN', '')} from now on.` : '',
  ].filter(Boolean);
  const messages = buildChatMessages(state.recentTurns, callerText, notes.join(' ') || undefined);
  const turn = { config, systemPrompt, messages, language: state.languageProfileVersionId };
  // Honesty answers are checked before anyone hears them, so they are never streamed.
  const stream = Boolean(input.onSpeechDelta) && !askedIfAi;
  const proposed =
    (stream
      ? await proposeGuidedTurnStream(turn, input.onSpeechDelta!, input.signal)
      : await proposeGuidedTurn(turn)) ?? undefined;
  const result = decideTurn({ schema, state, callerText, proposed });
  return { result, proposed, languageChanged, streamed: stream && Boolean(proposed) };
}
