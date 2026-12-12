import { and, desc, eq, gte, lte, ne, sql } from 'drizzle-orm';
import { createId, CUSTOMER_FEEDBACK_GOAL, type GoalSchema } from '@voice/contracts';
import {
  callAttempt,
  callDialogueState,
  callTurn,
  campaignContact,
  eventOutbox,
  extractionEvidence,
  feedbackFieldResult,
  feedbackResult,
  loadCallGoal,
  qualityScore,
  reviewTask,
  type createDb,
} from '@voice/database';
import {
  GOAL_ACHIEVED_FIELD,
  evaluateSuccess,
  liveValuesFromDialogueState,
  mergeExtraction,
  summarizeReviewFlags,
} from '@voice/domain';
import { extractFromTurns, extractWithLlm } from './extract.js';
import { summarizeCall } from './summary.js';

type Db = ReturnType<typeof createDb>['db'];

export function percentile(values: number[], quantile: number): number | undefined {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return undefined;
  const rank = Math.max(0, Math.ceil(quantile * sorted.length) - 1);
  const value = sorted[rank];
  return value === undefined ? undefined : Math.round(value);
}

export function summarizeVoiceLatency(
  turns: Array<{ latencyJson?: Record<string, unknown> | null }>,
): Record<string, number> {
  const measurements = new Map<string, number[]>();
  for (const turn of turns) {
    for (const [key, value] of Object.entries(turn.latencyJson ?? {})) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
      const values = measurements.get(key) ?? [];
      values.push(value);
      measurements.set(key, values);
    }
  }
  const summary: Record<string, number> = {};
  for (const [key, values] of measurements) {
    const p50 = percentile(values, 0.5);
    const p95 = percentile(values, 0.95);
    if (p50 !== undefined) summary[`${key}_p50`] = p50;
    if (p95 !== undefined) summary[`${key}_p95`] = p95;
  }
  return summary;
}

/** Used only when the model is unavailable: the answers, in words a person can read. */
function fallbackSummary(schema: GoalSchema, answers: Array<{ field_id: string; value?: unknown }>) {
  return answers
    .map((answer) => {
      const label = schema.fields.find((field) => field.id === answer.field_id)?.label ?? answer.field_id;
      const value = typeof answer.value === 'boolean' ? (answer.value ? 'Yes' : 'No') : String(answer.value);
      return `${label}: ${value}`;
    })
    .join('. ');
}

async function hasResult(db: Db, callId: string) {
  const [row] = await db
    .select({ id: feedbackResult.id })
    .from(feedbackResult)
    .where(eq(feedbackResult.callId, callId))
    .limit(1);
  return Boolean(row);
}

