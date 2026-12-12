import type { AgentSpec } from '@voice/contracts';

const TIME_ZONE = 'Asia/Kolkata';
const MAX_VALUE_CHARS = 200;

function validTimeZone(zone: unknown): string {
  if (typeof zone !== 'string' || !zone) return TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-IN', { timeZone: zone });
    return zone;
  } catch {
    return TIME_ZONE;
  }
}

/** Date and time values for the call, computed once at call start in the person's time zone (IST if unknown). */
export function systemVariables(now: Date = new Date(), timeZone?: string): Record<string, string> {
  const zone = validTimeZone(timeZone);
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-IN', { timeZone: zone, ...options }).format(now);
  const hour = Number(part({ hour: 'numeric', hourCycle: 'h23' }));
  const timeOfDay = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : hour < 21 ? 'evening' : 'night';
  return {
    current_date: part({ day: 'numeric', month: 'long', year: 'numeric' }),
    current_weekday: part({ weekday: 'long' }),
    current_time: part({ hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase(),
    time_of_day: timeOfDay,
    // Nobody says "good night" on picking up the phone.
    greeting_time: `good ${timeOfDay === 'night' ? 'evening' : timeOfDay}`,
  };
}

const TITLE = /^(mr|mrs|ms|miss|dr|prof|shri|smt)\.?$/i;

/** How to address someone: their first name, keeping a title ("Dr. Rao") when the sheet has one. */
export function firstName(fullName: unknown): string {
  const words = sanitizeVariableValue(fullName).split(' ').filter(Boolean);
  if (!words.length) return '';
  return TITLE.test(words[0]!) && words[1] ? `${words[0]} ${words[1]}` : words[0]!;
}

/** Caller-supplied values are data: one line, capped, with no template or markdown syntax left in. */
export function sanitizeVariableValue(value: unknown): string {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[{}<>#*`]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, MAX_VALUE_CHARS);
}

/**
 * Resolve the values a call runs with: declared spec variables (supplied value, else default),
 * persona and business names, and the IST clock. Undeclared supplied keys are dropped so contact
 * data the business didn't opt in never reaches the LLM.
 */
export function resolveCallVariables(
  spec: AgentSpec,
  supplied: Record<string, unknown> = {},
  now: Date = new Date(),
): Record<string, string> {
  const values: Record<string, string> = {
    ...systemVariables(now, typeof supplied.time_zone === 'string' ? supplied.time_zone : undefined),
    agent_name: spec.persona.name,
    business_name: spec.business_name,
  };
  const first = firstName(supplied.first_name) || firstName(contactAddress(supplied).name);
  if (first) values.first_name = first;
  for (const variable of spec.variables) {
    const raw = supplied[variable.key];
    const value = sanitizeVariableValue(raw);
    if (value) values[variable.key] = value;
    else if (variable.default) values[variable.key] = sanitizeVariableValue(variable.default);
  }
  return values;
}

const MAX_CONTACT_FACTS = 30;
// Contact details are for the conversation. Compliance bookkeeping and secrets never reach the model.
const NOT_CONTACT_FACTS =
  /(phone|mobile|msisdn|e164|whatsapp|contact_number|consent|opt_?in|^time_zone$|^purpose$|aadhaar|aadhar|^pan$|pan_(no|number|card)|ssn|password|passcode|otp|cvv|card_?(no|number)|account_?(no|number)|ifsc)/;

/**
 * Everything on file about the person being called, so the agent can use it instead of asking.
 * Declared variables are already in `values`; this adds the rest of their sheet row.
 */
export function contactFacts(
  supplied: Record<string, unknown>,
  values: Record<string, string> = {},
): Record<string, string> {
  const facts: Record<string, string> = {};
  for (const [key, raw] of Object.entries(supplied)) {
    if (Object.keys(facts).length >= MAX_CONTACT_FACTS) break;
    if (key in values || NOT_CONTACT_FACTS.test(key)) continue;
    if (key === 'name' && (values.customer_name || supplied.customer_name)) continue;
    const value = sanitizeVariableValue(raw);
    if (value) facts[key] = value;
  }
  return facts;
}

const NAME_KEYS = ['customer_name', 'name', 'full_name', 'contact_name'];
const COMPANY_KEY = /^(company|organi[sz]ation|employer|firm|business|brand)(_name)?$/;

/** Who a call is for, read from their contact details: their name and the company they are at. */
export function contactAddress(supplied: Record<string, unknown> = {}): { name?: string; company?: string } {
  const name = NAME_KEYS.map((key) => sanitizeVariableValue(supplied[key])).find(Boolean);
  const companyKey = Object.keys(supplied).find((key) => COMPANY_KEY.test(key) && sanitizeVariableValue(supplied[key]));
  return { name, company: companyKey ? sanitizeVariableValue(supplied[companyKey]) : undefined };
}

export const SYSTEM_VARIABLE_KEYS = [
  'agent_name',
  'business_name',
  'current_date',
  'current_weekday',
  'current_time',
  'time_of_day',
  'greeting_time',
  'first_name',
] as const;

const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g;

export function templateVariables(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((match) => match[1]!);
}

/** Fill {{placeholders}}; a missing value is dropped and the surrounding spacing tidied. */
export function renderTemplate(text: string, values: Record<string, string>): string {
  return text
    .replace(PLACEHOLDER, (_, key: string) => values[key] ?? '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([,.!?।])/g, '$1')
    .trim();
}
