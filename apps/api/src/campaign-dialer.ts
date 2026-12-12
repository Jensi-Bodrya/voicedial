import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import { analyzeCall, callsAwaitingAnalysis } from '@voice/analysis';
import { AgentBusiness, CampaignSchedule, createId, TERMINAL_CALL_STATES, type GoalSchema } from '@voice/contracts';
import {
  agentVersion,
  callAttempt,
  campaign,
  campaignContact,
  contact,
  contactList,
  contactListMember,
  creditAccount,
  decryptString,
  eventOutbox,
  phoneNumber,
  providerSession,
  suppressionEntry,
  type createDb,
} from '@voice/database';
import {
  attemptIdempotencyKey,
  callingLane,
  detectVoicemail,
  contactTimeZones,
  isAllowlistedCallee,
  isContactInCallingWindow,
  isPlaceholderCallee,
  lanesWithoutCallingHours,
  mapProviderStatus,
  nextCallingTime,
  normalizeToE164,
} from '@voice/domain';
import { background } from './background.js';
import { contactVariables } from './call-variables.js';
import {
  confirmedStartRejection,
  CREDIT_UNITS,
  CALL_CREDITS_PER_MINUTE,
  InsufficientCallCredits,
  reserveCallCredits,
  settleCallCredits,
  startFailureReason,
  type CreditTx,
} from './call-credits.js';
import type { Config } from './config.js';
import { createTelephony, telephonyProviderForDestination } from './providers/factory.js';
import { speechSetupError } from './speech.js';

export type Db = ReturnType<typeof createDb>['db'];
type DbOrTx = Db | CreditTx;
type Call = typeof callAttempt.$inferSelect;
type CampaignRow = typeof campaign.$inferSelect;

const TERMINAL = TERMINAL_CALL_STATES as string[];
const ANSWERED = ['ANSWERED', 'IN_PROGRESS', 'ENDING'];

/** Plivo allows 2 call starts a second by default. Spacing a burst keeps every start accepted. */
const CALL_START_SPACING_MS = 550;
const RATE_LIMIT_BACKOFF_MS = 1100;
const MAX_FILL_PASSES = 20;
const MAX_START_TRIES = 3;
/** Several refused starts in a row point at the setup, not at the contacts. Stop before burning the list. */
const FAILED_STARTS_BEFORE_PAUSE = 3;
const CONTACT_BATCH = 200;
/** Outbound calls ring for 30 seconds at most, so an unanswered call this old has lost its callback. */
const UNANSWERED_DEADLINE_MS = 3 * 60_000;
const ANSWERED_GRACE_MS = 2 * 60_000;
const ANALYSIS_SETTLE_MS = 60_000;
const CAPACITY_LOCK = 741530;

/** Older than this a call cannot be holding a line, even if its final callback never arrived. */
function liveSince(config: Config, now: Date) {
  return new Date(now.getTime() - (config.MAX_CALL_DURATION_SECONDS + 300) * 1000);
}

const isLive = (since: Date) =>
  and(notInArray(callAttempt.state, TERMINAL), gt(callAttempt.createdAt, since));

export function configuredFromNumber(config: Config, provider = config.TELEPHONY_PROVIDER): string {
  if (provider === 'plivo') return config.PLIVO_FROM_NUMBER;
  if (provider === 'telnyx') return config.TELNYX_FROM_NUMBER;
  if (provider === 'auto') return config.PLIVO_FROM_NUMBER || config.TELNYX_FROM_NUMBER;
  return config.EXOTEL_FROM_NUMBER;
}

export async function resolveFromNumber(
  db: DbOrTx,
  config: Config,
  orgId: string,
  phoneNumberId?: string,
  provider = config.TELEPHONY_PROVIDER,
): Promise<string | null> {
  // Only numbers this workspace holds can be a caller ID; a raw "+..." from the browser would allow spoofing.
  if (phoneNumberId) {
    const [row] = await db
      .select()
      .from(phoneNumber)
      .where(and(eq(phoneNumber.id, phoneNumberId), eq(phoneNumber.organisationId, orgId)));
    // A mixed-country campaign can select one lane's number; use the other lane's configured caller ID for its contacts.
    if (row?.provider === provider && row.e164) return row.e164;
  }
  const configured = configuredFromNumber(config, provider);
  if (configured) return normalizeToE164(configured);
  const [row] = await db
    .select()
    .from(phoneNumber)
    .where(and(eq(phoneNumber.organisationId, orgId), eq(phoneNumber.provider, provider)));
  return row?.e164 ?? null;
}

