import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { AgentBusiness, matchAssistantFaq } from '@voice/contracts';
import {
  agent,
  agentVersion,
  campaign,
  contactList,
  creditAccount,
  numberPurchase,
  numberRequest,
  onboardingState,
  phoneNumber,
  type createDb,
} from '@voice/database';
import type { Config } from './config.js';
import { CALL_CREDITS_PER_MINUTE, CREDIT_UNITS } from './call-credits.js';
import { NUMBER_CREDITS } from './plivo-numbers.js';
import { completeJson, isLiveLlm } from './providers/llm.js';

type Db = ReturnType<typeof createDb>['db'];
const NOT_STARTED = ['DRAFT', 'VALIDATING', 'BLOCKED', 'READY_FOR_APPROVAL', 'APPROVED'];

export type SetupProgress = Awaited<ReturnType<typeof setupProgress>>;

/** Where a workspace stands on the way to its first campaign, read from what it has actually done. */
export async function setupProgress(db: Db, organisationId: string) {
  const [agents, versions, lists, account, numbers, pendingPurchases, pendingRequests, campaigns] =
    await Promise.all([
      db
        .select({ id: agent.id })
        .from(agent)
        .where(and(eq(agent.organisationId, organisationId), ne(agent.status, 'ARCHIVED')))
        .orderBy(desc(agent.createdAt)),
      db
        .select({
          agentId: agentVersion.agentId,
          business: sql<unknown>`${agentVersion.goalSchemaJson}->'agent_context'`,
        })
        .from(agentVersion)
        .where(eq(agentVersion.organisationId, organisationId)),
      db
        .select({ validCount: contactList.validCount })
        .from(contactList)
        .where(and(eq(contactList.organisationId, organisationId), ne(contactList.status, 'archived'))),
      db
        .select({ balanceUnits: creditAccount.balanceUnits })
        .from(creditAccount)
        .where(eq(creditAccount.organisationId, organisationId)),
      db
        .select({ id: phoneNumber.id })
        .from(phoneNumber)
        .where(and(eq(phoneNumber.organisationId, organisationId), eq(phoneNumber.complianceStatus, 'approved'))),
      db
        .select({ id: numberPurchase.id })
        .from(numberPurchase)
        .where(and(eq(numberPurchase.organisationId, organisationId), eq(numberPurchase.status, 'pending'))),
      db
        .select({ id: numberRequest.id })
        .from(numberRequest)
        .where(and(eq(numberRequest.organisationId, organisationId), eq(numberRequest.status, 'pending'))),
      db
        .select({ id: campaign.id, status: campaign.status })
        .from(campaign)
        .where(eq(campaign.organisationId, organisationId))
        .orderBy(desc(campaign.createdAt)),
    ]);
  const live = new Set(agents.map((row) => row.id));
  const ready = versions.some(
    (version) => live.has(version.agentId) && AgentBusiness.safeParse(version.business).success,
  );
  const credits = (account[0]?.balanceUnits ?? 0) / CREDIT_UNITS;
  const started = campaigns.some((row) => !NOT_STARTED.includes(row.status));
  return {
    agent: ready ? 'ready' : agents.length ? 'draft' : 'none',
    agentId: agents[0]?.id ?? null,
    contacts: lists.reduce((sum, list) => sum + list.validCount, 0),
    credits,
    minuteCredits: CALL_CREDITS_PER_MINUTE,
    numberCredits: NUMBER_CREDITS,
    numbers: numbers.length,
    numberPending: pendingPurchases.length + pendingRequests.length > 0,
    campaign: started ? 'started' : campaigns.length ? 'draft' : 'none',
    draftCampaignId: started ? null : (campaigns[0]?.id ?? null),
    complete: started,
  } as const;
}

/** The next thing to do, in the order the setup guide shows it. */
export function nextSetupStep(progress: SetupProgress) {
  if (progress.agent !== 'ready') return 'agent';
  if (!progress.contacts) return 'contacts';
  if (!progress.numbers && !progress.numberPending && progress.credits < progress.numberCredits) return 'credits';
  if (!progress.numbers) return 'number';
  if (progress.credits < progress.minuteCredits) return 'credits';
  if (!progress.complete) return 'campaign';
  return 'done';
}

const PAGES = [
  '/app',
  '/app/agents',
  '/app/contacts',
  '/app/campaigns',
  '/app/calls',
  '/app/plan',
  '/app/review',
  '/app/analytics',
  '/app/integrations',
  '/app/settings',
  '/app/onboarding',
];

