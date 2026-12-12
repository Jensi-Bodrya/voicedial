/**
 * Lines the controller speaks without the LLM (safety, limits, silence) in every supported
 * language. Hindi and Gujarati words are in native script and English words in Latin, as
 * Bulbul v4 expects. `{f:feminine|masculine}` picks the form for the persona's gender.
 * Native-speaker review is required before changing these.
 */
export type PhraseLanguage = 'en-IN' | 'hi-IN' | 'hinglish-IN' | 'gu-IN';
export type PersonaGender = 'female' | 'male';

export type PhraseKey =
  | 'opt_out'
  | 'wrong_person'
  | 'limit_end'
  | 'chat_end'
  | 'goal_end'
  | 'all_done_end'
  | 'confirm'
  | 'ask_rating'
  | 'ask_boolean'
  | 'ask_text'
  | 'scripted_greeting'
  | 'contact_opening'
  | 'contact_opening_company'
  | 'disclosure_prefix'
  | 'upfront_disclosure'
  | 'recording_notice'
  | 'listening'
  | 'open_fallback'
  | 'say_again'
  | 'silence_nudge'
  | 'silence_end'
  | 'ai_honest'
  | 'goodbye';

type Bank = Record<PhraseKey, string[]>;

const EN: Bank = {
  goodbye: ['Goodbye.'],
  opt_out: [
    'Understood. I will not call you again about this. Thank you, goodbye.',
    "Of course, we won't call you about this again. Sorry for the trouble, goodbye.",
  ],
  wrong_person: [
    'Sorry for the mix-up. I will end this call. Goodbye.',
    'Oh, my apologies for the trouble. Have a good day, goodbye.',
  ],
  limit_end: ['Thank you for your time. I will end the call now. Goodbye.'],
  chat_end: ['Thanks for the chat. I will let you go now. Goodbye.'],
  goal_end: ['Thank you, that is everything I needed. Goodbye.'],
  all_done_end: ['Thank you for your time. Goodbye.'],
  confirm: ['Just to confirm, {label} is {value}. Is that right?', "So that's {value} for {label}, correct?"],
  ask_rating: ['On a scale of one to five, how would you rate {label}?'],
  ask_boolean: ['{label_raw} Please say yes or no.'],
  ask_text: ['Could you tell me {label}?'],
  scripted_greeting: [
    'Hello, this is an AI assistant calling on behalf of {business_name}. This call may be recorded. You can ask me to stop at any time. Do you have a minute for brief feedback?',
  ],
  contact_opening: ['Hi, is this {contact_name}?'],
  contact_opening_company: ['Hi, is this {contact_name} from {contact_company}?'],
  disclosure_prefix: [
    'I am an AI assistant for {business_name}. This call may be recorded. You can ask me to stop at any time.',
  ],
  upfront_disclosure: ["I'm an AI assistant."],
  recording_notice: ['This call may be recorded.'],
  listening: ['I am listening. Tell me more.'],
  open_fallback: ['Hi, I am here to talk with you. What is on your mind?'],
  say_again: ['Sorry, could you say that again?', "Sorry, I didn't catch that. Could you repeat it?"],
  silence_nudge: ['Hello, are you still there?', "Sorry, I can't hear you. Are you there?"],
  silence_end: ["I can't hear you, so I'll let you go for now. Have a good day!"],
  ai_honest: [
    "Yes, I'm {agent_name}, an AI assistant for {business_name}. How can I help?",
    "I am, yes. I'm an AI assistant for {business_name}. So, where were we?",
  ],
};