export function publicApiBase(config: Config): string {
  const api = config.API_PUBLIC_BASE_URL || process.env.API_PUBLIC_BASE_URL || config.APP_BASE_URL;
  if (
    api.includes('localhost') &&
    process.env.API_BASE_URL?.startsWith('http') &&
    !process.env.API_BASE_URL.includes('localhost')
  ) {
    return process.env.API_BASE_URL;
  }
  return api.replace(/\/$/, '');
}

export function telephonyStatusCallbackUrl(config: Config, provider: string): string {
  const path = provider === 'plivo' ? 'plivo/status' : provider === 'telnyx' ? 'telnyx' : 'telephony/status';
  return `${publicApiBase(config)}/api/v1/webhooks/${path}`;
}

/** Asks the realtime server to make the opening line now, so it plays the moment someone answers. */
export async function prepareGreeting(config: Config, provider: string, token: string) {
  if (provider === 'fake') return;
  try {
    await fetch(`${config.REALTIME_BASE_URL.replace(/\/$/, '')}/internal/prepare-greeting`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': config.INTERNAL_SERVICE_TOKEN },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(800),
    });
  } catch (err) {
    // The greeting is generated on answer instead; the call itself goes ahead.
    console.warn('prepare_greeting_failed', (err as Error).message);
  }
}

/** What would stop a campaign from placing calls at all. An empty list means it can start. */
export async function campaignStartBlockers(
  db: Db,
  config: Config,
  orgId: string,
  /** The campaign id, or the row the caller already loaded for this workspace. */
  campaignOrId: string | typeof campaign.$inferSelect,
) {
  const row =
    typeof campaignOrId === 'string'
      ? (
          await db
            .select()
            .from(campaign)
            .where(and(eq(campaign.id, campaignOrId), eq(campaign.organisationId, orgId)))
        )[0]
      : campaignOrId;
  if (!row) return ['This campaign no longer exists.'];
  const blockers: string[] = [];
  // These reads are independent; run them together.
  const [[list], [number], [version], [account]] = await Promise.all([
    row.contactListId
      ? db.select().from(contactList).where(eq(contactList.id, row.contactListId))
      : Promise.resolve([undefined]),
    row.phoneNumberId
      ? db.select().from(phoneNumber).where(eq(phoneNumber.id, row.phoneNumberId))
      : Promise.resolve([undefined]),
    row.agentVersionId
      ? db.select().from(agentVersion).where(eq(agentVersion.id, row.agentVersionId))
      : Promise.resolve([undefined]),
    config.TELEPHONY_PROVIDER !== 'fake'
      ? db
          .select({ balanceUnits: creditAccount.balanceUnits })
          .from(creditAccount)
          .where(eq(creditAccount.organisationId, orgId))
      : Promise.resolve([undefined]),
  ]);
  if (!list || list.organisationId !== orgId || !list.validCount)
    blockers.push('Choose a contact list with at least one contact.');
  if (!number || number.organisationId !== orgId || number.complianceStatus !== 'approved')
    blockers.push('Choose a calling number for this campaign.');
  const schedule = CampaignSchedule.safeParse(row.scheduleJson);
  if (
    !schedule.success ||
    !schedule.data.daysOfWeek.length ||
    lanesWithoutCallingHours(schedule.data, list?.countriesJson).length
  )
    blockers.push('These calling hours never reach some of the contacts. Choose wider hours.');
  if (
    !version ||
    version.organisationId !== orgId ||
    !AgentBusiness.safeParse((version.goalSchemaJson as GoalSchema).agent_context).success
  )
    blockers.push('Choose a published agent with a complete business brief.');
  if (version) {
    const speechError = await speechSetupError(config, (version.goalSchemaJson as GoalSchema).speech);
    if (speechError) blockers.push(speechError);
  }
  if (config.TELEPHONY_PROVIDER !== 'fake') {
    if ((account?.balanceUnits ?? 0) < CALL_CREDITS_PER_MINUTE * CREDIT_UNITS)
      blockers.push(`Add credits to start calling. Each minute uses ${CALL_CREDITS_PER_MINUTE} credits.`);
  }
  return blockers;
}

/**
 * Queues a list in the order its rows sit in the table, which is upload order unless earlier rows
 * were deleted. One statement, so starting stays quick however long the list is.
 */
export async function materializeCampaignContacts(db: Db, orgId: string, row: CampaignRow) {
  if (!row.contactListId) return;
  await db.execute(sql`
    insert into campaign_contact (id, organisation_id, campaign_id, contact_id, status, position)
    select 'cc_' || replace(gen_random_uuid()::text, '-', ''), ${orgId}, ${row.id}, member.contact_id, 'PENDING',
           row_number() over (order by member.ctid)
    from contact_list_member member
    where member.contact_list_id = ${row.contactListId}
    on conflict do nothing
  `);
}

