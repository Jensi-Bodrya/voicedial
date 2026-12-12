import { type FastifyRequest } from 'fastify';
import { eq, and, desc, inArray } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import {
  callAttempt,
  callTurn,
  feedbackResult,
  feedbackFieldResult,
  extractionEvidence,
  reviewTask,
  reviewEvent,
  evaluationDatasetItem,
  loadCallGoal,
} from '@voice/database';
import { validateFieldValue } from '@voice/domain';
import { CUSTOMER_FEEDBACK_GOAL, type GoalSchema } from '@voice/contracts';
import type { RouteContext } from '../create-app.js';
import { type Auth, keysetBefore, mustAuth, readPage, toPage } from './shared.js';

export function registerReviewRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { audit, db, guard, outbox } = ctx;
  app.get('/api/v1/review-tasks', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const page = readPage(req.query, reply);
    if (!page) return reply;
    const { status } = (req.query ?? {}) as { status?: string };
    const rows = await db
      .select()
      .from(reviewTask)
      .where(
        and(
          eq(reviewTask.organisationId, auth.organisationId),
          status ? eq(reviewTask.status, status) : undefined,
          keysetBefore(reviewTask.priority, reviewTask.id, page.cursor),
        ),
      )
      .orderBy(desc(reviewTask.priority), desc(reviewTask.id))
      .limit(page.limit + 1);
    const { items, nextCursor } = toPage(rows, page.limit, (r) => r.priority);
    return { tasks: items, nextCursor };
  });

  app.post('/api/v1/review-tasks/:id/claim', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'reviewCalls');
    const { id } = req.params as { id: string };
    const [task] = await db
      .select()
      .from(reviewTask)
      .where(and(eq(reviewTask.id, id), eq(reviewTask.organisationId, auth.organisationId)));
    if (!task) return reply.code(404).send({ error: 'not_found' });
    await db
      .update(reviewTask)
      .set({ status: 'claimed', assignee: auth.userId })
      .where(eq(reviewTask.id, id));
    return { ok: true };
  });

  app.post('/api/v1/review-tasks/:id/complete', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'reviewCalls');
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as {
      corrections?: Array<{
        fieldId?: string;
        decision?: 'accept' | 'correct';
        correctedValue?: unknown;
        notes?: string;
      }>;
    };
    const corrections = Array.isArray(b.corrections) ? b.corrections : [];
    if (!corrections.length) return reply.code(400).send({ error: 'corrections_required' });
    const [task] = await db
      .select()
      .from(reviewTask)
      .where(and(eq(reviewTask.id, id), eq(reviewTask.organisationId, auth.organisationId)));
    if (!task) return reply.code(404).send({ error: 'not_found' });
    if (task.status === 'completed') return reply.code(409).send({ error: 'already_completed' });
    const [call] = await db
      .select()
      .from(callAttempt)
      .where(
        and(eq(callAttempt.id, task.callId), eq(callAttempt.organisationId, auth.organisationId)),
      );
    if (!call) return reply.code(404).send({ error: 'not_found' });
    const schema =
      ((await loadCallGoal(db, call)).goal as GoalSchema | undefined) ?? CUSTOMER_FEEDBACK_GOAL;
    const [fb] = await db.select().from(feedbackResult).where(eq(feedbackResult.callId, call.id));
    const fieldRows = fb
      ? await db
          .select()
          .from(feedbackFieldResult)
          .where(eq(feedbackFieldResult.feedbackResultId, fb.id))
      : [];
    const evidenceRows = fieldRows.length
      ? await db
          .select()
          .from(extractionEvidence)
          .where(
            inArray(
              extractionEvidence.fieldResultId,
              fieldRows.map((r) => r.id),
            ),
          )
      : [];
    const callerTurns = (await db.select().from(callTurn).where(eq(callTurn.callId, call.id)))
      .filter((t) => t.speaker === 'caller')
      .sort((x, y) => x.sequenceNo - y.sequenceNo)
      .map((t) => t.verbatimText ?? '');

    // Validate every correction before writing any of them.
    const prepared: Array<{
      fieldId: string;
      fieldType: string;
      decision: 'accept' | 'correct';
      row: (typeof fieldRows)[number] | undefined;
      value: unknown;
      notes?: string;
    }> = [];
    for (const c of corrections) {
      const field = schema.fields.find((f) => f.id === c.fieldId);
      if (!field) return reply.code(400).send({ error: 'unknown_field', fieldId: c.fieldId });
      const row = fieldRows.find((r) => r.fieldId === field.id);
      const decision = c.decision === 'accept' ? 'accept' : 'correct';
      if (decision === 'accept' && !row)
        return reply.code(400).send({ error: 'nothing_to_accept', fieldId: field.id });
      let value: unknown = row?.valueJson;
      if (decision === 'correct') {
        const validated = validateFieldValue(field, c.correctedValue);
        if (!validated.ok) {
          return reply
            .code(400)
            .send({ error: 'invalid_value', fieldId: field.id, detail: validated.error });
        }
        value = validated.value;
      }
      prepared.push({
        fieldId: field.id,
        fieldType: field.type,
        decision,
        row,
        value,
        notes: c.notes,
      });
    }

    const reasons = (task.reasonsJson ?? {}) as Record<string, string>;
    const eventIds: string[] = [];
    const result = await db.transaction(async (tx) => {
      let feedbackId = fb?.id;
      if (!feedbackId) {
        feedbackId = createId('fbr');
        await tx.insert(feedbackResult).values({
          id: feedbackId,
          callId: call.id,
          organisationId: call.organisationId,
          schemaVersion: schema.schema_version,
          status: 'PARTIAL',
          reviewerStatus: 'queued',
        });
      }
      const newFieldRows: (typeof feedbackFieldResult.$inferInsert)[] = [];
      const eventRows: (typeof reviewEvent.$inferInsert)[] = [];
      const evalRows: (typeof evaluationDatasetItem.$inferInsert)[] = [];
      for (const p of prepared) {
        let fieldResultId = p.row?.id;
        if (fieldResultId) {
          await tx
            .update(feedbackFieldResult)
            .set({ valueJson: p.value as object, confidence: 1, confirmationStatus: 'reviewed' })
            .where(eq(feedbackFieldResult.id, fieldResultId));
        } else {
          fieldResultId = createId('ffr');
          newFieldRows.push({
            id: fieldResultId,
            feedbackResultId: feedbackId,
            organisationId: call.organisationId,
            fieldId: p.fieldId,
            valueJson: p.value as object,
            confidence: 1,
            confirmationStatus: 'reviewed',
            modelVersion: 'human-review',
          });
        }
        const eventId = createId('rve');
        eventIds.push(eventId);
        eventRows.push({
          id: eventId,
          reviewTaskId: id,
          organisationId: auth.organisationId,
          fieldId: p.fieldId,
          fieldResultId,
          reviewer: auth.userId,
          previousValue: (p.row?.valueJson ?? null) as object,
          correctedValue: p.value as object,
          reasonCodesJson: [reasons[p.fieldId] ?? task.reason],
          notes: p.notes,
        });
        evalRows.push({
          id: createId('eval'),
          organisationId: auth.organisationId,
          callId: task.callId,
          reviewEventId: eventId,
          inputJson: {
            fieldId: p.fieldId,
            fieldType: p.fieldType,
            previous: p.row?.valueJson ?? null,
            verbatimQuote:
              evidenceRows.find((e) => e.fieldResultId === p.row?.id)?.verbatimQuote ?? null,
            callerTurns,
          },
          expectedJson: { value: p.value, decision: p.decision },
        });
      }
      // Field rows first: review events point at them.
      if (newFieldRows.length) await tx.insert(feedbackFieldResult).values(newFieldRows);
      if (eventRows.length) await tx.insert(reviewEvent).values(eventRows);
      if (evalRows.length) await tx.insert(evaluationDatasetItem).values(evalRows);
      const priorEvents = await tx
        .select()
        .from(reviewEvent)
        .where(eq(reviewEvent.reviewTaskId, id));
      const reviewed = new Set(priorEvents.map((e) => e.fieldId).filter(Boolean));
      const required = task.fieldIdsJson?.length
        ? task.fieldIdsJson
        : prepared.map((p) => p.fieldId);
      const remaining = required.filter((fieldId) => !reviewed.has(fieldId));
      const completed = remaining.length === 0;
      await tx
        .update(reviewTask)
        .set({
          status: completed ? 'completed' : 'claimed',
          assignee: auth.userId,
          completedAt: completed ? new Date() : null,
        })
        .where(eq(reviewTask.id, id));
      if (completed) {
        await tx
          .update(feedbackResult)
          .set({ reviewerStatus: 'completed', usable: true, status: 'COMPLETE' })
          .where(eq(feedbackResult.id, feedbackId));
      }
      return { completed, remaining };
    });
    await audit(
      auth.organisationId,
      auth.userId,
      result.completed ? 'review.complete' : 'review.partial',
      'review_task',
      id,
    );
    if (result.completed)
      await outbox(auth.organisationId, 'call.reviewed', { callId: task.callId });
    return { eventIds, completed: result.completed, remainingFieldIds: result.remaining };
  });
}
