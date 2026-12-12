import { and, asc, eq, gte, inArray } from 'drizzle-orm';
import { TERMINAL_CALL_STATES, type GoalSchema } from '@voice/contracts';
import {
  agentVersion,
  callAttempt,
  campaign,
  campaignContact,
  contact,
  contactList,
  contactListMember,
  decryptString,
  feedbackFieldResult,
  feedbackResult,
  reviewTask,
  type createDb,
} from '@voice/database';
import { GOAL_ACHIEVED_FIELD } from '@voice/domain';
import type { Config } from './config.js';
import { TtlCache } from './call-context.js';

type Db = ReturnType<typeof createDb>['db'];

export const RESULT_LABELS = {
  reached: 'Reached',
  no_answer: 'No answer',
  busy: 'Busy',
  voicemail: 'Voicemail',
  failed: 'Failed',
  opted_out: 'User denied calling',
  in_progress: 'In progress',
  not_called: 'Not called yet',
  skipped: 'Skipped',
} as const;
export type ResultKey = keyof typeof RESULT_LABELS;

export type ResultField = { id: string; label: string; type: string; options?: string[] };
export type ResultRow = {
  contactId: string;
  name: string;
  phone: string;
  details: Record<string, string>;
  result: ResultKey;
  goalAchieved: boolean | null;
  attempts: number;
  lastCallId: string | null;
  lastCalledAt: string | null;
  durationSeconds: number | null;
  answers: Record<string, string>;
  summary: string;
  sentiment: string;
  flags: string[];
  /** The summary and answers have been worked out; a reached row without this is still being analysed. */
  analyzed: boolean;
};
export type ResultFilters = { result?: string; flagged?: string; goal?: string; q?: string; answers?: Record<string, string> };

const REVIEW_FLAGS: Record<string, string> = {
  LOW_EXTRACTION_CONFIDENCE: 'Unclear answer',
  CRITICAL_VALUE_CONTRADICTION: 'Answers contradict',
  MISSING_EVIDENCE: 'Answer not confirmed',
  LOW_STT_CONFIDENCE: 'Hard to hear',
  LANGUAGE_MISMATCH: 'Language mismatch',
  POLICY_OR_OPT_OUT_UNCERTAIN: 'May want no more calls',
  UNUSUALLY_SHORT_CALL: 'Very short call',
  REVIEWER_SAMPLE: 'Picked for review',
  PROVIDER_QUALITY_ANOMALY: 'Poor line quality',
};

function resultFor(status: string, attempt: typeof callAttempt.$inferSelect | undefined): ResultKey {
  if (status === 'SUPPRESSED') return 'opted_out';
  if (status === 'SKIPPED') return 'skipped';
  if (!attempt) return 'not_called';
  if (attempt.outcome === 'OPT_OUT') return 'opted_out';
  if (attempt.outcome === 'VOICEMAIL') return 'voicemail';
  if (!(TERMINAL_CALL_STATES as string[]).includes(attempt.state)) return 'in_progress';
  if (attempt.state === 'COMPLETED') return 'reached';
  if (attempt.state === 'NO_ANSWER') return 'no_answer';
  if (attempt.state === 'BUSY') return 'busy';
  return 'failed';
}

export function answerText(value: unknown): string {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(answerText).join(', ');
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

async function chunked<T>(ids: string[], load: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 1000) out.push(...(await load(ids.slice(i, i + 1000))));
  return out;
}

// Published agent versions never change, so their result columns can be kept per instance.
const fieldsByVersion = new TtlCache<ResultField[]>(60 * 60_000, 500);

async function resultFields(db: Db, row: typeof campaign.$inferSelect): Promise<ResultField[]> {
  if (!row.agentVersionId) return [];
  const cached = fieldsByVersion.get(row.agentVersionId);
  if (cached) return cached;
  const [version] = await db
    .select({ goalSchemaJson: agentVersion.goalSchemaJson })
    .from(agentVersion)
    .where(eq(agentVersion.id, row.agentVersionId));
  if (!version) return [];
  const goal = version.goalSchemaJson as GoalSchema | undefined;
  const fields = (goal?.fields ?? [])
    .filter((field) => field.id !== GOAL_ACHIEVED_FIELD)
    .map((field) => ({ id: field.id, label: field.label, type: field.type, options: field.options }));
  fieldsByVersion.set(row.agentVersionId, fields);
  return fields;
}