async function pauseCampaign(db: DbOrTx, campaignId: string, reason: string) {
  await db
    .update(campaign)
    .set({ status: 'PAUSED', pauseReason: reason, updatedAt: new Date() })
    .where(and(eq(campaign.id, campaignId), eq(campaign.status, 'RUNNING')));
}

/**
 * Who a finished campaign can call again, by why it did not get through: nobody picked up (or the
 * line was busy), a recording answered, the call failed on the network or carrier, or it connected
 * but the person was never heard, as on a bad line.
 */
export const RERUN_GROUPS = ['no_answer', 'voicemail', 'failed', 'not_heard'] as const;
export type RerunGroup = (typeof RERUN_GROUPS)[number];
export type RerunCounts = Record<RerunGroup, number>;

function rerunGroup(group: RerunGroup) {
  const failedWith = (...outcomes: string[]) =>
    sql`(${campaignContact.status} = 'FAILED' and ${campaignContact.terminalOutcome} in (${sql.join(
      outcomes.map((outcome) => sql`${outcome}`),
      sql`, `,
    )}))`;
  switch (group) {
    case 'no_answer':
      return failedWith('no_answer', 'busy');
    case 'voicemail':
      return failedWith('voicemail');
    case 'failed':
      return failedWith('failed');
    case 'not_heard':
      return sql`(${campaignContact.status} = 'COMPLETED' and ${campaignContact.terminalOutcome} = 'reached' and not exists (
        select 1 from call_turn heard
        where heard.call_id = ${campaignContact.lastCallId}
          and heard.speaker = 'caller' and coalesce(trim(heard.verbatim_text), '') <> ''
      ))`;
  }
}

function needsAnotherCall(campaignId: string, groups: readonly RerunGroup[]) {
  return sql`${campaignContact.campaignId} = ${campaignId} and (${sql.join(groups.map(rerunGroup), sql` or `)})`;
}

export async function countRerunContacts(db: Db, campaignId: string): Promise<RerunCounts> {
  const [row] = await db
    .select(
      Object.fromEntries(
        RERUN_GROUPS.map((group) => [group, sql<number>`count(*) filter (where ${rerunGroup(group)})::int`]),
      ) as Record<RerunGroup, ReturnType<typeof sql<number>>>,
    )
    .from(campaignContact)
    .where(eq(campaignContact.campaignId, campaignId));
  return Object.fromEntries(RERUN_GROUPS.map((group) => [group, row?.[group] ?? 0])) as RerunCounts;
}

/** Puts the chosen contacts back in the queue; the dialer still checks opt-outs and calling hours for each. */
export async function queueRerun(
  db: DbOrTx,
  campaignId: string,
  groups: readonly RerunGroup[] = RERUN_GROUPS,
): Promise<number> {
  if (!groups.length) return 0;
  const queued = await db
    .update(campaignContact)
    .set({ status: 'PENDING', nextAttemptAt: null, updatedAt: new Date() })
    .where(needsAnotherCall(campaignId, groups))
    .returning({ id: campaignContact.id });
  return queued.length;
}

/**
 * Calls placed before voicemail had its own outcome were saved as reached, with the greeting read
 * as the person's answers. Finds those whose first caller words are a recording and, with `apply`,
 * marks them voicemail, drops the answers read from the greeting and frees the contact to be
 * called again. Returns the call ids it found.
 */
export async function relabelOldVoicemails(db: Db, { apply = false } = {}): Promise<string[]> {
  const first = await db.execute<{ call_id: string; text: string | null }>(sql`
    select distinct on (t.call_id) t.call_id, t.verbatim_text as text
    from call_turn t
    join call_attempt c on c.id = t.call_id
    where c.state = 'COMPLETED' and coalesce(c.outcome, 'COMPLETED') = 'COMPLETED'
      and c.campaign_contact_id is not null and t.speaker = 'caller'
      and coalesce(trim(t.verbatim_text), '') <> ''
    order by t.call_id, t.sequence_no`);
  const ids = [...first]
    .filter((row) => detectVoicemail(row.text ?? ''))
    .map((row) => row.call_id);
  if (!apply) return ids;
  for (const id of ids) {
    await db.transaction(async (tx) => {
      await tx.update(callAttempt).set({ outcome: 'VOICEMAIL' }).where(eq(callAttempt.id, id));
      await tx.execute(sql`
        delete from feedback_field_result
        where feedback_result_id in (select id from feedback_result where call_id = ${id})`);
      await tx.execute(sql`update feedback_result set usable = false where call_id = ${id}`);
      await settleContact(tx, id);
    });
  }
  return ids;
}