const PRODUCT_GUIDE = `VoiceDial is a console for running outbound AI voice calling campaigns in the US, Canada and India.
Pages:
- Agents (/app/agents): press "New agent", describe in a sentence or two what the agent should do and for which business, then "Create agent". The AI drafts the whole agent (greeting, questions, facts, languages, voice). On the agent page you can edit it, "Run rehearsal" (a typed practice conversation), "Run simulated calls", place a live test call, and "Publish version". A campaign needs an agent with a complete business brief. Markdown import and export are available.
- Contacts (/app/contacts): "Upload a contact sheet" as Excel (.xlsx, .xls), CSV, tab-separated or OpenDocument (.ods) with a phone column (numbers without a country code are read as the country chosen on upload; title rows above the column names are fine) and optionally name and other columns; extra columns become variables the agent can use. The preview lists rows that will be skipped and why before anything is imported. Opted-out and do-not-call numbers are never called.
- Numbers & credits (/app/plan): credits pay for everything. Calls use ${CALL_CREDITS_PER_MINUTE} credits a minute; a calling number uses ${NUMBER_CREDITS} credits once. Buy credit packs (300, 1,000, 2,500, 5,000 or any multiple of 100); unused credits never expire. US/Canada numbers are picked from a list and are usually ready in a moment; India numbers are requested and set up by the team within 24 hours because they need business verification. Before each call enough credits for the longest call are held and the unused part is returned.
- Campaigns (/app/campaigns): press "New campaign", choose the contact list and the agent, calling hours (default 10:00-18:00, Monday to Saturday), the calling timezone (each contact's local time by default, or one fixed timezone), calls at the same time, then "Start calling" or "Save for later". Legal calling limits always apply: US/Canada 08:00-21:00 and India 09:00-21:00 local time. A campaign needs a calling number for the countries in the list and credits. Running campaigns can be paused and resumed; when one finishes you can call again the people who were not reached, and export results.
- Calls (/app/calls): every call with outcome, transcript and recording.
- Review queue (/app/review): answers the AI was unsure about, for a person to confirm.
- Analytics (/app/analytics): answer rates, outcomes and credit usage.
- Integrations (/app/integrations): webhook endpoints with signed payload previews; automatic delivery is not available yet.
- Settings (/app/settings): workspace name, workspace location (which sets the billing currency), team and voice settings.
Things VoiceDial cannot do: transfer calls to a person, book appointments, update a CRM, or send promotional campaigns.`;

const STEP_HELP: Record<string, { text: string; href: string; label: string }> = {
  agent: {
    text: 'Start by creating your agent: open Agents, press "New agent", describe the call in a sentence or two and press "Create agent". The AI drafts the rest and you can edit it.',
    href: '/app/agents',
    label: 'Create an agent',
  },
  contacts: {
    text: 'Next, upload the people to call: open Contacts and use "Upload a contact sheet" with an Excel or CSV sheet that has a phone column.',
    href: '/app/contacts',
    label: 'Upload contacts',
  },
  credits: {
    text: `Add credits in Numbers & credits. A number uses ${NUMBER_CREDITS} credits once and calls use ${CALL_CREDITS_PER_MINUTE} credits a minute.`,
    href: '/app/plan',
    label: 'Add credits',
  },
  number: {
    text: 'Get a calling number in Numbers & credits. US/Canada numbers are ready in a moment; India numbers are set up by our team within 24 hours.',
    href: '/app/plan',
    label: 'Get a number',
  },
  campaign: {
    text: 'You are ready to call. Open Campaigns, press "New campaign", choose your list and agent, and press "Start calling".',
    href: '/app/campaigns',
    label: 'Start a campaign',
  },
  done: {
    text: 'Your workspace is set up. Ask me anything about agents, contacts, campaigns, numbers or credits.',
    href: '/app/campaigns',
    label: 'Open campaigns',
  },
};

const AssistantInput = z.object({
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(2000) }))
    .min(1)
    .max(16),
  page: z.string().max(200).optional(),
});

type Link = { label: string; href: string };

function cleanLinks(raw: unknown): Link[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const { label, href } = item as { label?: unknown; href?: unknown };
      if (typeof label !== 'string' || typeof href !== 'string') return [];
      const path = href.split('?')[0]!;
      return PAGES.includes(path) ? [{ label: label.slice(0, 40), href: path }] : [];
    })
    .slice(0, 3);
}