const HI: Bank = {
  goodbye: ['नमस्ते।'],
  opt_out: [
    'ठीक है, इस बारे में अब आपको call नहीं आएगा। धन्यवाद, नमस्ते।',
    'जी, {f:समझ गई|समझ गया}। हम आपको इस बारे में दोबारा call नहीं करेंगे। नमस्ते।',
  ],
  wrong_person: ['माफ़ कीजिए, शायद गलत number लग गया। आपका दिन शुभ हो, नमस्ते।'],
  limit_end: ['आपके समय के लिए धन्यवाद। अब मैं call {f:रखती|रखता} हूँ, नमस्ते।'],
  chat_end: ['आपसे बात करके अच्छा लगा। अब मैं call {f:रखती|रखता} हूँ, नमस्ते।'],
  goal_end: ['बहुत धन्यवाद, मुझे जो जानना था वो मिल गया। नमस्ते।'],
  all_done_end: ['आपके समय के लिए धन्यवाद। नमस्ते।'],
  confirm: ['एक बार confirm कर लूँ, {label} {value} है, सही है?', 'तो {label} {value} है, ठीक?'],
  ask_rating: ['1 से 5 के scale पर, आप {label} को कितने number देंगे?'],
  ask_boolean: ['{label_raw} कृपया हाँ या ना में बताइए।'],
  ask_text: ['क्या आप मुझे {label} बता सकते हैं?'],
  scripted_greeting: [
    'नमस्ते, मैं {business_name} की ओर से AI assistant बोल {f:रही|रहा} हूँ। यह call record हो सकती है, और आप कभी भी रोकने के लिए कह सकते हैं। क्या आपके पास छोटे से feedback के लिए एक minute है?',
  ],
  contact_opening: ['नमस्ते, क्या मेरी बात {contact_name} जी से हो रही है?'],
  contact_opening_company: ['नमस्ते, क्या मेरी बात {contact_company} से {contact_name} जी से हो रही है?'],
  disclosure_prefix: [
    'मैं {business_name} {f:की|का} AI assistant हूँ। यह call record हो सकती है, आप कभी भी रोकने के लिए कह सकते हैं।',
  ],
  upfront_disclosure: ['मैं एक AI assistant हूँ।'],
  recording_notice: ['यह call record हो सकती है।'],
  listening: ['जी, मैं सुन {f:रही|रहा} हूँ, बताइए।'],
  open_fallback: ['नमस्ते, बताइए, मैं आपकी क्या मदद कर {f:सकती|सकता} हूँ?'],
  say_again: ['माफ़ कीजिए, क्या आप एक बार फिर से बोल सकते हैं?', 'सॉरी, ठीक से सुनाई नहीं दिया। फिर से बताएँगे?'],
  silence_nudge: ['हैलो, क्या आप मुझे सुन पा रहे हैं?', 'हैलो? आप line पर हैं?'],
  silence_end: ['लगता है आवाज़ नहीं आ रही। अभी मैं call {f:रखती|रखता} हूँ, धन्यवाद।'],
  ai_honest: [
    'जी हाँ, मैं {agent_name} हूँ, {business_name} {f:की|का} AI assistant। बताइए, मैं आपकी कैसे मदद करूँ?',
    'जी, मैं एक AI assistant हूँ। तो, हम कहाँ थे?',
  ],
};