/** Marks a campaign finished once no contact is waiting or on a call. */
export async function completeIfDone(db: Db, campaignId: string) {
  const [done] = await db
    .update(campaign)
    .set({ status: 'COMPLETED', pauseReason: null, updatedAt: new Date() })
    .where(
      and(
        eq(campaign.id, campaignId),
        inArray(campaign.status, ['RUNNING', 'PAUSED']),
        sql`not exists (
          select 1 from campaign_contact pending
          where pending.campaign_id = ${campaignId} and pending.status in ('PENDING', 'QUEUED', 'IN_PROGRESS')
        )`,
      ),
    )
    .returning({ organisationId: campaign.organisationId });
  if (done)
    await db.insert(eventOutbox).values({
      eventId: createId('evt'),
      organisationId: done.organisationId,
      eventType: 'campaign.completed',
      payloadJson: { campaignId },
      aggregateRefsJson: { campaign_id: campaignId },
      sequenceNo: 0,
    });
}

type DueContact = {
  entry: typeof campaignContact.$inferSelect;
  person: typeof contact.$inferSelect;
  toE164: string;
};

/**
 * The next contact that may be called now. Anyone outside their calling hours is parked until
 * they open, so the next look skips them instead of decrypting and re-checking the whole list.
 */
async function nextDueContact(
  tx: CreditTx,
  config: Config,
  row: CampaignRow,
  schedule: CampaignSchedule,
  now: Date,
): Promise<DueContact | null> {
  for (;;) {
    const batch = await tx
      .select({ entry: campaignContact, person: contact })
      .from(campaignContact)
      .leftJoin(contact, eq(contact.id, campaignContact.contactId))
      .where(
        and(
          eq(campaignContact.campaignId, row.id),
          eq(campaignContact.status, 'PENDING'),
          or(isNull(campaignContact.nextAttemptAt), lte(campaignContact.nextAttemptAt, now)),
        ),
      )
      .orderBy(sql`${campaignContact.nextAttemptAt} nulls first`, asc(campaignContact.position), asc(campaignContact.id))
      .limit(CONTACT_BATCH);
    if (!batch.length) return null;
    const hashes = batch.flatMap(({ person }) => (person ? [person.phoneHash] : []));
    const optedOut = new Set(
      hashes.length
        ? (
            await tx
              .select({ phoneHash: suppressionEntry.phoneHash })
              .from(suppressionEntry)
              .where(and(eq(suppressionEntry.organisationId, row.organisationId), inArray(suppressionEntry.phoneHash, hashes)))
          ).map((entry) => entry.phoneHash)
        : [],
    );
    let due: DueContact | null = null;
    const closed: Record<'SKIPPED' | 'SUPPRESSED', string[]> = { SKIPPED: [], SUPPRESSED: [] };
    const parked = new Map<number, string[]>();
    const opening = new Map<string, number>();
    for (const { entry, person } of batch) {
      if (!person) {
        closed.SKIPPED.push(entry.id);
        continue;
      }
      if (optedOut.has(person.phoneHash)) {
        closed.SUPPRESSED.push(entry.id);
        continue;
      }
      const toE164 = decryptString(person.phoneE164Encrypted, config.ENCRYPTION_MASTER_KEY);
      if (isPlaceholderCallee(toE164) || !isAllowlistedCallee(toE164, config.TEST_CALLEE_ALLOWLIST)) {
        closed.SKIPPED.push(entry.id);
        continue;
      }
      if (!isContactInCallingWindow(schedule, toE164, now)) {
        // Contacts in the same time zones open together, so the search runs once per zone.
        const zones = `${callingLane(toE164)}:${contactTimeZones(toE164).join()}`;
        const opens =
          opening.get(zones) ?? nextCallingTime(schedule, toE164, now)?.getTime() ?? now.getTime() + 3_600_000;
        opening.set(zones, opens);
        parked.set(opens, [...(parked.get(opens) ?? []), entry.id]);
        continue;
      }
      due = { entry, person, toE164 };
      break;
    }
    for (const [status, ids] of Object.entries(closed)) {
      if (!ids.length) continue;
      await tx
        .update(campaignContact)
        .set({ status, terminalOutcome: status === 'SKIPPED' ? 'skipped' : 'opted_out', updatedAt: now })
        .where(inArray(campaignContact.id, ids));
    }
    for (const [opens, ids] of parked)
      await tx
        .update(campaignContact)
        .set({ nextAttemptAt: new Date(opens) })
        .where(inArray(campaignContact.id, ids));
    if (due) return due;
  }
}