/** One sheet row per contact, in list order. Pass changedSince to load just the rows that moved. */
export async function campaignRows(
  db: Db,
  config: Config,
  row: typeof campaign.$inferSelect,
  { changedSince, fields }: { changedSince?: Date; fields?: ResultField[] } = {},
): Promise<ResultRow[]> {
  const orgId = row.organisationId;
  const members = await db
    .select()
    .from(campaignContact)
    .where(
      and(
        eq(campaignContact.campaignId, row.id),
        eq(campaignContact.organisationId, orgId),
        ...(changedSince ? [gte(campaignContact.updatedAt, changedSince)] : []),
      ),
    )
    .orderBy(asc(campaignContact.position), asc(campaignContact.id));
  if (!members.length) return [];
  const columns = fields ?? (await resultFields(db, row));
  const contactIds = members.map((m) => m.contactId);
  const contacts = await chunked(contactIds, (part) =>
    db.select().from(contact).where(and(eq(contact.organisationId, orgId), inArray(contact.id, part))),
  );
  const listRows = row.contactListId
    ? await chunked(contactIds, (part) =>
        db
          .select()
          .from(contactListMember)
          .where(
            and(eq(contactListMember.contactListId, row.contactListId!), inArray(contactListMember.contactId, part)),
          ),
      )
    : [];
  const attempts = changedSince
    ? await chunked(members.map((m) => m.id), (part) =>
        db
          .select()
          .from(callAttempt)
          .where(and(eq(callAttempt.organisationId, orgId), inArray(callAttempt.campaignContactId, part))),
      )
    : await db
        .select()
        .from(callAttempt)
        .where(and(eq(callAttempt.campaignId, row.id), eq(callAttempt.organisationId, orgId)));
  const latestAttempt = new Map<string, typeof callAttempt.$inferSelect>();
  for (const attempt of attempts) {
    const key = attempt.campaignContactId ?? '';
    const current = latestAttempt.get(key);
    if (!current || attempt.attemptNo > current.attemptNo || attempt.createdAt > current.createdAt)
      latestAttempt.set(key, attempt);
  }
  const callIds = [...latestAttempt.values()].map((a) => a.id);
  const [feedback, reviews] = await Promise.all([
    chunked(callIds, (part) =>
      db.select().from(feedbackResult).where(and(eq(feedbackResult.organisationId, orgId), inArray(feedbackResult.callId, part))),
    ),
    chunked(callIds, (part) =>
      db
        .select()
        .from(reviewTask)
        .where(and(eq(reviewTask.organisationId, orgId), eq(reviewTask.status, 'open'), inArray(reviewTask.callId, part))),
    ),
  ]);
  const fieldRows = await chunked(
    feedback.map((f) => f.id),
    (part) =>
      db
        .select()
        .from(feedbackFieldResult)
        .where(and(eq(feedbackFieldResult.organisationId, orgId), inArray(feedbackFieldResult.feedbackResultId, part))),
  );

  const contactById = new Map(contacts.map((c) => [c.id, c]));
  const rowDataById = new Map(listRows.map((m) => [m.contactId, (m.rowDataJson ?? {}) as Record<string, unknown>]));
  const feedbackByCall = new Map(feedback.map((f) => [f.callId, f]));
  const reviewByCall = new Map(reviews.map((r) => [r.callId, r]));
  const fieldsByFeedback = new Map<string, Record<string, unknown>>();
  for (const f of fieldRows) {
    const values = fieldsByFeedback.get(f.feedbackResultId) ?? {};
    values[f.fieldId] = f.valueJson;
    fieldsByFeedback.set(f.feedbackResultId, values);
  }

  return members.map((member) => {
    const person = contactById.get(member.contactId);
    const attempt = latestAttempt.get(member.id);
    const result = attempt ? feedbackByCall.get(attempt.id) : undefined;
    const values = result ? (fieldsByFeedback.get(result.id) ?? {}) : {};
    const goalValue = values[GOAL_ACHIEVED_FIELD];
    const outcome = resultFor(member.status, attempt);
    const review = attempt ? reviewByCall.get(attempt.id) : undefined;
    let phone = '';
    try {
      phone = person ? decryptString(person.phoneE164Encrypted, config.ENCRYPTION_MASTER_KEY) : '';
    } catch {
      phone = '';
    }
    return {
      contactId: member.contactId,
      name: person?.name ?? '',
      phone,
      details: Object.fromEntries(
        Object.entries(rowDataById.get(member.contactId) ?? person?.customFieldsJson ?? {}).map(([k, v]) => [k, answerText(v)]),
      ),
      result: outcome,
      goalAchieved: typeof goalValue === 'boolean' ? goalValue : null,
      attempts: member.attemptCount,
      lastCallId: attempt?.id ?? null,
      lastCalledAt: (attempt?.startedAt ?? attempt?.createdAt)?.toISOString() ?? null,
      durationSeconds: attempt?.durationSeconds ?? null,
      answers: Object.fromEntries(columns.map((field) => [field.id, answerText(values[field.id])])),
      summary: result?.summary ?? '',
      sentiment: result?.sentiment && result.sentiment !== 'unknown' ? result.sentiment : '',
      flags: [
        ...(outcome === 'opted_out' ? ['Denied calling'] : []),
        ...(result?.sentiment === 'negative' ? ['Unhappy caller'] : []),
        ...(review ? [REVIEW_FLAGS[review.reason] ?? 'Needs review'] : []),
      ],
      analyzed: Boolean(result),
    };
  });
}

