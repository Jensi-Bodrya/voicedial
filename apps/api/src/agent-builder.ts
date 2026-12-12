import {
  AgentBusiness,
  AgentSpec,
  LanguageProfileKey,
  SpecUseCase,
  type AgentSpeech,
} from '@voice/contracts';
import {
  GENERATOR_SYSTEM_PROMPT,
  compileSystemPrompt,
  generatorUserPrompt,
  legacySpecFromBusiness,
  lintSpec,
  mergeGeneratedSpec,
  renderGreeting,
  resolveCallVariables,
  specTemplate,
  type ChatMessage,
  type GenerateAgentInput,
} from '@voice/domain';
import { z } from 'zod';
import type { Config } from './config.js';
import { completeJson, isLiveLlm } from './providers/llm.js';

export const GenerateRequest = z.object({
  description: z.string().trim().min(15, 'Describe what the agent should do in a sentence or two.').max(4000),
  useCase: SpecUseCase.optional(),
  businessName: z.string().trim().min(2).max(160).optional(),
  direction: z.enum(['outbound', 'inbound']).optional(),
  languages: z.array(LanguageProfileKey).min(1).optional(),
  startLanguage: LanguageProfileKey.optional(),
  businessText: z.string().max(12000).optional(),
});

const GENERATE_TIMEOUT_MS = 25_000;

function issuesText(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || 'spec'}: ${issue.message}`).join('\n');
}

function asFollowUps(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 3)
    : [];
}

/** A usable draft without the model: the closest template, carrying the business's words. */
function templateDraft(input: GenerateAgentInput): AgentSpec {
  const base = mergeGeneratedSpec(
    {
      context: input.description.slice(0, 2000).padEnd(10, '.'),
      facts: input.businessText?.slice(0, 6000) ?? '',
    },
    input,
  );
  return AgentSpec.parse(base);
}

/**
 * Draft a complete agent from a plain description, the way Sarvam's Genie and ElevenLabs'
 * templates help non-experts start. One repair round fixes schema slips; anything still
 * invalid falls back to the use-case template so the builder always gets an editable draft.
 */
export async function generateAgentSpec(config: Config, input: GenerateAgentInput) {
  if (!isLiveLlm(config)) {
    return {
      spec: templateDraft(input),
      followUps: ['What facts should the agent be able to share, such as prices, timings or policies?'],
      generated: false,
    };
  }
  const messages: ChatMessage[] = [{ role: 'user', content: generatorUserPrompt(input) }];
  const options = {
    systemPrompt: GENERATOR_SYSTEM_PROMPT,
    temperature: 0.4,
    maxTokens: 3000,
    timeoutMs: GENERATE_TIMEOUT_MS,
    jsonMode: true,
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let raw: { spec?: unknown; follow_ups?: unknown };
    try {
      raw = (await completeJson(config, '', { ...options, messages })) as typeof raw;
    } catch {
      break;
    }
    const parsed = AgentSpec.safeParse(mergeGeneratedSpec(raw.spec ?? raw, input));
    if (parsed.success) {
      return { spec: parsed.data, followUps: asFollowUps(raw.follow_ups), generated: true };
    }
    messages.push(
      { role: 'assistant', content: JSON.stringify(raw) },
      { role: 'user', content: `Fix these problems and return the full JSON again:\n${issuesText(parsed.error)}` },
    );
  }
  return {
    spec: templateDraft(input),
    followUps: ['What facts should the agent be able to share, such as prices, timings or policies?'],
    generated: false,
  };
}

/**
 * What the agent will actually say and see, for the editor's preview. Variables without a
 * value show as [label] so the business can spot what each contact row must supply.
 */
export function previewSpec(rawSpec: unknown, values: Record<string, unknown> = {}) {
  const lint = lintSpec(rawSpec as AgentSpec);
  const parsed = AgentSpec.safeParse(rawSpec);
  if (!parsed.success) return { ok: false as const, lint };
  const spec = parsed.data;
  const sample = {
    first_name: '[First name]',
    ...Object.fromEntries(spec.variables.map((v) => [v.key, v.default || `[${v.label}]`])),
  };
  const resolved = resolveCallVariables(spec, { ...sample, ...values });
  const greetings = Object.fromEntries(
    spec.languages.allowed.map((lang) => [lang, renderGreeting(spec, lang, resolved)]),
  );
  return {
    ok: true as const,
    lint,
    greetings,
    systemPrompt: compileSystemPrompt({ spec, values: resolved, language: spec.languages.start }),
  };
}

/** Convert a v1 draft (business brief) into a spec for the new editor; nothing is saved. */
export function upgradeLegacyDraft(draft: {
  business?: unknown;
  identity?: string;
  speech?: Partial<AgentSpeech>;
  spec?: unknown;
}): AgentSpec | null {
  if (draft.spec) return null;
  const business = AgentBusiness.safeParse(draft.business);
  if (!business.success) return null;
  return legacySpecFromBusiness({ business: business.data, identity: draft.identity ?? '', speech: draft.speech });
}

export function templateCatalogue() {
  return SpecUseCase.options
    .map((key) => specTemplate(key))
    .filter((template): template is NonNullable<typeof template> => Boolean(template));
}
