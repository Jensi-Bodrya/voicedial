/**
 * Ready answers for the questions people ask most, so the in-app assistant can reply instantly
 * without spending model tokens. The web app checks these first; the API checks them again before
 * calling the model. Keep every answer true to the product.
 */
export type AssistantLink = { label: string; href: string };
export type AssistantFaq = {
  id: string;
  question: string;
  answer: string;
  links: AssistantLink[];
  /** Matches when every pattern in any one group matches. */
  match: RegExp[][];
};

const FAQ_ENTRIES: AssistantFaq[] = [
  {
    id: 'first-campaign',
    question: 'How do I create my first campaign?',
    answer:
      'You need four things first: an agent, a contact list, a calling number and some credits. Then:\n1. Open Campaigns and press "New campaign".\n2. Choose the contact list and the agent.\n3. Check the calling hours and timezone.\n4. Press "Start calling", or "Save for later".\nThe setup guide ticks off each step as you finish it.',
    links: [{ label: 'New campaign', href: '/app/campaigns' }],
    match: [
      [/\b(create|start|launch|run|set ?up|make|new)\b/, /\bcampaigns?\b/],
    ],
  },
  {
    id: 'credits',
    question: 'How do credits work?',
    answer:
      'Credits pay for everything. One credit is ₹1 in India or $0.01 in the US and Canada.\n• A minute of calling uses 5 credits.\n• A calling number uses 300 credits once.\n• Unanswered calls use nothing.\nBefore each call we hold enough for the longest call and return what it did not use. Credits never expire. Buy packs from 300 credits in Numbers & credits.',
    links: [{ label: 'Add credits', href: '/app/plan' }],
    match: [
      [/\bcredits?\b/],
      [/\b(price|pricing|cost|costs|charge|charges|billing|top ?up|recharge)\b/],
    ],
  },
  {
    id: 'india-number',
    question: 'How do I get an India number?',
    answer:
      'Open Numbers & credits, choose India and press "Request a number". Indian numbers need business verification, so our team sets yours up within 24 hours. It uses 300 credits, and the setup guide ticks it off when it is ready.',
    links: [{ label: 'Request a number', href: '/app/plan' }],
    match: [[/\b(india|indian|\+91)\b/, /\b(number|numbers|caller id|did)\b/]],
  },
  {
    id: 'us-number',
    question: 'How do I get a US or Canada number?',
    answer:
      'Open Numbers & credits, choose US / Canada and pick a number from the list (you can search by area code). It uses 300 credits and is usually ready in a moment. New campaigns use it automatically.',
    links: [{ label: 'Get a number', href: '/app/plan' }],
    match: [
      [/\b(us|usa|america|american|canada|canadian|\+1)\b/, /\b(number|numbers|caller id)\b/],
      [/\b(get|buy|need|purchase)\b.*\b(phone |calling )?number\b/],
    ],
  },
  {
    id: 'contact-sheet',
    question: 'What should my contact sheet look like?',
    answer:
      'Upload an Excel (.xlsx or .xls), CSV or OpenDocument (.ods) sheet in Contacts. It needs a column of phone numbers; numbers without a country code are read as the country you choose, and a title or summary rows above the column names are fine. A name column is optional. Any other columns (order id, city…) become details your agent can use in the call. Before importing you see which rows will be skipped and why. Opted-out and do-not-call numbers are never called.',
    links: [{ label: 'Upload contacts', href: '/app/contacts' }],
    match: [
      [/\b(contact|contacts)\b.*\b(sheet|file|csv|excel|xlsx|upload|import|format|list)\b/],
      [/\b(csv|xlsx?|ods|excel|spreadsheet)\b/],
      [/\b(upload|import)\b.*\b(contacts?|leads?|numbers)\b/],
    ],
  },
  {
    id: 'create-agent',
    question: 'How do I create an agent?',
    answer:
      'Open Agents and press "New agent". Describe in a sentence or two what the agent should do and for which business, then press "Create agent". The AI drafts the greeting, questions, facts, languages and voice. Review it, try "Run rehearsal", then publish it.',
    links: [{ label: 'Create agent', href: '/app/agents' }],
    match: [[/\b(create|make|build|set ?up|new|first)\b/, /\b(agent|bot|script)\b/]],
  },
  {
    id: 'test-agent',
    question: 'How do I test my agent?',
    answer:
      'Open your agent. "Run rehearsal" is a typed practice conversation, "Run simulated calls" tries it against sample callers, and you can place a live test call to your own phone. Edit the setup and test again until it sounds right.',
    links: [{ label: 'Open agents', href: '/app/agents' }],
    match: [[/\b(test|try|rehears\w*|simulat\w*|practice|preview)\b/, /\b(agent|bot|call|script)\b/]],
  },
  {
    id: 'calling-hours',
    question: 'When will my contacts be called?',
    answer:
      'By default between 10:00 and 18:00, Monday to Saturday, in each contact’s own local time (worked out from their phone number). You can change the hours or pick one timezone for everyone in the campaign form. Legal limits always apply: 08:00–21:00 in the US and Canada, 09:00–21:00 in India.',
    links: [{ label: 'Open campaigns', href: '/app/campaigns' }],
    match: [[/\b(hours?|time ?zones?|schedule|when)\b/, /\b(call|calls|calling|called|campaign)\b/]],
  },
  {
    id: 'paused',
    question: 'Why did my campaign pause?',
    answer:
      'A campaign pauses when credits run out, when you pause it, or when nobody can be called right now because of calling hours. If credits ran out, add more and press Resume on the campaign; it carries on where it stopped.',
    links: [
      { label: 'Add credits', href: '/app/plan' },
      { label: 'Open campaigns', href: '/app/campaigns' },
    ],
    match: [[/\b(paused?|stopped|stuck|not calling|isn.?t calling)\b/]],
  },
  {
    id: 'results',
    question: 'Where do I see call results?',
    answer:
      'Open the campaign to see each contact’s outcome and the answers collected, and export them as a spreadsheet. Calls lists every call with its transcript and recording. Answers the AI was unsure about wait in the Review queue.',
    links: [
      { label: 'Open calls', href: '/app/calls' },
      { label: 'Review queue', href: '/app/review' },
    ],
    match: [
      [/\b(results?|transcripts?|recordings?|outcomes?|answers)\b/],
      [/\bexport\b/],
    ],
  },
];

// Checked in this order, most specific first, so "when will my campaign start" is about hours.
const MATCH_ORDER = [
  'paused',
  'calling-hours',
  'india-number',
  'us-number',
  'first-campaign',
  'credits',
  'contact-sheet',
  'create-agent',
  'test-agent',
  'results',
];
export const ASSISTANT_FAQ: AssistantFaq[] = MATCH_ORDER.map((id) => FAQ_ENTRIES.find((faq) => faq.id === id)!);

function normalise(text: string) {
  return text.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();
}

/**
 * The ready answer for a short, common question, or null when the question needs the model.
 * Long or multi-part questions go to the model even if they mention a common topic.
 */
export function matchAssistantFaq(question: string): AssistantFaq | null {
  const text = normalise(question);
  if (!text) return null;
  const exact = ASSISTANT_FAQ.find((faq) => normalise(faq.question) === text);
  if (exact) return exact;
  if (text.length > 90 || (text.match(/\?/g)?.length ?? 0) > 1 || /\b(and also|also|but)\b/.test(text)) return null;
  return ASSISTANT_FAQ.find((faq) => faq.match.some((group) => group.every((pattern) => pattern.test(text)))) ?? null;
}