/** Without a live model: answer from the setup state and a few keywords. */
function offlineReply(question: string, progress: SetupProgress): { reply: string; links: Link[] } {
  const q = question.toLowerCase();
  const topics: Array<[RegExp, string]> = [
    [/number|caller|phone line|did\b/, 'number'],
    [/credit|pay|price|plan|billing|top.?up|cost/, 'credits'],
    [/contact|upload|csv|excel|xlsx|list/, 'contacts'],
    [/agent|script|voice|prompt|greeting/, 'agent'],
    [/campaign|start|schedule|hour|timezone|call them/, 'campaign'],
  ];
  const topic = topics.find(([pattern]) => pattern.test(q))?.[1] ?? nextSetupStep(progress);
  const help = STEP_HELP[topic]!;
  return { reply: help.text, links: [{ label: help.label, href: help.href }] };
}

export function registerWorkspaceGuideRoutes(
  app: FastifyInstance,
  config: Config,
  db: Db,
  authorize: (req: FastifyRequest) => { organisationId: string; name: string },
) {
  app.get('/api/v1/onboarding/progress', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { organisationId } = authorize(req);
    const progress = await setupProgress(db, organisationId);
    if (progress.complete)
      await db
        .update(onboardingState)
        .set({ currentStep: 'complete', completedAt: new Date() })
        .where(and(eq(onboardingState.organisationId, organisationId), ne(onboardingState.currentStep, 'complete')));
    const [state] = await db
      .select({ answers: onboardingState.answersJson })
      .from(onboardingState)
      .where(eq(onboardingState.organisationId, organisationId));
    const dismissed = (state?.answers as { guideDismissed?: unknown } | undefined)?.guideDismissed === true;
    return { ...progress, next: nextSetupStep(progress), dismissed };
  });

  app.post('/api/v1/assistant', async (req, reply) => {
    const auth = authorize(req);
    const input = AssistantInput.safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: 'Type a question for the assistant.' });
    const progress = await setupProgress(db, auth.organisationId);
    const next = nextSetupStep(progress);
    const question = input.data.messages.at(-1)!.content;
    // Common questions get their ready answer, which costs no model tokens.
    const faq = matchAssistantFaq(question);
    if (faq) return { reply: faq.answer, links: faq.links, generated: false, faq: faq.id };
    if (!isLiveLlm(config)) return { ...offlineReply(question, progress), generated: false };
    const facts = {
      currentPage: input.data.page ?? '/app',
      nextSetupStep: next,
      agent: progress.agent,
      contactsUploaded: progress.contacts,
      creditBalance: Math.floor(progress.credits),
      approvedNumbers: progress.numbers,
      numberBeingSetUp: progress.numberPending,
      firstCampaign: progress.campaign,
    };
    const systemPrompt = `You are the in-app support assistant for VoiceDial. Help the signed-in user do anything in the product, step by step, using only the facts below. Be brief and friendly: at most 5 short sentences or a short numbered list, plain text, no markdown headings. When the user is still setting up, steer them to the next setup step. Never invent features, prices or policies; if something is not possible, say so and suggest the closest thing. Do not ask for passwords, card numbers or other secrets. For billing problems or anything you cannot resolve, suggest emailing support.

${PRODUCT_GUIDE}

Workspace right now: ${JSON.stringify(facts)}
User's name: ${auth.name || 'unknown'}

Reply with a JSON object: {"reply": string, "links": [{"label": short button text, "href": one of ${PAGES.join(', ')}}]} with at most 2 links that take the user where they need to go.`;
    try {
      const raw = (await completeJson(config, question, {
        systemPrompt,
        messages: input.data.messages.map((message) => ({ role: message.role, content: message.content })),
        temperature: 0.3,
        maxTokens: 500,
        timeoutMs: 20_000,
        jsonMode: true,
      })) as { reply?: unknown; links?: unknown } | null;
      const text = typeof raw?.reply === 'string' ? raw.reply.trim().slice(0, 2000) : '';
      if (!text) return { ...offlineReply(question, progress), generated: false };
      return { reply: text, links: cleanLinks(raw?.links), generated: true };
    } catch (error) {
      req.log.warn({ err: error }, 'assistant_reply_failed');
      return { ...offlineReply(question, progress), generated: false };
    }
  });
}

