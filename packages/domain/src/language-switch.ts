export interface SessionLanguageState {
  contactHint?: string;
  activeProfile: string;
  callerPreference?: string;
  detected: Array<{ code: string; confidence: number; windowMs: number }>;
  switchCandidate?: { profile: string; confidence: number; consecutiveTurns: number };
  lastSwitchTurn?: number;
}

const PROFILE_FOR: Record<string, string> = {
  en: 'en-IN',
  'en-IN': 'en-IN',
  hi: 'hi-IN',
  'hi-IN': 'hi-IN',
  hinglish: 'hinglish-IN',
  'hinglish-IN': 'hinglish-IN',
  gu: 'gu-IN',
  'gu-IN': 'gu-IN',
};

const LANGUAGE_WORDS: Array<[RegExp, string]> = [
  [/(english|angrezi|angreji|अंग्रेज़ी|अंग्रेजी|इंग्लिश|અંગ્રેજી)/iu, 'en-IN'],
  [/(hindi|हिंदी|हिन्दी|હિન્દી)/iu, 'hi-IN'],
  [/(gujarati|गुजराती|ગુજરાતી)/iu, 'gu-IN'],
];
const LANGUAGE = '(english|angrezi|angreji|hindi|gujarati|अंग्रेज़ी|अंग्रेजी|इंग्लिश|हिंदी|हिन्दी|गुजराती|અંગ્રેજી|હિન્દી|ગુજરાતી)';
// "I don't understand Hindi" / "mujhe hindi nahi aati": the caller wants the other language.
const NOT_UNDERSTOOD = new RegExp(
  `(don'?t|do not|can'?t|cannot)\\s+(understand|speak|know)\\s+${LANGUAGE}|${LANGUAGE}\\s+(nahi|nahin|नहीं|નથી)\\s*(aati|aata|आती|आता|samajh|समझ|આવડતું)`,
  'iu',
);
const REQUESTED = [
  new RegExp(`\\b(speak|talk|say|reply|continue|answer)\\b[^.?!]{0,20}?\\b(in\\s+)?${LANGUAGE}`, 'iu'),
  new RegExp(`\\bin\\s+${LANGUAGE}\\b`, 'iu'),
  new RegExp(`${LANGUAGE}\\s*(mein|me|main|mai|में|मे|માં)`, 'iu'),
];

function languageNamed(text: string): string | undefined {
  return LANGUAGE_WORDS.find(([pattern]) => pattern.test(text))?.[1];
}

/** A caller asking for a language ("hindi mein baat karo", "speak in English"), never just naming one. */
export function explicitLanguageRequest(text: string): string | undefined {
  const notUnderstood = NOT_UNDERSTOOD.exec(text);
  if (notUnderstood) {
    const named = languageNamed(notUnderstood[0]);
    if (named === 'en-IN') return 'hi-IN';
    if (named === 'hi-IN') return 'en-IN';
    return undefined;
  }
  for (const pattern of REQUESTED) {
    const match = pattern.exec(text);
    if (match) return languageNamed(match[0]);
  }
  return undefined;
}

export function updateLanguageState(
  state: SessionLanguageState,
  detected: { code: string; confidence: number },
  callerText: string,
  turn: number,
  threshold = 0.8,
): SessionLanguageState {
  const explicit = explicitLanguageRequest(callerText);
  if (explicit && explicit !== state.activeProfile) {
    return { ...state, activeProfile: explicit, callerPreference: explicit, lastSwitchTurn: turn, switchCandidate: undefined };
  }

  const profile = PROFILE_FOR[detected.code] ?? state.activeProfile;
  if (profile === state.activeProfile || detected.confidence < threshold) {
    return {
      ...state,
      detected: [...state.detected, { ...detected, windowMs: 0 }].slice(-6),
      switchCandidate: undefined,
    };
  }

  const prev = state.switchCandidate?.profile === profile ? state.switchCandidate.consecutiveTurns : 0;
  const consecutive = prev + 1;
  if (consecutive >= 2) {
    return {
      ...state,
      activeProfile: profile,
      lastSwitchTurn: turn,
      switchCandidate: undefined,
      detected: [...state.detected, { ...detected, windowMs: 0 }].slice(-6),
    };
  }
  return {
    ...state,
    switchCandidate: { profile, confidence: detected.confidence, consecutiveTurns: consecutive },
    detected: [...state.detected, { ...detected, windowMs: 0 }].slice(-6),
  };
}