const HINGLISH: Bank = {
  goodbye: ['Bye!'],
  opt_out: [
    'ठीक है, इस बारे में आपको दोबारा call नहीं आएगा। Thank you, bye!',
    'जी, {f:समझ गई|समझ गया}। हम आपको इस बारे में फिर से call नहीं करेंगे। Bye!',
  ],
  wrong_person: ['Sorry, लगता है गलत number लग गया। Have a good day!'],
  limit_end: ['आपके time के लिए thank you। अब मैं call {f:रखती|रखता} हूँ, bye!'],
  chat_end: ['आपसे बात करके अच्छा लगा। अब मैं call {f:रखती|रखता} हूँ, bye!'],
  goal_end: ['Thank you, मुझे जो चाहिए था वो मिल गया। Bye!'],
  all_done_end: ['आपके time के लिए thank you। Bye!'],
  confirm: ['Just confirm कर लूँ, {label} {value} है, right?', 'तो {label} {value} है, correct?'],
  ask_rating: ['1 से 5 के scale पर, {label} को आप कितना rate करेंगे?'],
  ask_boolean: ['{label_raw} Please हाँ या ना में बताइए।'],
  ask_text: ['क्या आप {label} बता सकते हैं?'],
  scripted_greeting: [
    'Hello, मैं {business_name} की तरफ़ से AI assistant बोल {f:रही|रहा} हूँ। यह call record हो सकती है, आप कभी भी stop बोल सकते हैं। क्या आपके पास quick feedback के लिए एक minute है?',
  ],
  contact_opening: ['Hello, क्या मेरी बात {contact_name} जी से हो रही है?'],
  contact_opening_company: ['Hello, क्या मेरी बात {contact_company} से {contact_name} जी से हो रही है?'],
  disclosure_prefix: [
    'मैं {business_name} {f:की|का} AI assistant हूँ। यह call record हो सकती है, आप कभी भी stop बोल सकते हैं।',
  ],
  upfront_disclosure: ['मैं एक AI assistant हूँ।'],
  recording_notice: ['यह call record हो सकती है।'],
  listening: ['जी, मैं सुन {f:रही|रहा} हूँ, बताइए।'],
  open_fallback: ['Hello, बताइए, मैं आपकी कैसे help कर {f:सकती|सकता} हूँ?'],
  say_again: ['Sorry, एक बार फिर से बोलेंगे?', 'Sorry, ठीक से सुनाई नहीं दिया। Please repeat करेंगे?'],
  silence_nudge: ['Hello, आप मुझे सुन पा रहे हैं?', 'Hello? आप line पर हैं?'],
  silence_end: ['लगता है आवाज़ नहीं आ रही। अभी मैं call {f:रखती|रखता} हूँ, thank you!'],
  ai_honest: [
    'जी हाँ, मैं {agent_name} हूँ, {business_name} {f:की|का} AI assistant। बताइए, कैसे help करूँ?',
    'हाँ जी, मैं AI assistant हूँ। तो, हम कहाँ थे?',
  ],
};

const GU: Bank = {
  goodbye: ['આવજો.'],
  opt_out: ['ઠીક છે, આ વિશે તમને ફરી call નહીં આવે. આભાર, આવજો.'],
  wrong_person: ['માફ કરશો, લાગે છે ખોટો number લાગી ગયો. આવજો.'],
  limit_end: ['તમારા સમય માટે આભાર. હવે હું call મૂકું છું, આવજો.'],
  chat_end: ['તમારી સાથે વાત કરીને આનંદ થયો. હવે હું call મૂકું છું, આવજો.'],
  goal_end: ['આભાર, મારે જે જાણવું હતું તે મળી ગયું. આવજો.'],
  all_done_end: ['તમારા સમય માટે આભાર. આવજો.'],
  confirm: ['એક વાર confirm કરી લઉં, {label} {value} છે, બરાબર?'],
  ask_rating: ['1 થી 5 ના scale પર, તમે {label} ને કેટલા ગુણ આપશો?'],
  ask_boolean: ['{label_raw} કૃપા કરીને હા કે ના માં જણાવો.'],
  ask_text: ['શું તમે મને {label} જણાવી શકો?'],
  scripted_greeting: [
    'નમસ્તે, હું {business_name} તરફથી AI assistant બોલું છું. આ call record થઈ શકે છે, અને તમે ગમે ત્યારે રોકવાનું કહી શકો છો. શું તમારી પાસે નાના feedback માટે એક મિનિટ છે?',
  ],
  contact_opening: ['નમસ્તે, શું હું {contact_name} સાથે વાત કરું છું?'],
  contact_opening_company: ['નમસ્તે, શું હું {contact_company} થી {contact_name} સાથે વાત કરું છું?'],
  disclosure_prefix: [
    'હું {business_name} {f:ની|નો} AI assistant છું. આ call record થઈ શકે છે, તમે ગમે ત્યારે રોકવાનું કહી શકો છો.',
  ],
  upfront_disclosure: ['હું એક AI assistant છું.'],
  recording_notice: ['આ call record થઈ શકે છે.'],
  listening: ['હા, હું સાંભળું છું, કહો.'],
  open_fallback: ['નમસ્તે, કહો, હું તમારી શું મદદ કરી શકું?'],
  say_again: ['માફ કરશો, તમે ફરી એક વાર કહી શકશો?'],
  silence_nudge: ['હેલો, તમે મને સાંભળી શકો છો?', 'હેલો? તમે line પર છો?'],
  silence_end: ['લાગે છે અવાજ નથી આવતો. હમણાં હું call મૂકું છું, આભાર.'],
  ai_honest: ['હા, હું {agent_name} છું, {business_name} {f:ની|નો} AI assistant. કહો, હું કેવી રીતે મદદ કરું?'],
};