/** With several lines, spread calls across the workspace's numbers so each number keeps to its own call. */
async function pickCallerId(tx: CreditTx, config: Config, row: CampaignRow, provider: string, now: Date) {
  const chosen = (row.callerIdsJson as Record<string, string> | null)?.[provider] ?? row.phoneNumberId ?? undefined;
  if (row.concurrency > 1) {
    const owned = await tx
      .select({ id: phoneNumber.id, e164: phoneNumber.e164 })
      .from(phoneNumber)
      .where(
        and(
          eq(phoneNumber.organisationId, row.organisationId),
          eq(phoneNumber.provider, provider),
          eq(phoneNumber.complianceStatus, 'approved'),
        ),
      );
    if (owned.length > 1) {
      const busy = await tx
        .select({ from: callAttempt.fromNumber, calls: sql<number>`count(*)::int` })
        .from(callAttempt)
        .where(and(eq(callAttempt.organisationId, row.organisationId), isLive(liveSince(config, now))))
        .groupBy(callAttempt.fromNumber);
      const calls = new Map(busy.map((entry) => [entry.from, entry.calls]));
      owned.sort(
        (a, b) => (calls.get(a.e164) ?? 0) - (calls.get(b.e164) ?? 0) || Number(b.id === chosen) - Number(a.id === chosen),
      );
      return owned[0]!.e164;
    }
  }
  return resolveFromNumber(tx, config, row.organisationId, chosen, provider);
}

type Claim = {
  campaignId: string;
  orgId: string;
  entryId: string;
  callId: string;
  token: string;
  attemptNo: number;
  idempotencyKey: string;
  toE164: string;
  from: string;
  provider: string;
  maxDurationSeconds: number;
};

/**
 * Atomically takes one free line for one contact. The attempt row is the claim: it counts as a
 * live call the moment this commits, so concurrent callers cannot overbook the line or dial a contact twice.
 */
async function claimContact(db: Db, config: Config, campaignId: string, now: Date): Promise<Claim | null> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.select().from(campaign).where(eq(campaign.id, campaignId)).for('update');
      if (!row || row.status !== 'RUNNING') return null;
      const schedule = CampaignSchedule.safeParse(row.scheduleJson);
      if (!schedule.success) return null;
      const since = liveSince(config, now);
      const [mine] = await tx
        .select({ calls: sql<number>`count(*)::int` })
        .from(callAttempt)
        .where(and(eq(callAttempt.campaignId, campaignId), isLive(since)));
      if ((mine?.calls ?? 0) >= Math.min(row.concurrency, config.MAX_CONCURRENT_CALLS)) return null;
      const due = await nextDueContact(tx, config, row, schedule.data, now);
      if (!due) return null;
      const provider = telephonyProviderForDestination(config, due.toE164);
      const from = await pickCallerId(tx, config, row, provider, now);
      if (!from) {
        await pauseCampaign(tx, campaignId, 'Add a calling number for this country, then resume.');
        return null;
      }
      if (provider !== 'fake') {
        // Every real call takes a voice agent, and they are a shared limit. Held only until this commits.
        await tx.execute(sql`select pg_advisory_xact_lock(${CAPACITY_LOCK})`);
        const [platform] = await tx
          .select({ calls: sql<number>`count(*)::int` })
          .from(callAttempt)
          .where(and(sql`${callAttempt.direction} <> 'BROWSER_TEST'`, sql`${callAttempt.provider} <> 'fake'`, isLive(since)));
        if ((platform?.calls ?? 0) >= config.MAX_CONCURRENT_CALLS) return null;
      }
      const [member] = row.contactListId
        ? await tx
            .select()
            .from(contactListMember)
            .where(and(eq(contactListMember.contactListId, row.contactListId), eq(contactListMember.contactId, due.person.id)))
        : [];
      const attemptNo = due.entry.attemptCount + 1;
      const idempotencyKey = attemptIdempotencyKey(due.entry.id, attemptNo);
      const callId = createId('call');
      const token = createId('tok');
      await tx.insert(callAttempt).values({
        id: callId,
        organisationId: row.organisationId,
        campaignContactId: due.entry.id,
        campaignId,
        contactId: due.entry.contactId,
        attemptNo,
        idempotencyKey,
        state: 'RESERVED',
        provider,
        fromNumber: from,
        agentVersionId: row.agentVersionId,
      });
      await tx.insert(providerSession).values({
        id: createId('pss'),
        callId,
        organisationId: row.organisationId,
        provider,
        providerCallId: `pending:${callId}`,
        connectionToken: token,
        runtimeVersion: 'pipecat-cascaded-v1',
        rawConfigJson: {
          telephonyProvider: provider,
          variables: {
            ...contactVariables({
              name: due.person.name,
              customFields: due.person.customFieldsJson,
              rowData: member?.rowDataJson,
            }),
            // "Good morning" is said in their time, not the server's.
            time_zone: contactTimeZones(due.toE164)[0] ?? '',
          },
        },
      });
      const maxDurationSeconds =
        provider === 'fake'
          ? config.MAX_CALL_DURATION_SECONDS
          : await reserveCallCredits(tx, row.organisationId, callId, config.MAX_CALL_DURATION_SECONDS);
      await tx
        .update(campaignContact)
        .set({ status: 'IN_PROGRESS', attemptCount: attemptNo, lastCallId: callId, updatedAt: now })
        .where(eq(campaignContact.id, due.entry.id));
      return {
        campaignId,
        orgId: row.organisationId,
        entryId: due.entry.id,
        callId,
        token,
        attemptNo,
        idempotencyKey,
        toE164: due.toE164,
        from,
        provider,
        maxDurationSeconds,
      };
    });
  } catch (err) {
    if (!(err instanceof InsufficientCallCredits)) throw err;
    await pauseCampaign(db, campaignId, 'Out of credits. Add credits, then resume.');
    return null;
  }
}

