import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import {
  callAttempt,
  callDialogueState,
  callTurn,
  createDb,
  extractionEvidence,
  feedbackFieldResult,
  feedbackResult,
  providerSession,
  recording,
  reviewTask,
} from '@voice/database';

// Keep post-call extraction on the offline heuristic even if a developer .env enables a live LLM.
process.env.LLM_PROVIDER = 'fake';
const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const dir = dirname(fileURLToPath(import.meta.url));

let conn: ReturnType<typeof createDb> | undefined;
let processJobs: (() => Promise<void>) | undefined;

beforeAll(async () => {
  if (!url) return;
  try {
    const sql = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
    const drizzleDir = join(dir, '../../../packages/database/drizzle');
    for (const name of readdirSync(drizzleDir)
      .filter((n) => n.endsWith('.sql'))
      .sort()) {
      await sql.unsafe(readFileSync(join(drizzleDir, name), 'utf8'));
    }
    await sql.end({ timeout: 5 });
    process.env.DATABASE_URL = url;
    processJobs = (await import('./index.js')).processJobs;
    conn = createDb(url);
  } catch (err) {
    console.warn('worker pipeline tests skipped: Postgres unavailable', err);
  }
}, 60_000);

afterAll(async () => {
  await conn?.client.end({ timeout: 5 });
});

describe('post-call pipeline (postgres)', () => {
  it('uses the call schema, keeps live-confirmed answers, links evidence turns, and flags per field', async ({
    skip,
  }) => {
    if (!conn || !processJobs) skip();
    const db = conn!.db;
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const org = `org_pipe_${suffix}`;

    // Call 1: draft agent with its own fields; the rating was confirmed live, the other was never answered.
    const custom = `call_custom_${suffix}`;
    await db
      .insert(callAttempt)
      .values({ id: custom, organisationId: org, idempotencyKey: custom, state: 'COMPLETED' });
    await db.insert(providerSession).values({
      id: `ps_${suffix}`,
      callId: custom,
      organisationId: org,
      provider: 'browser',
      providerCallId: custom,
      rawConfigJson: {
        goal: {
          schema_version: 1,
          goal_type: 'customer_feedback',
          completion_rule: 'all_required_or_explicitly_skipped',
          max_turns: 18,
          max_duration_seconds: 300,
          fields: [
            {
              id: 'delivery_rating',
              label: 'Delivery rating',
              type: 'rating',
              required: true,
              confirmation: 'always',
              max_attempts: 2,
            },
            {
              id: 'would_recommend',
              label: 'Would recommend',
              type: 'boolean',
              required: true,
              confirmation: 'on_low_confidence',
              max_attempts: 2,
            },
          ],
        },
      },
    });
    await db.insert(callTurn).values([
      {
        id: `trn_c1_${suffix}`,
        callId: custom,
        organisationId: org,
        sequenceNo: 1,
        speaker: 'agent',
        verbatimText: 'How was the delivery, one to five?',
      },
      {
        id: `trn_c2_${suffix}`,
        callId: custom,
        organisationId: org,
        sequenceNo: 2,
        speaker: 'caller',
        verbatimText: 'char de dunga',
      },
    ]);
    await db.insert(callDialogueState).values({
      callId: custom,
      organisationId: org,
      stateJson: {
        fieldStates: {
          delivery_rating: {
            status: 'CONFIRMED',
            value: 4,
            confidence: 0.9,
            attempts: 1,
            confirmed: true,
          },
        },
      },
    });

    // Call 2: no agent config, so the default feedback schema applies; quotes must map to caller turns.
    const standard = `call_std_${suffix}`;
    await db
      .insert(callAttempt)
      .values({ id: standard, organisationId: org, idempotencyKey: standard, state: 'COMPLETED' });
    await db.insert(callTurn).values([
      // Inserted out of order on purpose: the worker must sort by sequence number.
      {
        id: `trn_s4_${suffix}`,
        callId: standard,
        organisationId: org,
        sequenceNo: 4,
        speaker: 'caller',
        verbatimText: 'Nahi, issue not resolved',
        startMs: 9000,
        endMs: 11000,
      },
      {
        id: `trn_s1_${suffix}`,
        callId: standard,
        organisationId: org,
        sequenceNo: 1,
        speaker: 'agent',
        verbatimText: 'On a scale of one to five?',
      },
      {
        id: `trn_s2_${suffix}`,
        callId: standard,
        organisationId: org,
        sequenceNo: 2,
        speaker: 'caller',
        verbatimText: 'Haan, four is right',
        startMs: 3000,
        endMs: 5000,
      },
      {
        id: `trn_s3_${suffix}`,
        callId: standard,
        organisationId: org,
        sequenceNo: 3,
        speaker: 'agent',
        verbatimText: 'Was the issue resolved?',
      },
    ]);

    await processJobs!();
    expect(await db.select().from(recording).where(eq(recording.callId, custom))).toHaveLength(0);

    const [fbCustom] = await db
      .select()
      .from(feedbackResult)
      .where(eq(feedbackResult.callId, custom));
    const customFields = await db
      .select()
      .from(feedbackFieldResult)
      .where(eq(feedbackFieldResult.feedbackResultId, fbCustom!.id));
    expect(customFields.map((f) => [f.fieldId, f.valueJson, f.confirmationStatus])).toEqual([
      ['delivery_rating', 4, 'confirmed'],
    ]);
    const [customTask] = await db.select().from(reviewTask).where(eq(reviewTask.callId, custom));
    expect(customTask).toMatchObject({
      reason: 'MISSING_EVIDENCE',
      priority: 80,
      fieldIdsJson: ['would_recommend'],
      reasonsJson: { would_recommend: 'MISSING_EVIDENCE' },
    });

    const [fbStd] = await db
      .select()
      .from(feedbackResult)
      .where(eq(feedbackResult.callId, standard));
    const stdFields = await db
      .select()
      .from(feedbackFieldResult)
      .where(eq(feedbackFieldResult.feedbackResultId, fbStd!.id));
    const sat = stdFields.find((f) => f.fieldId === 'satisfaction');
    expect(sat?.valueJson).toBe(4);
    const [satEvidence] = await db
      .select()
      .from(extractionEvidence)
      .where(eq(extractionEvidence.fieldResultId, sat!.id));
    expect(satEvidence).toMatchObject({
      turnId: `trn_s2_${suffix}`,
      audioStartMs: 3000,
      audioEndMs: 5000,
    });
    const resolved = stdFields.find((f) => f.fieldId === 'issue_resolved');
    expect(resolved?.valueJson).toBe(false);
    const [resolvedEvidence] = await db
      .select()
      .from(extractionEvidence)
      .where(eq(extractionEvidence.fieldResultId, resolved!.id));
    expect(resolvedEvidence?.turnId).toBe(`trn_s4_${suffix}`);
  });
});