export async function campaignResults(db: Db, config: Config, orgId: string, campaignId: string) {
  const [row] = await db
    .select()
    .from(campaign)
    .where(and(eq(campaign.id, campaignId), eq(campaign.organisationId, orgId)));
  if (!row) return null;
  const fields = await resultFields(db, row);
  const [list] = row.contactListId
    ? await db.select().from(contactList).where(eq(contactList.id, row.contactListId))
    : [];
  const rows = await campaignRows(db, config, row, { fields });
  return {
    campaign: { id: row.id, name: row.name },
    fields,
    columns: ((list?.columnsJson ?? []) as string[]).filter((c) => rows.some((r) => c in r.details)),
    rows,
    summary: summarize(rows, fields),
  };
}

export function summarize(rows: ResultRow[], fields: ResultField[]) {
  const byResult = Object.fromEntries(
    (Object.keys(RESULT_LABELS) as ResultKey[]).map((key) => [key, rows.filter((r) => r.result === key).length]),
  ) as Record<ResultKey, number>;
  const reached = rows.filter((r) => r.result === 'reached');
  const goalKnown = reached.filter((r) => r.goalAchieved !== null);
  return {
    total: rows.length,
    byResult,
    reachRate: rows.length ? reached.length / rows.length : 0,
    goalAchieved: goalKnown.filter((r) => r.goalAchieved).length,
    goalMeasured: goalKnown.length,
    fields: fields.map((field) => {
      const answered = rows.map((r) => r.answers[field.id] ?? '').filter(Boolean);
      const counts: Record<string, number> = {};
      for (const value of answered) {
        // Choice-style answers are tallied; free text only counts as "answered".
        if (['free_text', 'short_text', 'date'].includes(field.type)) continue;
        for (const part of field.type === 'multiple_choice' ? value.split(', ') : [value])
          counts[part] = (counts[part] ?? 0) + 1;
      }
      const numbers = answered.map(Number).filter((n) => Number.isFinite(n));
      return {
        id: field.id,
        label: field.label,
        type: field.type,
        answered: answered.length,
        counts,
        average:
          ['rating', 'number'].includes(field.type) && numbers.length
            ? numbers.reduce((a, b) => a + b, 0) / numbers.length
            : null,
      };
    }),
  };
}

export function filterRows(rows: ResultRow[], filters: ResultFilters): ResultRow[] {
  const q = filters.q?.trim().toLowerCase();
  return rows.filter(
    (r) =>
      (!filters.result ||
        r.result === filters.result ||
        (filters.result === 'not_reached' && ['no_answer', 'busy', 'voicemail', 'failed'].includes(r.result))) &&
      (!filters.flagged || r.flags.length > 0) &&
      (!filters.goal ||
        (filters.goal === 'yes' ? r.goalAchieved === true : filters.goal === 'no' ? r.goalAchieved === false : true)) &&
      Object.entries(filters.answers ?? {}).every(
        ([fieldId, value]) => !value || (r.answers[fieldId] ?? '').split(', ').includes(value) || r.answers[fieldId] === value,
      ) &&
      (!q ||
        [r.name, r.phone, r.summary, ...r.flags, ...Object.values(r.details), ...Object.values(r.answers)]
          .join(' ')
          .toLowerCase()
          .includes(q)),
  );
}

/** Sheet layout: the customer's own columns first, then the call result, then one column per answer. */
export function resultSheet(data: NonNullable<Awaited<ReturnType<typeof campaignResults>>>, rows: ResultRow[]) {
  const header = [
    'Name',
    'Phone',
    ...data.columns,
    'Result',
    'Goal achieved',
    'Flags',
    'Attempts',
    'Last called (UTC)',
    'Duration (s)',
    ...data.fields.map((f) => f.label),
    'Summary',
    'Sentiment',
  ];
  const body = rows.map((r) => [
    r.name,
    r.phone,
    ...data.columns.map((c) => r.details[c] ?? ''),
    RESULT_LABELS[r.result],
    r.goalAchieved === null ? '' : r.goalAchieved ? 'Yes' : 'No',
    r.flags.join('; '),
    String(r.attempts),
    r.lastCalledAt ? r.lastCalledAt.replace('T', ' ').slice(0, 19) : '',
    r.durationSeconds == null ? '' : String(r.durationSeconds),
    ...data.fields.map((f) => r.answers[f.id] ?? ''),
    r.summary,
    r.sentiment,
  ]);
  return [header, ...body];
}
