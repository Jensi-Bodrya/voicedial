export type ConfirmationIntent = 'yes' | 'no' | 'unclear';

/** Lowercase, drop punctuation, collapse whitespace. Keeps Devanagari and other scripts intact. */
export function normalizeSpokenText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Agreement phrases that contain a negation word; checked before negation.
const AGREEMENT_IDIOMS = [
  'no problem',
  'koi baat nahi',
  'koi baat nahin',
  'koi dikkat nahi',
  'koi dikkat nahin',
  'koi problem nahi',
  'bilkul',
  'sahi hai',
];

const NEGATION_WORDS = new Set(['no', 'nope', 'nah', 'not', 'wrong', 'galat', 'nahi', 'nahin', 'nai', 'mat', 'नहीं', 'गलत']);
const AFFIRMATION_WORDS = new Set([
  'yes', 'yeah', 'yep', 'yup', 'correct', 'right', 'haan', 'han', 'ha', 'ji', 'theek', 'thik', 'sahi', 'ok', 'okay',
  'हाँ', 'हां', 'जी', 'ठीक', 'सही',
]);

/**
 * Classify a caller's reply to "Just to confirm, X is Y. Is that right?".
 * Negation wins over agreement words so Hinglish like "theek nahi hai" or
 * "correct nahi hai" is never read as a confirmation.
 */
export function classifyConfirmation(text: string): ConfirmationIntent {
  const normalized = normalizeSpokenText(text);
  if (!normalized) return 'unclear';
  const padded = ` ${normalized} `;
  if (AGREEMENT_IDIOMS.some((idiom) => padded.includes(` ${idiom} `))) return 'yes';
  const words = normalized.split(' ');
  // "na" is usually a tag particle ("haan na", "theek hai na"); only a leading "na" is a refusal.
  if (words[0] === 'na' || words.some((w) => NEGATION_WORDS.has(w))) return 'no';
  if (words.some((w) => AFFIRMATION_WORDS.has(w))) return 'yes';
  return 'unclear';
}
