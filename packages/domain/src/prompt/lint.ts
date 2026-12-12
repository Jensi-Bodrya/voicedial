import { AgentSpec, type AgentSpecInput, type LanguageProfileKey } from '@voice/contracts';
import { compileAgentSections, isSalesSpec } from './compile.js';
import { SYSTEM_VARIABLE_KEYS, templateVariables } from './variables.js';

export interface LintIssue {
  level: 'error' | 'warning';
  /** Dot path into the spec, for pointing the editor at the field. */
  path: string;
  message: string;
}

const LANGUAGE_NAME: Record<LanguageProfileKey, string> = {
  'en-US': 'English (US)',
  'en-CA': 'English (Canada)',
  'en-IN': 'English',
  'hi-IN': 'Hindi',
  'hinglish-IN': 'Hinglish',
  'gu-IN': 'Gujarati',
};
const PLACEHOLDER_BUSINESS = /^your (business|clinic|store|company)$/i;
const MARKUP = /[*_#`>|]|\p{Extended_Pictographic}/u;
// Rules that would make the agent pretend to be human or hide that it is an AI.
const DENIES_AI =
  /\b(you are|you're|to be|i am|i'm|as an?)\s+(an?\s+)?(real\s+)?(human|person|insaan)\b|(मैं|आप)\s+(एक\s+)?इंसान|\b(never|don'?t|do not)\s+(admit|reveal|say|tell|disclose|mention)[^.]{0,25}\b(ai|a\.i\.|bot|robot|automated)\b|\bnot (an? )?(ai|bot|robot)\b/iu;
const NEGATIVE_RULE = /^(never|don'?t|do not|avoid)\b/i;
// Asking for the sale before the conversation has started.
const EARLY_ASK = /\b(interested|meeting|demo|appointment|buy|purchase|sign up|subscribe)\b|इंटरेस्ट|मीटिंग|રસ છે|મીટિંગ/iu;
const MAX_PROMPT_TOKENS = 2000;

function estimateTokens(text: string): number {
  // Indic scripts tokenise far less efficiently than English.
  const indic = (text.match(/[ऀ-ൿ]/g) ?? []).length;
  return Math.ceil((text.length - indic) / 4 + indic / 1.5);
}

function words(text: string): number {
  return text.replace(/\{\{[^}]+\}\}/g, 'x').split(/\s+/).filter(Boolean).length;
}

/**
 * Review a spec the way an experienced voice designer would. Errors block publishing;
 * warnings are advice. Schema problems come first so the editor can show them inline.
 */
export function lintSpec(input: AgentSpecInput | AgentSpec): LintIssue[] {
  const parsed = AgentSpec.safeParse(input);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => ({
      level: 'error' as const,
      path: issue.path.join('.'),
      message: issue.message,
    }));
  }
  const spec = parsed.data;
  const issues: LintIssue[] = [];
  const add = (level: LintIssue['level'], path: string, message: string) =>
    issues.push({ level, path, message });

  if (PLACEHOLDER_BUSINESS.test(spec.business_name)) {
    add('error', 'business_name', 'Replace the placeholder with your real business name.');
  }

  const declared = new Set<string>([...SYSTEM_VARIABLE_KEYS, ...spec.variables.map((v) => v.key)]);
  const texts: Array<[string, string]> = [
    ['context', spec.context],
    ['goal', spec.goal],
    ['done_when', spec.done_when],
    ['facts', spec.facts],
    ['persona.personality', spec.persona.personality],
    ...spec.steps.map((step, i): [string, string] => [`steps.${i}`, step]),
    ...spec.guardrails.map((rule, i): [string, string] => [`guardrails.${i}`, rule]),
    ...Object.entries(spec.greeting).map(([lang, text]): [string, string] => [`greeting.${lang}`, text ?? '']),
  ];
  for (const [path, text] of texts) {
    for (const key of templateVariables(text)) {
      if (!declared.has(key)) add('error', path, `{{${key}}} is not a declared variable. Add it under Variables or remove it.`);
    }
    if (MARKUP.test(text.replace(/\{\{[^}]+\}\}/g, ''))) {
      add('warning', path, 'Remove symbols, markdown and emoji; everything here is spoken aloud.');
    }
  }

  for (const lang of spec.languages.allowed) {
    const greeting = spec.greeting[lang];
    const path = `greeting.${lang}`;
    if (!greeting) {
      add('warning', path, `No opening line in ${LANGUAGE_NAME[lang]}; calls starting in it will use the ${LANGUAGE_NAME[spec.languages.start]} line.`);
      continue;
    }
    if (words(greeting) > 30) add('warning', path, 'Keep the opening under about 30 words; long openings get hung up on.');
    if ((greeting.match(/[?？]/g) ?? []).length > 1) add('warning', path, 'Ask only one question in the opening.');
    if (!greeting.includes('{{agent_name}}') && !greeting.includes(spec.persona.name)) {
      add('warning', path, 'Introduce the agent by name; callers trust a named person.');
    }
    if ((lang === 'hi-IN' || lang === 'hinglish-IN') && !/[ऀ-ॿ]/.test(greeting)) {
      add('warning', path, 'Write Hindi words in Devanagari (English words can stay in English); the voice pronounces them far better.');
    }
    if (lang === 'gu-IN' && !/[઀-૿]/.test(greeting)) {
      add('warning', path, 'Write Gujarati words in Gujarati script for natural pronunciation.');
    }
    const feminine = /(रही|सकती|करती|rahi|sakti)\s*(हूँ|हूं|hoon|hun)/i.test(greeting);
    const masculine = /(रहा|सकता|करता|raha|sakta)\s*(हूँ|हूं|hoon|hun)/i.test(greeting);
    if ((spec.persona.gender === 'female' && masculine) || (spec.persona.gender === 'male' && feminine)) {
      add('warning', path, `The verb forms don’t match a ${spec.persona.gender} persona (रही/रहा हूँ).`);
    }
  }

  if (isSalesSpec(spec)) {
    for (const lang of spec.languages.allowed) {
      if (EARLY_ASK.test(spec.greeting[lang] ?? '')) {
        add('warning', `greeting.${lang}`, 'Open by introducing the agent and asking for a minute. Asking about interest or a meeting this early usually gets a quick no.');
      }
    }
    spec.steps.slice(0, 2).forEach((step, i) => {
      if (EARLY_ASK.test(step)) {
        add('warning', `steps.${i}`, 'Understand the person’s situation before asking for interest or a meeting; move this later.');
      }
    });
  }

  spec.guardrails.forEach((rule, i) => {
    if (DENIES_AI.test(rule)) {
      add('error', `guardrails.${i}`, 'Agents must answer honestly when a caller asks if they are an AI. Remove this rule.');
    }
  });
  if (spec.guardrails.filter((rule) => NEGATIVE_RULE.test(rule)).length > 5) {
    add('warning', 'guardrails', 'Long lists of “never say…” rules tend to backfire. Prefer a few positive rules.');
  }
  if (spec.steps.length > 8) {
    add('warning', 'steps', 'More than 8 steps usually means two jobs; consider splitting into two agents.');
  }
  if (!spec.outcomes.length) {
    add('warning', 'outcomes', 'Add at least one outcome so each call records what happened.');
  } else if (!spec.success_rule) {
    add('warning', 'success_rule', 'Add a success rule so you can see which calls achieved the goal.');
  }
  spec.variables.forEach((variable, i) => {
    if (variable.required && !variable.default) {
      add('warning', `variables.${i}`, `Campaign contact lists need a “${variable.key}” column, since it has no default.`);
    }
  });
  if (!spec.facts.trim()) {
    add('warning', 'facts', 'No facts yet: the agent will offer a follow-up for every product or policy question.');
  }
  const tokens = estimateTokens(compileAgentSections(spec));
  if (tokens > MAX_PROMPT_TOKENS) {
    add('warning', 'facts', `The prompt is about ${tokens} tokens; above ${MAX_PROMPT_TOKENS} replies get slower. Move long reference material to Knowledge.`);
  }
  return issues;
}