type Placed = 'placed' | 'failed' | 'rate_limited';

const isSetupError = (err: unknown) =>
  /credentials required|Unsupported TELEPHONY_PROVIDER/.test(err instanceof Error ? err.message : '');
const isRateLimited = (err: unknown) =>
  /(?:request_failed|start_failed):429\b/.test(err instanceof Error ? err.message : '');

async function placeCall(db: Db, config: Config, claim: Claim): Promise<Placed> {
  const { callId, token, provider } = claim;
  // Made alongside the dial, not before it: the phone rings for seconds, so nothing is waiting on this.
  const greeting = prepareGreeting(config, provider, token);
  try {
    const started = await createTelephony(config, provider).startOutboundCall({
      toE164: claim.toE164,
      fromNumberId: claim.from,
      campaignContactId: claim.entryId,
      attemptNumber: claim.attemptNo,
      idempotencyKey: claim.idempotencyKey,
      statusCallbackUrl: telephonyStatusCallbackUrl(config, provider),
      mediaFlowId: token,
      maxDurationSeconds: claim.maxDurationSeconds,
      record: true,
    });
    await db
      .update(providerSession)
      .set({ providerCallId: sql`case when ${providerSession.providerCallId} like 'pending:%' then ${started.providerCallId} else ${providerSession.providerCallId} end` })
      .where(eq(providerSession.connectionToken, token));
    await db
      .update(callAttempt)
      .set({
        state: sql`case when ${callAttempt.state} = 'RESERVED' then 'REQUESTED' else ${callAttempt.state} end`,
        providerCallId: sql`coalesce(${callAttempt.providerCallId}, ${started.providerCallId})`,
        startedAt: new Date(),
      })
      .where(eq(callAttempt.id, callId));
    await greeting;
    return 'placed';
  } catch (err) {
    await greeting;
    return startFailed(db, claim, err);
  }
}

async function startFailed(db: Db, claim: Claim, err: unknown): Promise<Placed> {
  const { callId, token, entryId, campaignId } = claim;
  const setup = isSetupError(err);
  const limited = isRateLimited(err) && claim.attemptNo < MAX_START_TRIES;
  if (setup || confirmedStartRejection(err)) await db.transaction((tx) => settleCallCredits(tx, callId, 0));
  await db
    .update(providerSession)
    .set({ reconciliationState: 'closed' })
    .where(eq(providerSession.connectionToken, token));
  await db
    .update(callAttempt)
    .set({
      state: setup || limited ? 'CANCELLED' : 'FAILED',
      failureReason: (err as Error).message.slice(0, 300),
      endedAt: new Date(),
    })
    .where(eq(callAttempt.id, callId));
  if (setup || limited) {
    // Nothing is wrong with this contact, so it goes back to the front of the queue.
    await db
      .update(campaignContact)
      .set({ status: 'PENDING', updatedAt: new Date() })
      .where(eq(campaignContact.id, entryId));
    if (setup)
      await pauseCampaign(db, campaignId, 'Calling is not set up for this country yet. Contact support, then resume.');
    return limited ? 'rate_limited' : 'failed';
  }
  await settleContact(db, callId);
  const recent = await db
    .select({ state: callAttempt.state, providerCallId: callAttempt.providerCallId })
    .from(callAttempt)
    .where(eq(callAttempt.campaignId, campaignId))
    .orderBy(desc(callAttempt.createdAt))
    .limit(FAILED_STARTS_BEFORE_PAUSE);
  if (
    recent.length === FAILED_STARTS_BEFORE_PAUSE &&
    recent.every((attempt) => attempt.state === 'FAILED' && !attempt.providerCallId)
  )
    await pauseCampaign(
      db,
      campaignId,
      `Calls are failing to start${startFailureReason(err) ? ` (${startFailureReason(err)})` : ''}. Fix this, then resume.`,
    );
  return 'failed';
}

async function placeAll(db: Db, config: Config, claims: Claim[]) {
  const started = new Map<string, number>();
  return Promise.all(
    claims.map(async (claim) => {
      const place = started.get(claim.provider) ?? 0;
      started.set(claim.provider, place + 1);
      if (place) await new Promise((resolve) => setTimeout(resolve, place * CALL_START_SPACING_MS));
      return placeCall(db, config, claim);
    }),
  );
}