const BANKS: Record<PhraseLanguage, Bank> = {
  'en-IN': EN,
  'hi-IN': HI,
  'hinglish-IN': HINGLISH,
  'gu-IN': GU,
};

const MALE_VOICES = /\b(shubh|bhavik|rehan|madhur|prabhat|niranjan|arjun|rahul|aditya|amit|karun|hitesh|abhilash|anand|manan|sumit|ratan|vijay)/i;

/** Persona gender for agents without a spec, inferred from the configured voice. */
export function genderFromVoice(voice: string | undefined): PersonaGender {
  return voice && MALE_VOICES.test(voice.replace(/^[a-z]{2}-IN-/i, '')) ? 'male' : 'female';
}

export function phraseLanguage(profile: string | undefined): PhraseLanguage {
  const key = (profile ?? '').toLowerCase();
  if (key.startsWith('hinglish')) return 'hinglish-IN';
  if (key.startsWith('hi')) return 'hi-IN';
  if (key.startsWith('gu')) return 'gu-IN';
  return 'en-IN';
}

export function phrase(
  profile: string | undefined,
  key: PhraseKey,
  ctx: Record<string, string> = {},
  seed = 0,
  gender: PersonaGender = 'female',
): string {
  const variants = BANKS[phraseLanguage(profile)][key];
  const template = variants[Math.abs(seed) % variants.length]!;
  return template
    .replace(/\{f:([^|}]*)\|([^}]*)\}/g, (_, feminine: string, masculine: string) =>
      gender === 'female' ? feminine : masculine,
    )
    .replace(/\{([a-z_]+)\}/g, (_, name: string) => ctx[name] ?? '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const AI_QUESTION_PATTERNS = [
  /\b(are you|is this|am i (talking|speaking) (to|with))\b[^?.!]{0,30}\b(bot|robot|a\.?i\.?|machine|computer|recording|real person|human|automated)\b/i,
  /\bare you (real|human|a person)\b/i,
  /\b(bot|robot|machine|computer|a\.?i\.?|recording|recorded)\s+(ho|hai|hain|hoon|bol rahe|bol rahi)\b/i,
  /\b(insaan|insan|asli|real)\s+(ho|hai|hain|insaan)\b/i,
  /(रोबोट|बॉट|मशीन|कंप्यूटर|एआई|AI|रिकॉर्डिंग)\s*(हो|है|हैं|बोल)/u,
  /(इंसान|असली)\s*(हो|हैं|है|इंसान|आदमी)/u,
  /(રોબોટ|મશીન|AI|રેકોર્ડિંગ)\s*(છો|છે)/u,
];

/** True when the caller is asking whether they're speaking to an AI, bot or recording. */
export function detectAiQuestion(text: string): boolean {
  return AI_QUESTION_PATTERNS.some((pattern) => pattern.test(text));
}

/** True when a draft reply claims the agent is a human; the controller replaces such replies. */
export function claimsToBeHuman(text: string): boolean {
  if (/\b(i am|i'm)\s+(not\s+(a|an)\s+(ai|bot|robot|machine))\b/i.test(text)) return true;
  const english = /\b(i am|i'm)\s+(a\s+)?(real\s+)?(human|person|real person|not a bot)\b/i.test(text);
  if (english && !/\b(not|n't)\s+(a\s+)?(real\s+)?(human|person)\b/i.test(text)) return true;
  // Only a negation right after the claim ("मैं इंसान नहीं हूँ") cancels it; "नहीं जी, मैं इंसान हूँ" still claims.
  return /(मैं|main)\s+(एक\s+|ek\s+)?(इंसान|insaan|असली|asli)(?!\s*(\S+\s+)?(नहीं|nahi|nahin))/iu.test(text);
}
