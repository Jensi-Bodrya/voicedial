export type LanguageKey = 'en-US' | 'en-CA' | 'en-IN' | 'hi-IN' | 'hinglish-IN' | 'gu-IN';
export type OutcomeType = 'enum' | 'boolean' | 'number' | 'text' | 'date';

export type SpecOutcome = {
  id: string;
  label: string;
  type: OutcomeType;
  options?: string[];
  required?: boolean;
  confirm?: boolean;
};

export type SpecVariable = { key: string; label: string; default?: string; required?: boolean };

export type AgentSpec = {
  spec_version: 2;
  use_case: string;
  business_name: string;
  persona: { name: string; gender: 'female' | 'male'; role: string; personality: string };
  tone: string;
  direction: 'outbound' | 'inbound';
  context: string;
  goal: string;
  done_when: string;
  steps: string[];
  facts: string;
  unhappy_paths: {
    busy: string;
    not_interested: string;
    wrong_person: string;
    unknown_question: string;
    custom: string[];
  };
  guardrails: string[];
  greeting: Partial<Record<LanguageKey, string>>;
  outcomes: SpecOutcome[];
  success_rule?: { outcome: string; op: 'equals' | 'not_equals' | 'in' | 'is_set'; value?: unknown };
  variables: SpecVariable[];
  disclosure: { mode: 'on_ask' | 'upfront'; recording_notice: boolean };
  languages: { start: LanguageKey; allowed: LanguageKey[] };
};

export type LintIssue = { level: 'error' | 'warning'; path: string; message: string };

export type SpecTemplate = {
  key: string;
  title: string;
  summary: string;
  factsHint: string;
  spec: AgentSpec;
};

export const LANGUAGE_LABELS: Record<LanguageKey, string> = {
  'en-US': 'English (US)',
  'en-CA': 'English (Canada)',
  'en-IN': 'English (India)',
  'hi-IN': 'Hindi',
  'hinglish-IN': 'Hinglish',
  'gu-IN': 'Gujarati (beta)',
};

export const SYSTEM_VARIABLES = [
  'agent_name',
  'business_name',
  'first_name',
  'greeting_time',
  'current_date',
  'current_weekday',
  'time_of_day',
];

export function snakeKey(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replace(/^(\d)/, 'v_$1')
      .slice(0, 40) || 'value'
  );
}

/** Lines in a textarea become list items; blank lines are dropped. */
export function lines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}
