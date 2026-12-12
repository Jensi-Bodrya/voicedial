import { and, eq, gte, isNotNull, like, lt, sql, sum, type Column } from 'drizzle-orm';
import { callCreditHold, creditLedger, numberPurchase, numberRequest, type Db } from '@voice/database';
import { CREDIT_UNITS } from './call-credits.js';
import { CRM_FEE_REFERENCE_PREFIX } from './crm-fee.js';

export type ReportingWindow = { start: Date; end: Date };

export function reportingDay(column: Column) {
  return sql<string>`to_char(${column} at time zone 'Asia/Kolkata', 'YYYY-MM-DD')`;
}

export async function creditUsage(
  db: Pick<Db, 'select'>,
  options: { organisationId?: string; window?: ReportingWindow },
) {
  const { organisationId, window } = options;
  function scope(org: Column, date: Column) {
    return and(
      organisationId === undefined ? undefined : eq(org, organisationId),
      window ? and(gte(date, window.start), lt(date, window.end)) : undefined,
    );
  }

  const callDay = reportingDay(callCreditHold.settledAt);
  const numberDay = reportingDay(numberPurchase.createdAt);
  const requestDay = reportingDay(numberRequest.resolvedAt);
  const feeDay = reportingDay(creditLedger.createdAt);
  const ungroupedDay = sql<string | null>`null::text`;
  const [calls, purchases, requests, crmFees] = await Promise.all([
    db
      .select({ day: window ? callDay : ungroupedDay, total: sum(callCreditHold.billedUnits) })
      .from(callCreditHold)
      .where(
        and(
          isNotNull(callCreditHold.settledAt),
          scope(callCreditHold.organisationId, callCreditHold.settledAt),
        ),
      )
      .groupBy(...(window ? [callDay] : [])),
    db
      .select({ day: window ? numberDay : ungroupedDay, total: sum(numberPurchase.credits) })
      .from(numberPurchase)
      .where(
        and(
          eq(numberPurchase.status, 'succeeded'),
          scope(numberPurchase.organisationId, numberPurchase.createdAt),
        ),
      )
      .groupBy(...(window ? [numberDay] : [])),
    db
      .select({ day: window ? requestDay : ungroupedDay, total: sum(numberRequest.credits) })
      .from(numberRequest)
      .where(
        and(
          eq(numberRequest.status, 'fulfilled'),
          scope(numberRequest.organisationId, numberRequest.resolvedAt),
        ),
      )
      .groupBy(...(window ? [requestDay] : [])),
    db
      .select({ day: window ? feeDay : ungroupedDay, total: sum(creditLedger.amountUnits) })
      .from(creditLedger)
      .where(
        and(
          like(creditLedger.reference, `${CRM_FEE_REFERENCE_PREFIX}%`),
          scope(creditLedger.organisationId, creditLedger.createdAt),
        ),
      )
      .groupBy(...(window ? [feeDay] : [])),
  ]);

  const days = new Map<string, number>();
  let callCredits = 0;
  let numberCredits = 0;
  for (const call of calls) {
    const credits = Number(call.total) / CREDIT_UNITS;
    callCredits += credits;
    if (call.day) days.set(call.day, credits);
  }
  for (const number of [...purchases, ...requests]) {
    const credits = Number(number.total);
    numberCredits += credits;
    if (number.day) days.set(number.day, (days.get(number.day) ?? 0) + credits);
  }
  // CRM management fees are ledger debits, so they are stored negative.
  let crmCredits = 0;
  for (const fee of crmFees) {
    const credits = -Number(fee.total) / CREDIT_UNITS;
    crmCredits += credits;
    if (fee.day) days.set(fee.day, (days.get(fee.day) ?? 0) + credits);
  }
  return {
    calls: callCredits,
    numbers: numberCredits,
    crm: crmCredits,
    total: callCredits + numberCredits + crmCredits,
    days,
  };
}
