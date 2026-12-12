import {
  AgentSpec,
  type AgentBusiness,
  type AgentSpeech,
  type LanguageProfileKey,
  type SpecUseCase,
} from '@voice/contracts';
import { genderFromVoice, type PersonaGender } from './phrases.js';

const DEFAULT_GREETING: Record<LanguageProfileKey, Record<PersonaGender, string>> = {
  'en-US': { female: 'Hi, this is {{agent_name}} from {{business_name}}. Is this a good time to talk?', male: 'Hi, this is {{agent_name}} from {{business_name}}. Is this a good time to talk?' },
  'en-CA': { female: 'Hello, this is {{agent_name}} from {{business_name}}. Is this a good time to talk?', male: 'Hello, this is {{agent_name}} from {{business_name}}. Is this a good time to talk?' },
  'en-IN': {
    female: 'Hi, this is {{agent_name}} from {{business_name}}. Is this a good time to talk for a minute?',
    male: 'Hi, this is {{agent_name}} from {{business_name}}. Is this a good time to talk for a minute?',
  },
  'hi-IN': {
    female: 'नमस्ते, मैं {{business_name}} से {{agent_name}} बोल रही हूँ। क्या अभी दो minute बात हो सकती है?',
    male: 'नमस्ते, मैं {{business_name}} से {{agent_name}} बोल रहा हूँ। क्या अभी दो minute बात हो सकती है?',
  },
  'hinglish-IN': {
    female: 'Hello, मैं {{business_name}} से {{agent_name}} बोल रही हूँ। क्या अभी दो minute बात कर सकते हैं?',
    male: 'Hello, मैं {{business_name}} से {{agent_name}} बोल रहा हूँ। क्या अभी दो minute बात कर सकते हैं?',
  },
  'gu-IN': {
    female: 'નમસ્તે, હું {{business_name}} તરફથી {{agent_name}} બોલું છું. શું અત્યારે બે મિનિટ વાત થઈ શકે?',
    male: 'નમસ્તે, હું {{business_name}} તરફથી {{agent_name}} બોલું છું. શું અત્યારે બે મિનિટ વાત થઈ શકે?',
  },
};

export function defaultGreeting(language: LanguageProfileKey, gender: PersonaGender): string {
  return DEFAULT_GREETING[language][gender];
}

const USE_CASE: Record<AgentBusiness['useCase'], SpecUseCase> = {
  customer_feedback: 'customer_feedback',
  service_follow_up: 'service_follow_up',
  sales: 'lead_qualification',
  marketing: 'custom',
  custom: 'custom',
};

function splitSteps(instructions: string): string[] {
  const parts = instructions
    .split(/\n+|(?<=[.!?।])\s+/u)
    .map((part) => part.replace(/^[-*\d.)\s]+/, '').trim())
    .filter((part) => part.length >= 5);
  return (parts.length ? parts : [instructions.trim()]).slice(0, 12).map((step) => step.slice(0, 400));
}

/**
 * Convert a v1 business brief into a spec. Disclosure stays upfront with the recording notice,
 * matching what these agents said before, until the business chooses otherwise.
 */
export function legacySpecFromBusiness(input: {
  business: AgentBusiness;
  identity: string;
  speech?: Partial<AgentSpeech>;
}): AgentSpec {
  const { business } = input;
  const start = (input.speech?.language ?? 'en-IN') as LanguageProfileKey;
  const gender = genderFromVoice(input.speech?.voice);
  const allowed = Array.from(new Set<LanguageProfileKey>([start, 'en-IN', 'hi-IN', 'hinglish-IN']));
  const outcomes = business.successCriteria
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= 2)
    .slice(0, 12)
    .map((label, index) => ({
      id: `result_${index + 1}`,
      label: label.slice(0, 160),
      type: 'text' as const,
      required: false,
      confirm: false,
    }));
  return AgentSpec.parse({
    spec_version: 2,
    use_case: USE_CASE[business.useCase],
    business_name: business.businessName,
    persona: {
      name: (input.identity.trim() || 'Priya').slice(0, 40),
      gender,
      role: 'a customer care executive',
      personality: '',
    },
    tone: '',
    direction: 'outbound',
    context: business.audience,
    goal: business.objective.slice(0, 600),
    done_when: 'you have what you need, or the caller wants to stop',
    steps: splitSteps(business.instructions),
    facts: business.businessDetails,
    unhappy_paths: { unknown_question: business.handoff.slice(0, 400) },
    guardrails: [],
    greeting: Object.fromEntries(allowed.map((lang) => [lang, defaultGreeting(lang, gender)])),
    outcomes,
    variables: [],
    disclosure: { mode: 'upfront', recording_notice: true },
    languages: { start, allowed },
  });
}
