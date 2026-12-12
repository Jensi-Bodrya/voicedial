import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, count, desc, eq, gte, isNull, lt, lte, ne, or, sql, sum } from 'drizzle-orm';
import { z } from 'zod';
import {
  PLATFORM_EXPENSE_CATEGORIES,
  type PlatformExpenseCategory,
  type PlatformExpenseEntry,
  type PlatformFinanceReport,
} from '@voice/contracts';
import { creditOrder, platformExpense, usageLedgerEntry, type Db } from '@voice/database';
import { creditUsage, reportingDay } from './credit-usage.js';

const DAY = 86_400_000;
const indiaDate = (date: Date) =>
  new Date(date.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const rangeQuery = z.object({ days: z.enum(['7', '30', '90']).default('30') });
const expenseInput = z.object({
  id: z.string().uuid(),
  incurredOn: z.string().date(),
  currency: z.enum(['INR', 'USD']),
  amountMinor: z
    .number()
    .int()
    .min(-2_147_483_647)
    .max(2_147_483_647)
    .refine((value) => value !== 0),
  category: z.custom<PlatformExpenseCategory>(
    (value) => typeof value === 'string' && Object.hasOwn(PLATFORM_EXPENSE_CATEGORIES, value),
  ),
  description: z.string().trim().min(1).max(200),
});

async function financeReport(
  db: Pick<Db, 'select'>,
  days: number,
  now: Date,
): Promise<PlatformFinanceReport> {
  const today = indiaDate(now);
  const localMidnight = new Date(`${today}T00:00:00+05:30`).getTime();
  const start = new Date(localMidnight - (days - 1) * DAY);
  const end = new Date(localMidnight + DAY);
  const startDay = indiaDate(start);
  const paidDay = reportingDay(creditOrder.paidAt);
  const usageDay = reportingDay(usageLedgerEntry.createdAt);
  const expenseWindow = and(
    gte(platformExpense.incurredOn, startDay),
    lte(platformExpense.incurredOn, today),
  );

  const [payments, apiCosts, manualCosts, expenses, credits] = await Promise.all([
    db
      .select({
        day: paidDay,
        currency: creditOrder.currency,
        amountMinor: sum(sql`coalesce(${creditOrder.paidAmountMinor}, ${creditOrder.amountMinor})`),
        credits: sum(sql`coalesce(${creditOrder.credited}, ${creditOrder.credits})`),
        estimatedPayments: count(sql`case when ${creditOrder.paidAmountMinor} is null then 1 end`),
        unclassifiedPayments: count(sql`case when ${creditOrder.paymentMode} is null then 1 end`),
      })
      .from(creditOrder)
      .where(
        and(
          eq(creditOrder.status, 'paid'),
          or(isNull(creditOrder.paymentMode), eq(creditOrder.paymentMode, 'live_mode')),
          gte(creditOrder.paidAt, start),
          lt(creditOrder.paidAt, end),
        ),
      )
      .groupBy(paidDay, creditOrder.currency),
    db
      .select({
        day: usageDay,
        provider: usageLedgerEntry.provider,
        category: usageLedgerEntry.category,
        currency: usageLedgerEntry.currency,
        amountMinor: sum(sql`round(${usageLedgerEntry.cost}::numeric, 4) * 100`),
      })
      .from(usageLedgerEntry)
      .where(
        and(
          ne(usageLedgerEntry.provider, 'fake'),
          gte(usageLedgerEntry.createdAt, start),
          lt(usageLedgerEntry.createdAt, end),
        ),
      )
      .groupBy(
        usageDay,
        usageLedgerEntry.provider,
        usageLedgerEntry.category,
        usageLedgerEntry.currency,
      ),
    db
      .select({
        day: platformExpense.incurredOn,
        category: platformExpense.category,
        currency: platformExpense.currency,
        amountMinor: sum(platformExpense.amountMinor),
      })
      .from(platformExpense)
      .where(expenseWindow)
      .groupBy(platformExpense.incurredOn, platformExpense.category, platformExpense.currency),
    db
      .select({
        id: platformExpense.id,
        incurredOn: platformExpense.incurredOn,
        category: sql<PlatformExpenseEntry['category']>`${platformExpense.category}`,
        currency: sql<PlatformExpenseEntry['currency']>`${platformExpense.currency}`,
        amountMinor: platformExpense.amountMinor,
        description: platformExpense.description,
      })
      .from(platformExpense)
      .where(expenseWindow)
      .orderBy(
        desc(platformExpense.incurredOn),
        desc(platformExpense.createdAt),
        desc(platformExpense.id),
      )
      .limit(20),
    creditUsage(db, { window: { start, end } }),
  ]);

  const daily = new Map<string, PlatformFinanceReport['days'][number]>();
  for (let index = 0; index < days; index++) {
    const day = indiaDate(new Date(start.getTime() + index * DAY));
    daily.set(day, {
      day,
      receipts: Object.create(null),
      costs: Object.create(null),
      creditsSold: 0,
      creditsUsed: credits.days.get(day) ?? 0,
    });
  }
  let estimatedPayments = 0;
  let unclassifiedPayments = 0;
  for (const payment of payments) {
    const day = daily.get(payment.day)!;
    day.receipts[payment.currency] = Number(payment.amountMinor);
    day.creditsSold += Number(payment.credits);
    estimatedPayments += payment.estimatedPayments;
    unclassifiedPayments += payment.unclassifiedPayments;
  }

  const breakdown = new Map<string, PlatformFinanceReport['costs'][number]>();
  const costRows = [
    ...apiCosts.map((item) => ({ ...item, source: 'usage' as const })),
    ...manualCosts.map((item) => ({ ...item, provider: null, source: 'expense' as const })),
  ];
  for (const { day, source, provider, category, currency, amountMinor } of costRows) {
    const value = Number(amountMinor);
    const costs = daily.get(day)!.costs;
    costs[currency] = (costs[currency] ?? 0) + value;
    const key = JSON.stringify([source, provider, category, currency]);
    const entry = breakdown.get(key) ?? { source, provider, category, currency, amountMinor: 0 };
    entry.amountMinor += value;
    breakdown.set(key, entry);
  }
  return {
    days: [...daily.values()],
    estimatedPayments,
    unclassifiedPayments,
    costs: [...breakdown.values()].sort(
      (a, b) =>
        a.currency.localeCompare(b.currency) || Math.abs(b.amountMinor) - Math.abs(a.amountMinor),
    ),
    expenses,
  };
}

export function registerPlatformFinanceRoutes(
  app: FastifyInstance,
  db: Db,
  authorize: (req: FastifyRequest) => Promise<string>,
) {
  app.get('/api/v1/admin/finance', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    await authorize(req);
    const query = rangeQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Choose a 7, 30, or 90 day period.' });
    const now = new Date();
    return db.transaction((tx) => financeReport(tx, Number(query.data.days), now), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    });
  });

  app.post('/api/v1/admin/expenses', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const createdBy = await authorize(req);
    const input = expenseInput.safeParse(req.body);
    if (!input.success || input.data.incurredOn > indiaDate(new Date())) {
      return reply
        .code(400)
        .send({ error: 'Enter a valid date, category, amount, and description.' });
    }
    const [added] = await db
      .insert(platformExpense)
      .values({ ...input.data, createdBy })
      .onConflictDoNothing({ target: platformExpense.id })
      .returning({ id: platformExpense.id });
    if (!added) {
      const [existing] = await db
        .select()
        .from(platformExpense)
        .where(eq(platformExpense.id, input.data.id));
      if (
        !existing ||
        existing.createdBy !== createdBy ||
        existing.incurredOn !== input.data.incurredOn ||
        existing.currency !== input.data.currency ||
        existing.amountMinor !== input.data.amountMinor ||
        existing.category !== input.data.category ||
        existing.description !== input.data.description
      ) {
        return reply.code(409).send({ error: 'This expense reference has already been used.' });
      }
    }
    return { id: input.data.id };
  });
}
