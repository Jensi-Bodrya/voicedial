const OPT_OUT_PATTERNS = [
  // "Stop" on its own, or about the calls. Not "the bus stop" or "stop, let me get a pen".
  /^\W*(please\s+)?stop(\s+(it|this|now|please))*\W*$/i,
  /\bstop (calling|phoning|ringing|contacting|(these|the|your|all) calls)\b/i,
  /\bunsubscribe\b/i,
  /\bdo not (call|phone|ring|contact|disturb)\b/i,
  // Speech recognition writes this as don't, don’t or dont.
  /\bdon['’]?t (call|phone|ring|contact)\b/i,
  /\bnever (call|phone|ring|contact) (me|us|this number|again)\b/i,
  /\bno more calls\b/i,
  /\bopt out\b/i,
  /\bopt-out\b/i,
  /\bremove (me|my number)\b/i,
  /\btake (me|my number) off\b/i,
  /\bnahi call karna\b/i,
  /\bmat phone karo\b/i,
  // "Band karo" on its own, or about the calls. Not "TV band karo".
  /^\W*(please\s+)?band karo(\s+(please|yaar|ji))?\W*$/i,
  /\b(calls?|calling|phone)\s+(karna\s+)?band (karo|kar do|kijiye|karein|karen)\b/i,
  /\bdnc\b/i,
  /\b(call|phone)\s*(mat|na)\s*(karo|karna|kijiye|karein|karen)\b/i,
  /\b(dobara|dubara|phir se)\s*(call|phone)\s*(mat|nahi|nahin|na)\b/i,
  // Devanagari and Gujarati: \b only matches around ASCII letters, so these use plain sequences.
  /(कॉल|काल|फ़ोन|फोन|call|phone)\s*(मत|ना)\s*(करो|करना|कीजिए|करें|करिए)/iu,
  /(दोबारा|दुबारा|फिर से)\s*(कॉल|काल|फ़ोन|फोन|call|phone)\s*(मत|नहीं|ना)/iu,
  /(ફોન|કોલ|call|phone)\s*(ના|નહીં|મત)\s*(કરો|કરશો|કરતા)/iu,
];

export function detectOptOut(text: string): boolean {
  return OPT_OUT_PATTERNS.some((re) => re.test(text));
}

const WRONG_PERSON_PATTERNS = [
  /\bwrong (person|number)\b/i,
  /\bnot (the )?(right )?person\b/i,
  /\byou have the wrong\b/i,
  /\bgalat (number|insaan)\b/i,
  // "Main Rahul nahi hoon", but not "main interested nahi hoon" or "main free nahi hoon".
  /\bmain (?!(?:interested|intrested|busy|free|available|ready|sure|comfortable|satisfied|happy|khush|theek|thik|abhi|ghar|yahan|wahan|office|bahar|customer|user|member|woh|wo|aisa|waisa|pagal|bacha|baccha)\b)[a-z]+ nahi hoon\b/i,
  /(गलत|ग़लत|रॉन्ग)\s*(नंबर|नम्बर|number)/iu,
  /(ખોટો|રોંગ)\s*(નંબર|number)/iu,
];

export function detectWrongPerson(text: string): boolean {
  return WRONG_PERSON_PATTERNS.some((re) => re.test(text));
}

// Only the set phrasings of recordings and carrier announcements: a relative saying
// "woh abhi available nahi hain" is a person, and the call did reach someone.
const VOICEMAIL_PATTERNS = [
  /\b(leave|record) your (voice )?message\b/i,
  /\b(after|at) the (tone|beep)\b/i,
  /\bvoice ?mail(box)? (of|for)\b|\bmailbox (of|for|is full)\b|\bforwarded to (an? )?(automated )?voice ?mail\b/i,
  /\bthe (person|subscriber|customer|number) you (are|have) (calling|called|dialled|dialed|trying to (reach|call))\b/i,
  /\b(is|are) (currently )?(switched off|not reachable|out of (network )?coverage( area)?)\b/i,
  /\bpress (one|1|two|2|three|3|nine|9|zero|0|star|hash) (for|to)\b/i,
  // Menus that put the option first: "for shipping, please press 2", "dial your party's extension".
  /\bplease press (one|two|three|four|five|six|seven|eight|nine|zero|star|hash|pound|the (number|pound|hash) (sign|key)|\d)\b/i,
  /\b(press|dial) (the )?(number sign|pound( key| sign)?|hash( key)?) (for|to)\b/i,
  /\bdial (your|the) (party'?s )?extension\b/i,
  /\blisten carefully (to|as) (the following|our) (options|menu)\b/i,
  /\b(our )?menu options have (recently )?changed\b/i,
  /\bjis (number|vyakti|vyakt[iy]) (ko|se) aap\b/i,
  /आप\s*(ने\s*)?जिस\s*(नंबर|नम्बर|व्यक्ति)/u,
  /આપ\s*જે\s*(નંબર|વ્યક્તિ)/u,
];

/** A recorded greeting, voicemail, carrier announcement or phone menu, not a person. */
export function detectVoicemail(text: string): boolean {
  return VOICEMAIL_PATTERNS.some((re) => re.test(text));
}

// Being put on hold or through: a person is on the way, so the agent says nothing yet.
// A receptionist's "please hold" or "let me transfer you" means the same as the recording.
// Not "thanks for calling", which is also how a person answers the phone.
const HOLD_PATTERNS = [
  /\byour call is (very )?important to us\b/gi,
  /\bwe value your (call|business|patience)\b/gi,
  /\b(someone|somebody|an? (agent|representative|operator|associate)|the next available \w+) (will|should) be with you (shortly|soon|in a (moment|minute|few minutes))\b/gi,
  /\b(please )?(stay|remain) on the line\b/gi,
  /\b(please )?continue to hold\b/gi,
  /\bplease hold( the line| on| for a (moment|minute|second))?\b/gi,
  /\b(thank you|thanks) for (holding|waiting|your patience)\b/gi,
  /\b(all )?(of )?our (agents|representatives|operators|lines|associates) are (currently )?(busy|assisting other)\b/gi,
  /\b(let me|i will|i'll|i am going to|i'm going to|we will|we'll) (transfer|connect|put) you (through|to|over)\b/gi,
  /\b(this|your|all|these) calls? (may|might|will|can|could) be (monitored|recorded)(( and| or) (monitored|recorded))?( for [a-z ,]{0,60}(purposes|reasons|assurance|training))?/gi,
  /\b(one|just a) (moment|second|sec|minute),? please\b/gi,
];

/**
 * The caller's words end on a hold message, a recording notice or being put through.
 * Only the end counts: a hold message running straight into "John speaking, how can I
 * help you" is a person who has picked up.
 */
export function detectHoldMessage(text: string): boolean {
  let lastEnd = -1;
  for (const re of HOLD_PATTERNS) {
    for (const match of text.matchAll(re)) lastEnd = Math.max(lastEnd, match.index + match[0].length);
  }
  if (lastEnd < 0) return false;
  const after = text.slice(lastEnd).match(/[\p{L}\p{N}']+/gu) ?? [];
  return after.length <= 3;
}
