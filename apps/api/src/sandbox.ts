import type { GoalSchema, DialogueDecision } from '@voice/contracts';
import {
  createInitialDialogueState,
  decideTurn,
  isOpenConversation,
  matchKnowledge,
} from '@voice/domain';
import type { KnowledgeEntry } from '@voice/domain';
import type { Config } from './config.js';
import { isLiveLlm, proposeConversationTurn, proposeTurn } from './providers/llm.js';
import { decideGuidedTurn, isGuided, type GuidedSchema } from './guided-turn.js';

type SandboxTranscript = Array<{ speaker: string; text: string; action?: string; llm?: boolean }>;

/** Rehearse a v2 agent through exactly the turn logic live calls use. */
async function simulateGuidedConversation(input: {
  schema: GuidedSchema;
  callerTurns: string[];
  languageProfileId: string;
  knowledge?: KnowledgeEntry[];
  config?: Config;
  variables?: Record<string, unknown>;
}) {
  let state = createInitialDialogueState({
    callId: 'sandbox',
    agentVersionId: 'draft',
    languageProfileVersionId: input.languageProfileId,
    schema: input.schema,
  });
  const transcript: SandboxTranscript = [];
  const common = {
    config: input.config,
    schema: input.schema,
    knowledge: input.knowledge ?? [],
    variables: input.variables,
  };
  const opening = await decideGuidedTurn({ ...common, state });
  state = opening.result.state;
  transcript.push({ speaker: 'agent', text: opening.result.decision.speech_text, action: opening.result.decision.action, llm: false });
  for (const caller of input.callerTurns) {
    if (state.policyState === 'ENDING' || state.policyState === 'OPTED_OUT') break;
    const turn = await decideGuidedTurn({ ...common, state, callerText: caller });
    state = turn.result.state;
    transcript.push({ speaker: 'caller', text: caller });
    transcript.push({
      speaker: 'agent',
      text: turn.result.decision.speech_text,
      action: turn.result.decision.action,
      llm: Boolean(turn.proposed),
    });
  }
  return { state, transcript, llm: transcript.some((turn) => turn.llm === true) };
}

export async function simulateSandboxConversation(input: {
  schema: GoalSchema;
  callerTurns: string[];
  languageProfileId: string;
  knowledge?: KnowledgeEntry[];
  config?: Config;
  variables?: Record<string, unknown>;
}) {
  const schema = input.schema;
  if (isGuided(schema)) return simulateGuidedConversation({ ...input, schema });
  let state = createInitialDialogueState({
    callId: 'sandbox',
    agentVersionId: 'draft',
    languageProfileVersionId: input.languageProfileId,
    schema: input.schema,
  });
  const transcript: SandboxTranscript = [];
  let openingLlm = false;
  let openingProposed: Partial<DialogueDecision> | undefined;
  if (input.config && isLiveLlm(input.config) && isOpenConversation(input.schema)) {
    const llm = await proposeConversationTurn({
      config: input.config,
      languageProfileId: input.languageProfileId,
      recentTurns: state.recentTurns,
      knowledge: input.knowledge,
      agentContext: input.schema.agent_context,
    });
    if (llm) {
      openingProposed = llm;
      openingLlm = true;
    }
  }
  const first = decideTurn({ schema: input.schema, state, proposed: openingProposed });
  state = first.state;
  transcript.push({
    speaker: 'agent',
    text: first.decision.speech_text,
    action: first.decision.action,
    llm: openingLlm,
  });

  for (const caller of input.callerTurns) {
    if (state.policyState === 'ENDING' || state.policyState === 'OPTED_OUT') break;
    const knowledgeHit = matchKnowledge(input.knowledge ?? [], caller);
    let proposed: Partial<DialogueDecision> | null = regexProposal(caller, input.languageProfileId);
    let usedLlm = false;
    if (input.config && isLiveLlm(input.config)) {
      const llm = isOpenConversation(input.schema)
        ? await proposeConversationTurn({
            config: input.config,
            callerText: caller,
            languageProfileId: input.languageProfileId,
            recentTurns: state.recentTurns,
            knowledge: input.knowledge,
            agentContext: input.schema.agent_context,
          })
        : await proposeTurn({
            config: input.config,
            schema: input.schema,
            callerText: caller,
            languageProfileId: input.languageProfileId,
            fieldSummary: JSON.stringify(state.fieldStates),
            knowledge: input.knowledge,
          });
      if (llm) {
        proposed = llm;
        usedLlm = true;
      }
    }
    const result = decideTurn({
      schema: input.schema,
      state,
      callerText: caller,
      proposed: proposed ?? undefined,
      knowledgeHit,
    });
    state = result.state;
    transcript.push({ speaker: 'caller', text: caller });
    transcript.push({
      speaker: 'agent',
      text: result.decision.speech_text,
      action: result.decision.action,
      llm: usedLlm,
    });
  }
  return { state, transcript, llm: transcript.some((turn) => turn.llm === true) };
}

function regexProposal(text: string, languageProfileId: string) {
  const rating = extractRating(text);
  if (rating !== null) {
    return {
      action: 'ASK_FIELD' as const,
      speech_text: 'ok',
      language_profile_id: languageProfileId,
      proposed_field_updates: [
        {
          field_id: 'satisfaction',
          value: rating,
          confidence: 0.9,
          supporting_turn_ids: ['sandbox'],
        },
      ],
    };
  }
  return booleanUpdate(text, languageProfileId);
}

function extractRating(text: string): number | null {
  const m = text.match(/\b([1-5])\b/) || text.match(/\b(one|two|three|four|five)\b/i);
  if (!m) return null;
  const map: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
  return map[m[1]!.toLowerCase()] ?? Number(m[1]);
}

function booleanUpdate(text: string, languageProfileId: string) {
  const t = text.toLowerCase();
  if (
    /\b(resolved|yes it was|haan resolved)\b/.test(t) &&
    !/\b(not resolved|was not|nahi|no it was not)\b/.test(t)
  ) {
    return {
      action: 'ASK_FIELD' as const,
      speech_text: 'ok',
      language_profile_id: languageProfileId,
      proposed_field_updates: [
        {
          field_id: 'issue_resolved',
          value: true,
          confidence: 0.8,
          supporting_turn_ids: ['sandbox'],
        },
      ],
    };
  }
  if (/\b(not resolved|was not|nahi|no it was not)\b/.test(t)) {
    return {
      action: 'ASK_FIELD' as const,
      speech_text: 'ok',
      language_profile_id: languageProfileId,
      proposed_field_updates: [
        {
          field_id: 'issue_resolved',
          value: false,
          confidence: 0.85,
          supporting_turn_ids: ['sandbox'],
        },
      ],
    };
  }
  return null;
}