/** Turns a finished call into answers, a summary and any review flags. Safe to call more than once. */
export async function analyzeCall(db: Db, callId: string): Promise<boolean> {
  const [call] = await db.select().from(callAttempt).where(eq(callAttempt.id, callId));
  if (!call || call.state !== 'COMPLETED' || (await hasResult(db, callId))) return false;
  const turns = (await db.select().from(callTurn).where(eq(callTurn.callId, callId))).sort(
    (a, b) => a.sequenceNo - b.sequenceNo,
  );
  const { goal } = await loadCallGoal(db, call);
  const schema = (goal as GoalSchema | undefined) ?? CUSTOMER_FEEDBACK_GOAL;
  const [dialogue] = await db
    .select()
    .from(callDialogueState)
    .where(eq(callDialogueState.callId, callId));
  const transcript = turns.map((t) => `${t.speaker}: ${t.verbatimText ?? ''}`);
  // A recording answered, so nobody gave any answers: the greeting would only be misread as one.
  const voicemail = call.outcome === 'VOICEMAIL';
  // The model calls take seconds, so they happen before any transaction holds a database connection.
  const [llm, callSummary] = await Promise.all([
    voicemail ? [] : extractWithLlm(schema, transcript),
    summarizeCall(transcript),
  ]);
  // The keyword reading is only for when the model could not be asked; "nothing found" is an answer.
  const extracted = llm
    ? llm
    : extractFromTurns(turns.filter((t) => t.speaker === 'caller').map((t) => t.verbatimText ?? ''));
  const merged = mergeExtraction({
    schema,
    live: voicemail ? {} : liveValuesFromDialogueState(dialogue?.stateJson),
    extracted,
    turns: turns.map((t) => ({
      id: t.id,
      speaker: t.speaker,
      text: t.verbatimText ?? '',
      startMs: t.startMs,
      endMs: t.endMs,
    })),
  });
  const flagged = merged.reviewFields.length > 0;
  const usable = !flagged && merged.accepted.length > 0;
  const goalAchieved = voicemail
    ? undefined
    : evaluateSuccess(
        schema.agent_spec?.success_rule,
        Object.fromEntries(merged.accepted.map((field) => [field.field_id, field.value])),
      );
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${callId}))`);
    const [existing] = await tx
      .select({ id: feedbackResult.id })
      .from(feedbackResult)
      .where(eq(feedbackResult.callId, callId));
    if (existing) return false;
    const fbId = createId('fbr');
    await tx.insert(feedbackResult).values({
      id: fbId,
      callId,
      organisationId: call.organisationId,
      schemaVersion: schema.schema_version,
      status: usable ? 'COMPLETE' : flagged ? 'PARTIAL' : 'UNANALYZED',
      usable,
      summary:
        callSummary?.summary ?? fallbackSummary(schema, merged.accepted),
      sentiment: callSummary?.sentiment ?? 'unknown',
      topicsJson: callSummary?.topics ?? [],
      reviewerStatus: flagged ? 'queued' : 'none',
    });
    const fieldRows: (typeof feedbackFieldResult.$inferInsert)[] = [];
    const evidenceRows: (typeof extractionEvidence.$inferInsert)[] = [];
    for (const field of merged.accepted) {
      const frId = createId('ffr');
      fieldRows.push({
        id: frId,
        feedbackResultId: fbId,
        organisationId: call.organisationId,
        fieldId: field.field_id,
        valueJson: field.value as object,
        confidence: field.confidence,
        confirmationStatus: field.status,
        modelVersion: 'extract-v1',
      });
      if (field.verbatim_quote) {
        const evidence = merged.evidenceByField[field.field_id];
        evidenceRows.push({
          id: createId('eve'),
          fieldResultId: frId,
          organisationId: call.organisationId,
          turnId: evidence?.id ?? null,
          audioStartMs: evidence?.startMs ?? null,
          audioEndMs: evidence?.endMs ?? null,
          verbatimQuote: field.verbatim_quote,
        });
      }
    }
    if (goalAchieved !== undefined) {
      fieldRows.push({
        id: createId('ffr'),
        feedbackResultId: fbId,
        organisationId: call.organisationId,
        fieldId: GOAL_ACHIEVED_FIELD,
        valueJson: goalAchieved as unknown as object,
        confidence: 1,
        confirmationStatus: 'derived',
        modelVersion: 'success-rule-v1',
      });
    }
    if (fieldRows.length) await tx.insert(feedbackFieldResult).values(fieldRows);
    if (evidenceRows.length) await tx.insert(extractionEvidence).values(evidenceRows);
    const headline = summarizeReviewFlags(merged.reviewFields);
    if (headline) {
      await tx.insert(reviewTask).values({
        id: createId('rvt'),
        organisationId: call.organisationId,
        callId,
        reason: headline.reason,
        priority: headline.priority,
        status: 'open',
        fieldIdsJson: merged.reviewFields.map((f) => f.fieldId),
        reasonsJson: Object.fromEntries(merged.reviewFields.map((f) => [f.fieldId, f.reason])),
      });
    }
    await tx.insert(qualityScore).values({
      id: createId('qsc'),
      callId,
      organisationId: call.organisationId,
      latencyJson: summarizeVoiceLatency(turns),
      overallStatus: usable ? 'ok' : 'review',
    });
    await tx.insert(eventOutbox).values({
      eventId: createId('evt'),
      organisationId: call.organisationId,
      eventType: 'call.analyzed',
      payloadJson: { callId, ...(goalAchieved !== undefined ? { goalAchieved } : {}) },
      aggregateRefsJson: { call_id: callId },
      sequenceNo: 0,
    });
    // Tells the live results view this contact's row changed.
    if (call.campaignContactId)
      await tx
        .update(campaignContact)
        .set({ updatedAt: new Date() })
        .where(eq(campaignContact.id, call.campaignContactId));
    return true;
  });
}

const ANALYSIS_WINDOW_MS = 7 * 86_400_000;
const finishedAt = sql`coalesce(${callAttempt.endedAt}, ${callAttempt.createdAt})`;

/**
 * Finished calls still missing a result, newest first. Bounded so a backlog cannot pile up
 * model calls or scan the whole call history.
 */
export async function callsAwaitingAnalysis(
  db: Db,
  { limit, settledFor = 0, now = new Date(), campaignId }: { limit: number; settledFor?: number; now?: Date; campaignId?: string },
): Promise<string[]> {
  const rows = await db
    .select({ id: callAttempt.id })
    .from(callAttempt)
    .where(
      and(
        eq(callAttempt.state, 'COMPLETED'),
        ne(callAttempt.direction, 'BROWSER_TEST'),
        gte(finishedAt, new Date(now.getTime() - ANALYSIS_WINDOW_MS).toISOString()),
        lte(finishedAt, new Date(now.getTime() - settledFor).toISOString()),
        sql`not exists (select 1 from feedback_result f where f.call_id = ${callAttempt.id})`,
        ...(campaignId ? [eq(callAttempt.campaignId, campaignId)] : []),
      ),
    )
    .orderBy(desc(finishedAt))
    .limit(limit);
  return rows.map((row) => row.id);
}
