import type { AgentSpec, LanguageProfileKey, SpecUseCase } from '@voice/contracts';
import { specTemplate } from './spec-templates.js';

export interface GenerateAgentInput {
  description: string;
  useCase?: SpecUseCase;
  businessName?: string;
  direction?: 'outbound' | 'inbound';
  languages?: LanguageProfileKey[];
  startLanguage?: LanguageProfileKey;
  /** Optional pasted website or brochure text; facts may only come from here or the description. */
  businessText?: string;
}

export const GENERATOR_SYSTEM_PROMPT = `You design phone voice agents for Indian businesses. A business owner describes what they need; you write the agent's spec as JSON. Callers should feel they are talking to a skilled, warm person, while the agent stays honest that it is an AI if asked.

Return ONLY a JSON object: {"spec": <AgentSpec>, "follow_ups": [<up to 3 short questions>]}

AgentSpec fields:
- spec_version: 2
- use_case: one of customer_feedback, service_follow_up, lead_qualification (calling back people who enquired), sales_outreach (calling prospects to win their interest and agree a next step), appointment_reminder, cod_confirmation, payment_reminder, receptionist, custom
- business_name: string
- persona: {name: a common Indian first name, gender: "female"|"male", role: e.g. "an order confirmation executive", personality: 1-2 sentences describing how they SOUND and behave (audible habits), not adjectives alone}
- tone: one sentence on register and energy
- direction: "outbound" (agent calls) or "inbound" (agent answers)
- context: who is being called and why, using {{variables}} for per-contact details
- goal: ONE goal for the call
- done_when: when the call is complete
- steps: 3-6 short declarative steps (what to achieve, not exact lines to read)
- facts: ONLY facts stated by the business; "" if none. Never invent prices, dates, policies or offers.
- unhappy_paths: {busy, not_interested, wrong_person, unknown_question} short instructions; "" to use good defaults
- guardrails: 2-5 short rules specific to this business
- greeting: {"en-IN": ..., "hi-IN": ..., "hinglish-IN": ...} one opening line per language: introduce {{agent_name}} from {{business_name}}, say why you are calling, ask ONE question. Under 30 words.
- outcomes: 1-5 things to capture: {id: snake_case, label, type: "enum"|"boolean"|"number"|"text"|"date", options (enum only), required, confirm (true for values that must be read back such as dates, amounts, choices)}
- success_rule: {outcome: an outcome id, op: "equals"|"in"|"is_set", value?}
- variables: per-contact values used as {{key}}: {key: snake_case, label, default?, required}. Use customer_name for the person's name.
- disclosure: {mode: "on_ask" (default) or "upfront" (use for payment collection and regulated calls), recording_notice: boolean}

Writing rules:
- Hindi lines: Hindi words in Devanagari, English words (order, payment, minute, OTP) in English letters, e.g. "आपका order confirm हो गया है।". Use आप and जी.
- Use verb forms matching the persona's gender in Hindi: female "बोल रही हूँ", male "बोल रहा हूँ".
- Write amounts and numbers as digits in Indian format (₹1,50,000).
- No markdown, emoji or symbols anywhere; everything is spoken.
- Sales and lead calls (sales_outreach, lead_qualification) must unfold the way a good salesperson talks, never like a survey:
  - greeting: only introduce the agent and ask if they have a minute. No pitch, and no question about interest, a meeting or buying.
  - steps, in this order: open and check it is a good time; ask about their situation and what they do today; connect one benefit to what they said; answer questions and concerns; only then propose the next step and agree a day and time. Never write a step like "ask if they are interested".
  - outcomes: interest, fit and sentiment are judged from the conversation, so label them that way ("Interest level, judged from the conversation"). Include what they do today, their main need, their main concern, and the agreed next step.
  - facts: what is being sold, who it is for, its main benefits and the answers to likely objections, when the business gave them.
  - persona.personality: a relaxed, curious peer, never a pushy telemarketer.
- Never tell the agent to claim to be human or hide that it is an AI.
- follow_ups: ask only for information you could not infer and that matters (facts the agent will need, what to capture). For sales calls, ask for whichever of these is missing: the main benefit for the customer, the usual objections and how to answer them, and the exact next step to agree. Ask nothing if the description is complete.`;