/** Takes every free line, one contact per campaign in turn, so one long list cannot starve a short one. */
async function claimFreeLines(db: Db, config: Config, only: string | undefined, now: Date) {
  const since = liveSince(config, now);
  const running = await db
    .select({
      id: campaign.id,
      concurrency: campaign.concurrency,
      calls: sql<number>`(
        select count(*)::int from call_attempt live
        where live.campaign_id = campaign.id
          and live.state not in ('COMPLETED', 'FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED')
          and live.created_at > ${since.toISOString()}::timestamptz
      )`,
    })
    .from(campaign)
    .where(and(eq(campaign.status, 'RUNNING'), ...(only ? [eq(campaign.id, only)] : [])));
  let queue = running
    .filter((row) => row.calls < Math.min(row.concurrency, config.MAX_CONCURRENT_CALLS))
    .sort((a, b) => a.calls - b.calls);
  const claims: Claim[] = [];
  while (queue.length) {
    const stillClaiming: typeof queue = [];
    for (const row of queue) {
      const claim = await claimContact(db, config, row.id, now);
      if (!claim) continue;
      claims.push(claim);
      stillClaiming.push(row);
    }
    queue = stillClaiming;
  }
  for (const row of running) await completeIfDone(db, row.id);
  return claims;
}

/** Dials into every free line now. Costs one query when no line is free or nothing is running. */
export async function fillLines(
  db: Db,
  config: Config,
  { campaignId, now }: { campaignId?: string; now?: Date } = {},
) {
  for (let pass = 0; pass < MAX_FILL_PASSES; pass += 1) {
    const claims = await claimFreeLines(db, config, campaignId, now ?? new Date());
    if (!claims.length) return;
    const outcomes = await placeAll(db, config, claims);
    if (outcomes.every((outcome) => outcome === 'placed')) return;
    // A refused start frees its line at once, so go straight to the next contact.
    if (outcomes.includes('rate_limited'))
      await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_BACKOFF_MS));
  }
}

export async function tickCampaign(db: Db, config: Config, campaignId: string, _orgId: string, now = new Date()) {
  await fillLines(db, config, { campaignId, now });
}

function contactResult(call: Pick<Call, 'state' | 'outcome'>) {
  const outcome =
    call.outcome === 'OPT_OUT'
      ? 'opted_out'
      : call.outcome === 'VOICEMAIL'
        ? 'voicemail'
        : call.state === 'COMPLETED'
        ? 'reached'
        : call.state === 'NO_ANSWER'
          ? 'no_answer'
          : call.state === 'BUSY'
            ? 'busy'
            : 'failed';
  // A recording answering is not reaching the person, so the contact can be called again.
  const reached = call.state === 'COMPLETED' && outcome !== 'voicemail';
  return { status: reached ? 'COMPLETED' : 'FAILED', terminalOutcome: outcome };
}

/** Records how a finished call went on its contact. Runs for every end event, so the last one wins. */
export async function settleContact(db: DbOrTx, callId: string) {
  const [call] = await db.select().from(callAttempt).where(eq(callAttempt.id, callId));
  if (!call?.campaignContactId || !TERMINAL.includes(call.state)) return;
  await db
    .update(campaignContact)
    .set({ ...contactResult(call), updatedAt: new Date() })
    .where(
      and(
        eq(campaignContact.id, call.campaignContactId),
        eq(campaignContact.lastCallId, callId),
        notInArray(campaignContact.status, ['SKIPPED', 'SUPPRESSED']),
      ),
    );
}

/** A call just finished: close its contact, then give the free line to the next one straight away. */
export async function handleCallEnded(db: Db, config: Config, callId: string) {
  await settleContact(db, callId);
  const [call] = await db
    .select({ state: callAttempt.state, campaignId: callAttempt.campaignId })
    .from(callAttempt)
    .where(eq(callAttempt.id, callId));
  if (!call || !TERMINAL.includes(call.state)) return;
  await fillLines(db, config);
  if (call.campaignId) await completeIfDone(db, call.campaignId);
}

/** For webhooks: they must answer the carrier quickly, so the next call is placed behind the response. */
export function afterCallEnded(db: Db, config: Config, callId: string) {
  background(() => handleCallEnded(db, config, callId), 'call_ended');
}

