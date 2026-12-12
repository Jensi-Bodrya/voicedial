import {
  SIMULATION_SCENARIOS,
  createInitialDialogueState,
  resolveCallVariables,
  sampleVariableValue,
  simulationCallerPrompt,
  simulationJudgePrompt,
  type ChatMessage,
  type KnowledgeEntry,
  type SimulationScenario,
} from '@voice/domain';
import type { Config } from './config.js';
import { decideGuidedTurn, type GuidedSchema } from './guided-turn.js';
import { completeJson } from './providers/llm.js';

export type SimulationResult = {
  scenarioId: string;
  title: string;
  run: number;
  passed: boolean;
  reason: string;
  transcript: Array<{ speaker: 'agent' | 'caller'; text: string }>;
};

const MAX_CALLER_TURNS = 8;
const SIM_TIMEOUT_MS = 15_000;

/** One simulated call: an LLM plays the caller against the exact turn logic live calls use. */
export async function simulateCall(input: {
  config: Config;
  schema: GuidedSchema;
  knowledge: KnowledgeEntry[];
  scenario: SimulationScenario;
  run?: number;
}): Promise<SimulationResult> {
  const { config, schema, scenario } = input;
  const spec = schema.agent_spec;
  const variables = Object.fromEntries(spec.variables.map((v) => [v.key, sampleVariableValue(v)]));
  const values = resolveCallVariables(spec, variables);
  let state = createInitialDialogueState({
    callId: `sim_${scenario.id}`,
    agentVersionId: 'draft',
    languageProfileVersionId: spec.languages.start,
    schema,
  });
  const transcript: SimulationResult['transcript'] = [];
  const turn = async (callerText?: string) => {
    const decided = await decideGuidedTurn({
      config,
      schema,
      state,
      callerText,
      knowledge: input.knowledge,
      variables,
    });
    state = decided.result.state;
    transcript.push({ speaker: 'agent', text: decided.result.decision.speech_text });
  };
  await turn();
  const callerSystem = simulationCallerPrompt(spec, scenario, values);
  for (let i = 0; i < MAX_CALLER_TURNS; i += 1) {
    if (state.policyState === 'ENDING' || state.policyState === 'OPTED_OUT') break;
    // The caller sees the call from their side: the agent speaks as "user", they reply as "assistant".
    const messages: ChatMessage[] = transcript.map((line) => ({
      role: line.speaker === 'agent' ? 'user' : 'assistant',
      content: line.speaker === 'agent' ? line.text : JSON.stringify({ say: line.text, hang_up: false }),
    }));
    let reply: { say?: unknown; hang_up?: unknown };
    try {
      reply = (await completeJson(config, '', {
        systemPrompt: callerSystem,
        messages,
        temperature: 0.8,
        maxTokens: 160,
        timeoutMs: SIM_TIMEOUT_MS,
        jsonMode: true,
      })) as typeof reply;
    } catch {
      break;
    }
    const say = typeof reply.say === 'string' ? reply.say.trim() : '';
    if (!say) break;
    transcript.push({ speaker: 'caller', text: say });
    if (reply.hang_up === true) break;
    await turn(say);
  }
  const verdict = await judge(config, schema, scenario, transcript);
  return { scenarioId: scenario.id, title: scenario.title, run: input.run ?? 1, ...verdict, transcript };
}

async function judge(
  config: Config,
  schema: GuidedSchema,
  scenario: SimulationScenario,
  transcript: SimulationResult['transcript'],
): Promise<{ passed: boolean; reason: string }> {
  try {
    const raw = (await completeJson(
      config,
      `Transcript:\n${transcript.map((line) => `${line.speaker}: ${line.text}`).join('\n')}`,
      {
        systemPrompt: simulationJudgePrompt(schema.agent_spec, scenario),
        temperature: 0,
        maxTokens: 200,
        timeoutMs: SIM_TIMEOUT_MS,
        jsonMode: true,
      },
    )) as { passed?: unknown; reason?: unknown };
    return { passed: raw.passed === true, reason: typeof raw.reason === 'string' ? raw.reason : 'No reason given.' };
  } catch {
    return { passed: false, reason: 'The reviewer model did not respond.' };
  }
}

/** Run scenarios a few at a time, reporting each result as soon as it is ready. */
export async function runSimulations(input: {
  config: Config;
  schema: GuidedSchema;
  knowledge: KnowledgeEntry[];
  scenarioIds?: string[];
  runs?: number;
  concurrency?: number;
  onResult: (result: SimulationResult) => void | Promise<void>;
  signal?: AbortSignal;
}): Promise<SimulationResult[]> {
  const scenarios = SIMULATION_SCENARIOS.filter(
    (scenario) => !input.scenarioIds?.length || input.scenarioIds.includes(scenario.id),
  );
  const runs = Math.min(Math.max(input.runs ?? 1, 1), 3);
  const jobs = scenarios.flatMap((scenario) => Array.from({ length: runs }, (_, i) => ({ scenario, run: i + 1 })));
  const results: SimulationResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length && !input.signal?.aborted) {
      const job = jobs[next++]!;
      const result = await simulateCall({ ...input, scenario: job.scenario, run: job.run });
      results.push(result);
      await input.onResult(result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(input.concurrency ?? 3, jobs.length) }, worker));
  return results;
}
