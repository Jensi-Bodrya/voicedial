import { type FastifyRequest } from 'fastify';
import { eq, and, ne, inArray, count, sum, isNotNull } from 'drizzle-orm';
import {
  suppressionEntry,
  callAttempt,
  callTurn,
  feedbackResult,
  reviewTask,
  qualityScore,
  usageLedgerEntry,
} from '@voice/database';
import { creditUsage } from '../credit-usage.js';
import type { RouteContext } from '../create-app.js';
import { type Auth, mustAuth, numericPercentile } from './shared.js';

export function registerAnalyticsRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { db } = ctx;
  /** Subquery of the workspace's phone calls (browser tests excluded). */
  const phoneCalls = (organisationId: string) =>
    db
      .select({ id: callAttempt.id })
      .from(callAttempt)
      .where(
        and(
          eq(callAttempt.organisationId, organisationId),
          ne(callAttempt.direction, 'BROWSER_TEST'),
        ),
      );

  app.get('/api/v1/analytics/overview', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const org = auth.organisationId;
    const [[calls], [usableRow], [costRow], [optOutRow], credits] = await Promise.all([
      db
        .select({ attempts: count(), answered: count(callAttempt.answeredAt) })
        .from(callAttempt)
        .where(and(eq(callAttempt.organisationId, org), ne(callAttempt.direction, 'BROWSER_TEST'))),
      db
        .select({ n: count() })
        .from(feedbackResult)
        .where(
          and(
            eq(feedbackResult.organisationId, org),
            eq(feedbackResult.usable, true),
            inArray(feedbackResult.callId, phoneCalls(org)),
          ),
        ),
      db
        .select({ total: sum(usageLedgerEntry.cost) })
        .from(usageLedgerEntry)
        .where(
          and(
            eq(usageLedgerEntry.organisationId, org),
            inArray(usageLedgerEntry.callId, phoneCalls(org)),
          ),
        ),
      db.select({ n: count() }).from(suppressionEntry).where(eq(suppressionEntry.organisationId, org)),
      creditUsage(db, { organisationId: org }),
    ]);
    const attempts = calls?.attempts ?? 0;
    const answered = calls?.answered ?? 0;
    const usable = usableRow?.n ?? 0;
    const cost = Number(costRow?.total ?? 0);
    return {
      attempts,
      answerRate: attempts ? answered / attempts : 0,
      usableCompletionRate: answered ? usable / answered : 0,
      costPerAnswered: answered ? cost / answered : 0,
      costPerTrustworthy: usable ? cost / usable : 0,
      optOuts: optOutRow?.n ?? 0,
      totalCost: cost,
      creditUsage: {
        calls: credits.calls,
        numbers: credits.numbers,
        crm: credits.crm,
        total: credits.total,
      },
    };
  });

  app.get('/api/v1/analytics/conversation-quality', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const org = auth.organisationId;
    const [[scoreRow], [reviewRow], turns] = await Promise.all([
      db
        .select({ n: count() })
        .from(qualityScore)
        .where(and(eq(qualityScore.organisationId, org), inArray(qualityScore.callId, phoneCalls(org)))),
      db
        .select({ n: count() })
        .from(reviewTask)
        .where(and(eq(reviewTask.organisationId, org), inArray(reviewTask.callId, phoneCalls(org)))),
      db
        .select({ latencyJson: callTurn.latencyJson })
        .from(callTurn)
        .where(and(eq(callTurn.organisationId, org), inArray(callTurn.callId, phoneCalls(org)))),
    ]);
    const samples = scoreRow?.n ?? 0;
    const reviews = reviewRow?.n ?? 0;
    const stageValues = new Map<string, number[]>();
    for (const turn of turns) {
      for (const [key, value] of Object.entries(turn.latencyJson ?? {})) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
        const values = stageValues.get(key) ?? [];
        values.push(value);
        stageValues.set(key, values);
      }
    }
    const stageLatency = Object.fromEntries(
      [...stageValues].map(([key, values]) => [
        key,
        {
          samples: values.length,
          p50: numericPercentile(values, 0.5),
          p95: numericPercentile(values, 0.95),
        },
      ]),
    );
    const eosValues = stageValues.get('eos_to_audio_ms') ?? [];
    return {
      samples,
      reviewRate: samples ? reviews / Math.max(samples, 1) : 0,
      p50Latency: numericPercentile(eosValues, 0.5),
      p95Latency: numericPercentile(eosValues, 0.95),
      stageLatency,
    };
  });

  app.get('/api/v1/analytics/languages', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const org = auth.organisationId;
    const rows = await db
      .select({ language: callTurn.language, n: count() })
      .from(callTurn)
      .where(
        and(
          eq(callTurn.organisationId, org),
          isNotNull(callTurn.language),
          ne(callTurn.language, ''),
          inArray(callTurn.callId, phoneCalls(org)),
        ),
      )
      .groupBy(callTurn.language);
    const counts: Record<string, number> = {};
    for (const row of rows) if (row.language) counts[row.language] = row.n;
    return { counts };
  });

  app.get('/api/v1/analytics/costs', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const org = auth.organisationId;
    const rows = await db
      .select({ category: usageLedgerEntry.category, total: sum(usageLedgerEntry.cost) })
      .from(usageLedgerEntry)
      .where(
        and(
          eq(usageLedgerEntry.organisationId, org),
          inArray(usageLedgerEntry.callId, phoneCalls(org)),
        ),
      )
      .groupBy(usageLedgerEntry.category);
    const byCat: Record<string, number> = {};
    for (const row of rows) byCat[row.category] = Number(row.total ?? 0);
    return { byCategory: byCat, total: Object.values(byCat).reduce((a, b) => a + b, 0) };
  });
}