/** The call may have ended without a callback ever reaching us. Ask the carrier, so the line is not lost. */
async function reconcileStuckCalls(db: Db, config: Config, campaignId: string | undefined, now: Date) {
  const stuck = await db
    .select()
    .from(callAttempt)
    .where(
      and(
        notInArray(callAttempt.state, TERMINAL),
        lte(callAttempt.createdAt, new Date(now.getTime() - UNANSWERED_DEADLINE_MS)),
        campaignId ? eq(callAttempt.campaignId, campaignId) : isNotNull(callAttempt.campaignId),
      ),
    )
    .limit(20);
  for (const call of stuck) {
    const answered = ANSWERED.includes(call.state);
    const age = now.getTime() - call.createdAt.getTime();
    if (answered && age < config.MAX_CALL_DURATION_SECONDS * 1000 + ANSWERED_GRACE_MS) continue;
    let state: string | null = 'FAILED';
    let durationSeconds: number | undefined;
    if (call.provider && call.providerCallId) {
      try {
        const snapshot = await createTelephony(config, call.provider).getCall(call.providerCallId);
        const mapped = mapProviderStatus(snapshot.status);
        state = mapped && TERMINAL.includes(mapped) ? mapped : null;
        durationSeconds = snapshot.durationSeconds;
      } catch (err) {
        console.warn('call_reconcile_failed', call.id, (err as Error).message);
      }
    }
    // The carrier says it is still going. Past the longest a call can run, that answer cannot be right.
    if (!state && call.createdAt > liveSince(config, now)) continue;
    // It ended without ever being answered, so nobody was reached.
    if (state === 'COMPLETED' && !answered && !durationSeconds) state = 'NO_ANSWER';
    state ??= 'FAILED';
    await db.transaction(async (tx) => {
      await tx
        .update(callAttempt)
        .set({
          state,
          endedAt: now,
          ...(Number.isSafeInteger(durationSeconds) ? { durationSeconds } : {}),
          ...(state === 'FAILED' ? { failureReason: 'No final status was received for this call.' } : {}),
        })
        .where(and(eq(callAttempt.id, call.id), notInArray(callAttempt.state, TERMINAL)));
      await tx
        .update(providerSession)
        .set({ reconciliationState: 'closed' })
        .where(eq(providerSession.callId, call.id));
      if (Number.isSafeInteger(durationSeconds) && durationSeconds! >= 0)
        await settleCallCredits(tx, call.id, durationSeconds!);
    });
    await settleContact(db, call.id);
  }
}

/** Contacts left in progress after their call ended, because the process died before closing them. */
async function closeOrphanedContacts(db: Db, campaignId: string | undefined) {
  const orphans = await db
    .select({ callId: callAttempt.id })
    .from(campaignContact)
    .innerJoin(callAttempt, eq(callAttempt.id, campaignContact.lastCallId))
    .innerJoin(campaign, eq(campaign.id, campaignContact.campaignId))
    .where(
      and(
        eq(campaignContact.status, 'IN_PROGRESS'),
        inArray(callAttempt.state, TERMINAL),
        inArray(campaign.status, ['RUNNING', 'PAUSED']),
        ...(campaignId ? [eq(campaignContact.campaignId, campaignId)] : []),
      ),
    )
    .limit(50);
  for (const { callId } of orphans) await settleContact(db, callId);
}

/**
 * Catches anything the call-by-call chain missed: a lost callback, a contact whose calling hours
 * just opened, a call never analysed. Everything here is idempotent and bounded, so it is safe to run often.
 */
export async function campaignHeartbeat(
  db: Db,
  config: Config,
  { campaignId, now = new Date() }: { campaignId?: string; now?: Date } = {},
) {
  await reconcileStuckCalls(db, config, campaignId, now);
  await closeOrphanedContacts(db, campaignId);
  await fillLines(db, config, { campaignId, now });
  const open = await db
    .select({ id: campaign.id })
    .from(campaign)
    .where(and(inArray(campaign.status, ['RUNNING', 'PAUSED']), ...(campaignId ? [eq(campaign.id, campaignId)] : [])));
  for (const row of open) await completeIfDone(db, row.id);
  const waiting = await callsAwaitingAnalysis(db, { limit: 5, settledFor: ANALYSIS_SETTLE_MS, now, campaignId });
  await Promise.allSettled(waiting.map((callId) => analyzeCall(db, callId)));
  return { campaigns: open.length, analysed: waiting.length };
}

const lastCatchUp = new Map<string, number>();
const CATCH_UP_EVERY_MS = 20_000;

/** Someone watching a campaign also keeps it moving, even where no scheduler runs often enough. */
export function catchUpWhileWatched(db: Db, config: Config, campaignId: string) {
  const at = Date.now();
  if (at - (lastCatchUp.get(campaignId) ?? 0) < CATCH_UP_EVERY_MS) return;
  lastCatchUp.set(campaignId, at);
  if (lastCatchUp.size > 1000) lastCatchUp.clear();
  background(() => campaignHeartbeat(db, config, { campaignId }), 'campaign_catch_up');
}