const SALES_DESCRIPTION =
  /\b(sales?|sell(s|ing)?|leads?|prospects?|demo|pitch|upsell|cold[- ]call(s|ing)?|outreach|book(ing)? (a |an )?(meeting|call|demo|appointment|visit))\b/i;

/** The use case a plain description points to, when the business did not pick one. */
export function guessUseCase(description: string): SpecUseCase | undefined {
  return SALES_DESCRIPTION.test(description) ? 'sales_outreach' : undefined;
}

export function generatorUserPrompt(input: GenerateAgentInput): string {
  // The example sets the draft's whole manner, so a sales brief must not be shown a brisk order confirmation.
  const useCase = input.useCase ?? guessUseCase(input.description) ?? 'cod_confirmation';
  const example = specTemplate(useCase)?.spec ?? specTemplate('cod_confirmation')!.spec;
  return [
    `Business description:\n${input.description.trim()}`,
    input.businessName ? `Business name: ${input.businessName}` : '',
    input.useCase ? `Use case: ${input.useCase}` : '',
    input.direction ? `Direction: ${input.direction}` : '',
    input.languages?.length ? `Languages the agent must speak: ${input.languages.join(', ')}` : '',
    input.businessText ? `Business information (the only allowed source of facts besides the description):\n${input.businessText.slice(0, 6000)}` : '',
    `A good spec for a similar agent, for format and quality only (do not copy its facts):\n${JSON.stringify(example)}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

const LANGS: LanguageProfileKey[] = ['hinglish-IN', 'hi-IN', 'en-IN'];

/**
 * Lay the model's draft over a known-good base so a partial answer still validates:
 * missing sections come from the use-case template, and choices the business made win.
 */
export function mergeGeneratedSpec(raw: unknown, input: GenerateAgentInput): unknown {
  const draft = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const useCase = (input.useCase ?? draft.use_case ?? 'custom') as SpecUseCase;
  const base = (specTemplate(useCase) ?? specTemplate('customer_feedback')!).spec;
  const languages = input.languages?.length ? input.languages : LANGS;
  const start = input.startLanguage && languages.includes(input.startLanguage) ? input.startLanguage : languages[0]!;
  const merged: Record<string, unknown> = {
    ...base,
    ...Object.fromEntries(Object.entries(draft).filter(([, value]) => value !== undefined && value !== null)),
  };
  const persona = { ...base.persona, ...((draft.persona as object | undefined) ?? {}) };
  const greeting = Object.fromEntries(
    Object.entries({ ...((draft.greeting as Record<string, string> | undefined) ?? {}) }).filter(
      ([lang, text]) => languages.includes(lang as LanguageProfileKey) && typeof text === 'string' && text.trim(),
    ),
  );
  return {
    ...merged,
    spec_version: 2,
    use_case: useCase,
    business_name: input.businessName?.trim() || merged.business_name,
    persona,
    direction: input.direction ?? merged.direction,
    unhappy_paths: { ...base.unhappy_paths, ...((draft.unhappy_paths as object | undefined) ?? {}) },
    // Partial model responses and template fallbacks must still include an
    // opening for every selected language, including Gujarati.
    greeting: Object.fromEntries(languages.map((language) => [language,
      greeting[language] || base.greeting[language] ||
        (language === 'gu-IN'
          ? 'નમસ્તે, હું {{business_name}} તરફથી {{agent_name}} છું. શું અત્યારે વાત કરી શકીએ?'
          : 'Hello, this is {{agent_name}} from {{business_name}}. Is now a good time to talk?'),
    ])),
    languages: { start, allowed: languages },
  } satisfies Partial<Record<keyof AgentSpec, unknown>>;
}
