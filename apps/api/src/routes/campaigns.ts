import { CALL_CREDITS_PER_MINUTE, CREDIT_UNITS } from '../call-credits.js';
import { type FastifyReply, type FastifyRequest } from 'fastify';
import { eq, and, count, desc, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { AgentBusiness, createId, TERMINAL_CALL_STATES } from '@voice/contracts';
import {
  agent,
  agentVersion,
  contactList,
  phoneNumber,
  campaign,
  campaignContact,
  creditAccount,
  callAttempt,
} from '@voice/database';
import {
  CALLING_HOUR_LIMITS,
  lanesWithoutCallingHours,
  canTransitionCampaign,
} from '@voice/domain';
import { type GoalSchema, type CampaignStatus } from '@voice/contracts';
import { CampaignInput } from '../campaign-input.js';
import { toCsv, toXlsx } from '../spreadsheet.js';
import {
  campaignResults,
  campaignRows,
  filterRows,
  resultSheet,
  type ResultFilters,
} from '../campaign-results.js';
import { background } from '../background.js';
import {
  checkCrmFee,
  InsufficientCrmFeeCredits,
  recordContactListUse,
  type CrmFeeResult,
} from '../crm-fee.js';
import {
  campaignHeartbeat,
  campaignStartBlockers,
  catchUpWhileWatched,
  countRerunContacts,
  fillLines,
  materializeCampaignContacts,
  queueRerun,
  RERUN_GROUPS,
  type RerunGroup,
} from '../campaign-dialer.js';
import type { RouteContext } from '../create-app.js';
import {
  ARCHIVED,
  ARCHIVED_LIST,
  type Auth,
  LIVE_CURSOR_OVERLAP_MS,
  NOT_STARTED_CAMPAIGN,
  NothingToRerun,
  STARTED_CAMPAIGN,
  mustAuth,
} from './shared.js';

/** Why a campaign cannot take this action from where it is now, in words for the person who clicked. */
export function transitionRefusal(action: 'start' | 'pause' | 'resume' | 'cancel', from: string) {
  if (from === 'COMPLETED')
    return action === 'start' || action === 'resume'
      ? 'This campaign has already finished. Use Call again to reach the people it missed.'
      : 'This campaign has already finished.';
  if (from === 'CANCELLED' || from === ARCHIVED) return 'This campaign was stopped and cannot be changed.';
  if (action === 'pause') return 'This campaign is not calling, so there is nothing to pause.';
  if (action === 'resume' && NOT_STARTED_CAMPAIGN.includes(from)) return 'This campaign has not started yet. Start it instead.';
  return 'This campaign changed in the meantime. Refresh the page and try again.';
}

export function registerCampaignsRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { audit, config, db, guard, outbox } = ctx;
  async function campaignReferenceError(
    orgId: string,
    body: {
      agentVersionId: string;
      contactListId: string;
      phoneNumberId: string;
      callerIds?: { plivo?: string; telnyx?: string };
      schedule: { startHour: number; endHour: number; timezoneOverride?: string };
    },
  ) {
    const [version] = await db
      .select()
      .from(agentVersion)
      .where(and(eq(agentVersion.id, body.agentVersionId), eq(agentVersion.organisationId, orgId)));
    const [list] = await db
      .select()
      .from(contactList)
      .where(and(eq(contactList.id, body.contactListId), eq(contactList.organisationId, orgId)));
    const [number] = await db
      .select()
      .from(phoneNumber)
      .where(and(eq(phoneNumber.id, body.phoneNumberId), eq(phoneNumber.organisationId, orgId)));
    if (
      !version ||
      !AgentBusiness.safeParse((version.goalSchemaJson as GoalSchema).agent_context).success
    )
      return 'Choose a published agent with a complete business brief.';
    if (!list || list.status === ARCHIVED_LIST || !list.validCount)
      return 'Choose a valid contact list from this workspace.';
    if (!number || number.complianceStatus !== 'approved')
      return 'Choose an approved caller ID from this workspace.';
    const lanes = { ...body.callerIds, [number.provider]: number.id } as Record<
      string,
      string | undefined
    >;
    for (const [provider, id] of Object.entries(lanes)) {
      if (!id || id === number.id) continue;
      const [laneNumber] = await db
        .select()
        .from(phoneNumber)
        .where(and(eq(phoneNumber.id, id), eq(phoneNumber.organisationId, orgId)));
      if (
        !laneNumber ||
        laneNumber.complianceStatus !== 'approved' ||
        laneNumber.provider !== provider
      )
        return 'Choose calling numbers from this workspace for each country.';
    }
    const countries = (list.countriesJson ?? {}) as Record<string, number>;
    if (countries.US_CA && !lanes.telnyx)
      return 'This list has US/Canada contacts. Choose a US/Canada (+1) calling number.';
    if (countries.IN && !lanes.plivo)
      return 'This list has Indian contacts. Choose an India (+91) calling number.';
    const [unreachable] = lanesWithoutCallingHours(body.schedule, countries);
    if (unreachable) {
      const { startHour, endHour } = CALLING_HOUR_LIMITS[unreachable];
      const who = unreachable === 'IN' ? 'India' : 'US/Canada';
      return `Those hours leave ${who} contacts with no time to be called. ${who} calls are allowed ${String(startHour).padStart(2, '0')}:00–${endHour}:00 local time.`;
    }
    return null;
  }

  function callerIdsFor(callerIds: { plivo?: string; telnyx?: string } | undefined) {
    return Object.fromEntries(
      Object.entries(callerIds ?? {}).filter((entry): entry is [string, string] =>
        Boolean(entry[1]),
      ),
    ) as Record<string, string>;
  }

  app.post('/api/v1/campaigns', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageCampaigns');
    const parsed = CampaignInput.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: 'Complete the campaign details, calling window, and budget.',
        details: parsed.error.flatten(),
      });
    const b = parsed.data;
    const referenceError = await campaignReferenceError(auth.organisationId, b);
    if (referenceError) return reply.code(400).send({ error: referenceError });
    const id = createId('cmp');
    await db.insert(campaign).values({
      id,
      organisationId: auth.organisationId,
      name: String(b.name ?? 'Untitled campaign'),
      status: 'DRAFT',
      agentVersionId: (b.agentVersionId as string) ?? null,
      contactListId: (b.contactListId as string) ?? null,
      phoneNumberId: (b.phoneNumberId as string) ?? null,
      callerIdsJson: callerIdsFor(b.callerIds),
      scheduleJson: b.schedule,
      retryJson: (b.retry as Record<string, unknown>) ?? { busyRetries: 1, noAnswerRetries: 1 },
      budgetJson: (b.budget as Record<string, unknown>) ?? {
        currency: 'INR',
        maxAmount: 1000,
        reservedAmount: 0,
        spentAmount: 0,
      },
      purposeJson: (b.purpose as Record<string, unknown>) ?? {},
      concurrency: Number(b.concurrency ?? 1),
    });
    // Lists still in use from last month are charged here, without a scheduled job.
    const crmFee = await checkCrmFee(db, auth.organisationId, req.log);
    return crmFee?.feeCharged ? { id, crmFee } : { id };
  });

  // Everything the form needs in one request: the workspace's agents, lists, numbers and credit balance.
  app.get('/api/v1/campaigns/setup', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const orgId = auth.organisationId;
    const [agents, versions, lists, numbers, account] = await Promise.all([
      db
        .select({ id: agent.id, name: agent.name })
        .from(agent)
        .where(and(eq(agent.organisationId, orgId), ne(agent.status, ARCHIVED))),
      db
        .select({
          id: agentVersion.id,
          agentId: agentVersion.agentId,
          versionNo: agentVersion.versionNo,
          business: sql<unknown>`${agentVersion.goalSchemaJson}->'agent_context'`,
        })
        .from(agentVersion)
        .where(eq(agentVersion.organisationId, orgId))
        .orderBy(desc(agentVersion.versionNo)),
      db
        .select({
          id: contactList.id,
          name: contactList.name,
          validCount: contactList.validCount,
          countries: contactList.countriesJson,
        })
        .from(contactList)
        .where(and(eq(contactList.organisationId, orgId), ne(contactList.status, ARCHIVED_LIST))),
      db
        .select({ id: phoneNumber.id, e164: phoneNumber.e164, provider: phoneNumber.provider })
        .from(phoneNumber)
        .where(
          and(eq(phoneNumber.organisationId, orgId), eq(phoneNumber.complianceStatus, 'approved')),
        ),
      db
        .select({ balanceUnits: creditAccount.balanceUnits })
        .from(creditAccount)
        .where(eq(creditAccount.organisationId, orgId)),
    ]);
    const callable = new Map<string, string>();
    for (const version of versions)
      if (!callable.has(version.agentId) && AgentBusiness.safeParse(version.business).success)
        callable.set(version.agentId, version.id);
    return {
      agents: agents.flatMap((row) =>
        callable.has(row.id)
          ? [{ id: row.id, name: row.name, versionId: callable.get(row.id)! }]
          : [],
      ),
      lists: lists.filter((list) => list.validCount > 0),
      numbers,
      credits: (account[0]?.balanceUnits ?? 0) / CREDIT_UNITS,
      callCreditsPerMinute: CALL_CREDITS_PER_MINUTE,
      maxLines: Math.min(config.MAX_CONCURRENT_CALLS, 10),
    };
  });

  // The safety net behind the call-by-call chain. Vercel Cron calls this with GET and CRON_SECRET.
  async function runHeartbeat(req: FastifyRequest, reply: FastifyReply) {
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const allowed =
      req.headers['x-internal-token'] === config.INTERNAL_SERVICE_TOKEN ||
      Boolean(process.env.CRON_SECRET && bearer === process.env.CRON_SECRET);
    if (!allowed) return reply.code(401).send({ error: 'unauthorized' });
    return campaignHeartbeat(db, config);
  }
  app.post('/api/v1/internal/campaigns/tick', runHeartbeat);
  app.get('/api/v1/internal/campaigns/tick', runHeartbeat);

  app.get('/api/v1/campaigns', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const orgId = auth.organisationId;
    const rows = await db
      .select()
      .from(campaign)
      .where(and(eq(campaign.organisationId, orgId), ne(campaign.status, ARCHIVED)))
      .orderBy(desc(campaign.createdAt));
    const counts = rows.length
      ? await db
          .select({
            campaignId: campaignContact.campaignId,
            total: sql<number>`count(*)::int`,
            finished: sql<number>`count(*) filter (where ${campaignContact.status} not in ('PENDING', 'QUEUED', 'IN_PROGRESS'))::int`,
            live: sql<number>`count(*) filter (where ${campaignContact.status} = 'IN_PROGRESS')::int`,
            reached: sql<number>`count(*) filter (where ${campaignContact.terminalOutcome} = 'reached')::int`,
          })
          .from(campaignContact)
          .where(
            inArray(
              campaignContact.campaignId,
              rows.map((row) => row.id),
            ),
          )
          .groupBy(campaignContact.campaignId)
      : [];
    const progress = new Map(counts.map((count) => [count.campaignId, count]));
    return {
      campaigns: rows.map((row) => ({
        id: row.id,
        name: row.name,
        status: row.status,
        pauseReason: row.pauseReason,
        concurrency: row.concurrency,
        updatedAt: row.updatedAt,
        createdAt: row.createdAt,
        progress: progress.get(row.id) ?? { total: 0, finished: 0, live: 0, reached: 0 },
      })),
    };
  });

  app.delete('/api/v1/campaigns/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageCampaigns');
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(campaign)
      .where(
        and(
          eq(campaign.id, id),
          eq(campaign.organisationId, auth.organisationId),
          ne(campaign.status, ARCHIVED),
        ),
      );
    if (!row) return reply.code(404).send({ error: 'not_found' });
    if (STARTED_CAMPAIGN.includes(row.status))
      return reply.code(409).send({ error: 'Cancel this campaign before deleting it.' });
    // Call records must outlive the campaign, so it is hidden rather than erased.
    await db
      .update(campaign)
      .set({ status: ARCHIVED, updatedAt: new Date() })
      .where(eq(campaign.id, id));
    await audit(auth.organisationId, auth.userId, 'campaign.delete', 'campaign', id);
    return { id };
  });

  app.get('/api/v1/campaigns/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(campaign)
      .where(
        and(
          eq(campaign.id, id),
          eq(campaign.organisationId, auth.organisationId),
          ne(campaign.status, ARCHIVED),
        ),
      );
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const [list] = row.contactListId
      ? await db
          .select()
          .from(contactList)
          .where(
            and(
              eq(contactList.id, row.contactListId),
              eq(contactList.organisationId, auth.organisationId),
            ),
          )
      : [];
    return {
      campaign: row,
      audienceCount: list?.validCount ?? 0,
      contactListName: list?.name ?? null,
      ...(await (async () => {
        const rerun = row.status === 'COMPLETED' ? await countRerunContacts(db, id) : null;
        return {
          rerun,
          rerunCount: rerun ? Object.values(rerun).reduce((sum, n) => sum + n, 0) : 0,
        };
      })()),
    };
  });

  // What a campaign's page asks for every few seconds: its status, the calls in progress, and only the rows that changed.
  app.get('/api/v1/campaigns/:id/live', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const parsedSince = Date.parse(String((req.query as { since?: string }).since ?? ''));
    // Rows can commit a moment after their timestamp, so each request overlaps the last slightly.
    const cursor = new Date(Date.now() - LIVE_CURSOR_OVERLAP_MS);
    const [row] = await db
      .select()
      .from(campaign)
      .where(
        and(
          eq(campaign.id, id),
          eq(campaign.organisationId, auth.organisationId),
          ne(campaign.status, ARCHIVED),
        ),
      );
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const running = row.status === 'RUNNING';
    const [active, rows, waiting] = await Promise.all([
      db
        .select({
          contactId: callAttempt.contactId,
          callId: callAttempt.id,
          state: callAttempt.state,
          fromNumber: callAttempt.fromNumber,
        })
        .from(callAttempt)
        .where(
          and(eq(callAttempt.campaignId, id), notInArray(callAttempt.state, TERMINAL_CALL_STATES)),
        ),
      Number.isFinite(parsedSince)
        ? campaignRows(db, config, row, { changedSince: new Date(parsedSince) })
        : [],
      running
        ? db
            .select({
              due: sql<number>`count(*) filter (where ${campaignContact.nextAttemptAt} is null or ${campaignContact.nextAttemptAt} <= now())::int`,
              nextCallAt: sql<string | null>`min(${campaignContact.nextAttemptAt})`,
            })
            .from(campaignContact)
            .where(and(eq(campaignContact.campaignId, id), eq(campaignContact.status, 'PENDING')))
        : [],
    ]);
    if (['RUNNING', 'PAUSED', 'COMPLETED'].includes(row.status))
      catchUpWhileWatched(db, config, id);
    return {
      status: row.status,
      pauseReason: row.pauseReason,
      concurrency: row.concurrency,
      active,
      rows,
      waitingFor:
        waiting[0] && !waiting[0].due && waiting[0].nextCallAt
          ? new Date(waiting[0].nextCallAt).toISOString()
          : null,
      cursor: cursor.toISOString(),
    };
  });

  app.patch('/api/v1/campaigns/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageCampaigns');
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(campaign)
      .where(and(eq(campaign.id, id), eq(campaign.organisationId, auth.organisationId)));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const b = req.body as Record<string, unknown>;
    if (!NOT_STARTED_CAMPAIGN.includes(row.status))
      return reply.code(400).send({ error: 'Stop this campaign before changing its setup.' });
    const merged = CampaignInput.safeParse({
      name: row.name,
      agentVersionId: row.agentVersionId,
      contactListId: row.contactListId,
      phoneNumberId: row.phoneNumberId,
      callerIds: row.callerIdsJson,
      purpose: row.purposeJson,
      schedule: row.scheduleJson,
      budget: row.budgetJson,
      concurrency: row.concurrency,
      ...b,
    });
    if (!merged.success)
      return reply.code(400).send({
        error: 'Complete the required campaign details.',
        details: merged.error.flatten(),
      });
    const referenceError = await campaignReferenceError(auth.organisationId, merged.data);
    if (referenceError) return reply.code(400).send({ error: referenceError });
    await db
      .update(campaign)
      .set({
        name: (b.name as string) ?? row.name,
        agentVersionId: (b.agentVersionId as string) ?? row.agentVersionId,
        contactListId: (b.contactListId as string) ?? row.contactListId,
        phoneNumberId: (b.phoneNumberId as string) ?? row.phoneNumberId,
        callerIdsJson: callerIdsFor(merged.data.callerIds),
        scheduleJson: b.schedule === undefined ? row.scheduleJson : merged.data.schedule,
        retryJson: (b.retry as Record<string, unknown>) ?? row.retryJson,
        budgetJson: (b.budget as Record<string, unknown>) ?? row.budgetJson,
        purposeJson: (b.purpose as Record<string, unknown>) ?? row.purposeJson,
        concurrency: Number(b.concurrency ?? row.concurrency),
        updatedAt: new Date(),
      })
      .where(eq(campaign.id, id));
    const crmFee = await checkCrmFee(db, auth.organisationId, req.log);
    return crmFee?.feeCharged ? { id, status: row.status, crmFee } : { id, status: row.status };
  });

  for (const action of ['start', 'pause', 'resume', 'cancel'] as const) {
    app.post(`/api/v1/campaigns/:id/${action}`, async (req, reply) => {
      const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
      guard(req, 'manageCampaigns');
      const { id } = req.params as { id: string };
      const [row] = await db
        .select()
        .from(campaign)
        .where(and(eq(campaign.id, id), eq(campaign.organisationId, auth.organisationId)));
      if (!row) return reply.code(404).send({ error: 'not_found' });
      const map: Record<string, CampaignStatus> = {
        start: 'RUNNING',
        pause: 'PAUSED',
        resume: 'RUNNING',
        cancel: 'CANCELLED',
      };
      const to = map[action]!;
      // A page showing an older status asks again for what already happened: that is not an error.
      if (row.status === to && action !== 'pause') return { status: to };
      if (action === 'start' || action === 'resume') {
        const blockers = await campaignStartBlockers(db, config, auth.organisationId, row);
        if (blockers.length) return reply.code(400).send({ error: blockers[0], blockers });
      }
      const starting = action === 'start' && NOT_STARTED_CAMPAIGN.includes(row.status);
      if (
        !starting &&
        !(action === 'pause' && row.status === 'PAUSED') &&
        !(action === 'cancel' && NOT_STARTED_CAMPAIGN.includes(row.status)) &&
        !canTransitionCampaign(row.status as CampaignStatus, to)
      )
        return reply.code(409).send({
          error: transitionRefusal(action, row.status),
          code: 'illegal_transition',
          from: row.status,
          to,
        });
      let crmFee: CrmFeeResult | undefined;
      if (to === 'RUNNING') {
        // Calling from the list counts it for this month; an 11th list adds the monthly CRM fee.
        try {
          crmFee = await db.transaction((tx) =>
            recordContactListUse(tx, {
              organisationId: auth.organisationId,
              campaignId: id,
              contactListId: row.contactListId!,
            }),
          );
        } catch (error) {
          if (!(error instanceof InsufficientCrmFeeCredits)) throw error;
          return reply.code(402).send({ error: error.message, blockers: [error.message] });
        }
      }
      if (starting) await materializeCampaignContacts(db, auth.organisationId, row);
      await db
        .update(campaign)
        .set({
          status: to,
          pauseReason: action === 'pause' ? 'operator' : null,
          updatedAt: new Date(),
        })
        .where(eq(campaign.id, id));
      await outbox(
        auth.organisationId,
        `campaign.${action === 'start' ? 'started' : action === 'pause' ? 'paused' : action === 'cancel' ? 'completed' : 'started'}`,
        { campaignId: id },
      );
      // Answer at once so the page updates; the first calls go out right behind the response.
      if (to === 'RUNNING')
        background(() => fillLines(db, config, { campaignId: id }), 'campaign_start');
      return crmFee?.feeCharged ? { status: to, crmFee } : { status: to };
    });
  }

  // A finished campaign calls again the people it could not talk to; `groups` picks which (all by default).
  app.post('/api/v1/campaigns/:id/rerun', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageCampaigns');
    const { id } = req.params as { id: string };
    const asked = (req.body as { groups?: unknown } | undefined)?.groups;
    if (
      asked !== undefined &&
      (!Array.isArray(asked) ||
        asked.some((g) => !(RERUN_GROUPS as readonly unknown[]).includes(g)))
    )
      return reply.code(400).send({ error: 'Pick who to call again.' });
    const groups = (asked as RerunGroup[] | undefined) ?? RERUN_GROUPS;
    if (!groups.length) return reply.code(400).send({ error: 'Pick who to call again.' });
    const [row] = await db
      .select()
      .from(campaign)
      .where(
        and(
          eq(campaign.id, id),
          eq(campaign.organisationId, auth.organisationId),
          ne(campaign.status, ARCHIVED),
        ),
      );
    if (!row) return reply.code(404).send({ error: 'not_found' });
    if (row.status !== 'COMPLETED')
      return reply
        .code(409)
        .send({ error: 'Wait for this campaign to finish before calling people again.' });
    const blockers = await campaignStartBlockers(db, config, auth.organisationId, row);
    if (blockers.length) return reply.code(400).send({ error: blockers[0], blockers });
    let crmFee: CrmFeeResult | undefined;
    const queued = await db
      .transaction(async (tx) => {
        const [claimed] = await tx
          .update(campaign)
          .set({ status: 'RUNNING', pauseReason: null, updatedAt: new Date() })
          .where(and(eq(campaign.id, id), eq(campaign.status, 'COMPLETED')))
          .returning({ id: campaign.id });
        if (!claimed) return -1;
        const count = await queueRerun(tx, id, groups);
        if (!count) throw new NothingToRerun();
        // Calling the list again counts it for this month; a refused fee rolls the rerun back.
        crmFee = await recordContactListUse(tx, {
          organisationId: auth.organisationId,
          campaignId: id,
          contactListId: row.contactListId!,
        });
        return count;
      })
      .catch((error) => {
        if (error instanceof NothingToRerun) return 0;
        if (error instanceof InsufficientCrmFeeCredits) return error;
        throw error;
      });
    if (queued instanceof InsufficientCrmFeeCredits)
      return reply.code(402).send({ error: queued.message, blockers: [queued.message] });
    if (queued < 0)
      return reply.code(409).send({ error: 'This campaign is already calling again.' });
    if (!queued)
      return reply
        .code(400)
        .send({ error: 'Nobody in the groups you picked is left to call again.' });
    await audit(auth.organisationId, auth.userId, 'campaign.rerun', 'campaign', id);
    await outbox(auth.organisationId, 'campaign.started', {
      campaignId: id,
      rerun: true,
      contacts: queued,
    });
    background(() => fillLines(db, config, { campaignId: id }), 'campaign_rerun');
    return crmFee?.feeCharged ? { status: 'RUNNING', queued, crmFee } : { status: 'RUNNING', queued };
  });

  function resultFilters(query: Record<string, string | undefined>): ResultFilters {
    return {
      result: query.result || undefined,
      flagged: query.flagged || undefined,
      goal: query.goal || undefined,
      q: query.q || undefined,
      answers: Object.fromEntries(
        Object.entries(query)
          .filter(([key, value]) => key.startsWith('answer.') && value)
          .map(([key, value]) => [key.slice('answer.'.length), String(value)]),
      ),
    };
  }

  app.get('/api/v1/campaigns/:id/results', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const data = await campaignResults(db, config, auth.organisationId, id);
    if (!data) return reply.code(404).send({ error: 'not_found' });
    return data;
  });

  app.get('/api/v1/campaigns/:id/results/export', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const query = req.query as Record<string, string | undefined>;
    const data = await campaignResults(db, config, auth.organisationId, id);
    if (!data) return reply.code(404).send({ error: 'not_found' });
    const sheet = resultSheet(data, filterRows(data.rows, resultFilters(query)));
    const base = `${
      data.campaign.name
        .replace(/[^\w\- ]+/g, '')
        .trim()
        .replace(/\s+/g, '-') || 'campaign'
    }-results`;
    await audit(auth.organisationId, auth.userId, 'campaign.results_export', 'campaign', id);
    if (query.format === 'csv') {
      // Caller speech ends up in these cells; stop spreadsheets from running it as a formula.
      const safe = sheet.map((row) =>
        row.map((cell) => (/^[=@\t\r]|^[+-](?!\d)/.test(cell) ? `'${cell}` : cell)),
      );
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="${base}.csv"`)
        .send(`﻿${toCsv(safe)}`);
    }
    return reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="${base}.xlsx"`)
      .send(await toXlsx('Results', sheet));
  });

  app.get('/api/v1/campaigns/:id/metrics', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [states, [camp]] = await Promise.all([
      db
        .select({ state: callAttempt.state, n: count() })
        .from(callAttempt)
        .where(
          and(eq(callAttempt.campaignId, id), eq(callAttempt.organisationId, auth.organisationId)),
        )
        .groupBy(callAttempt.state),
      db
        .select({ concurrency: campaign.concurrency })
        .from(campaign)
        .where(and(eq(campaign.id, id), eq(campaign.organisationId, auth.organisationId))),
    ]);
    const liveStates = ['RESERVED', 'REQUESTED', 'INITIATED', 'RINGING', 'ANSWERED', 'IN_PROGRESS'];
    const byState: Record<string, number> = {};
    for (const row of states) byState[row.state] = row.n;
    return {
      total: states.reduce((acc, row) => acc + row.n, 0),
      byState,
      live: states.filter((row) => liveStates.includes(row.state)).reduce((a, r) => a + r.n, 0),
      cap: Math.min(config.MAX_CONCURRENT_CALLS, camp?.concurrency ?? 0),
    };
  });

}
