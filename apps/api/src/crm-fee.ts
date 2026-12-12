import { and, desc, eq, gte, inArray, isNotNull, like, lt, sql } from 'drizzle-orm';
import {
  CRM_FEE_CREDITS,
  CRM_FEE_FREE_LISTS,
  createId,
  crmMonthName,
  type CrmUsage,
} from '@voice/contracts';
import {
  callAttempt,
  campaign,
  contactListUse,
  creditAccount,
  creditLedger,
  eventOutbox,
  organisation,
  type Db,
} from '@voice/database';
import { CREDIT_UNITS, type CreditTx } from './call-credits.js';

export const CRM_FEE_UNITS = CRM_FEE_CREDITS * CREDIT_UNITS;
export const CRM_FEE_REFERENCE_PREFIX = 'crm-fee:';
export const crmFeeReference = (month: string) => `${CRM_FEE_REFERENCE_PREFIX}${month}`;
/** Campaigns that keep using their list into a new month without anyone touching them. */
const CARRIED_OVER = ['SCHEDULED', 'RUNNING'];
const FALLBACK_ZONE = 'Asia/Kolkata';
type Reader = Pick<Db, 'select' | 'selectDistinct'>;

/** The workspace can't cover the CRM fee this launch makes due; same 402 as running out for calls. */
export class InsufficientCrmFeeCredits extends Error {
  statusCode = 402;
  constructor(month: string, lists: number) {
    super(
      `Campaigns have used ${lists} contact lists in ${crmMonthName(month)}, which adds the ${CRM_FEE_CREDITS.toLocaleString('en-US')}-credit monthly CRM management fee. Add credits in Numbers & credits, then try again.`,
    );
  }
}

function zoneOf(timeZone: string | null | undefined) {
  if (!timeZone) return FALLBACK_ZONE;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
    return timeZone;
  } catch {
    return FALLBACK_ZONE;
  }
}

/** The calendar month (`YYYY-MM`) of `at` in the workspace's own time zone. */
export function crmMonth(at: Date, timeZone: string | null | undefined): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zoneOf(timeZone),
      year: 'numeric',
      month: '2-digit',
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}`;
}

/**
 * The contact lists the workspace's campaigns have used this month: lists launched, resumed or
 * called again from (recorded as they happen), lists of campaigns still running or scheduled from
 * an earlier month, and lists whose campaigns placed calls this month.
 */
export async function listsUsedThisMonth(db: Reader, organisationId: string, now = new Date()) {
  const [org] = await db
    .select({ timezone: organisation.timezone })
    .from(organisation)
    .where(eq(organisation.id, organisationId));
  const zone = zoneOf(org?.timezone);
  const month = crmMonth(now, zone);
  const monthStart = sql`(date_trunc('month', ${now.toISOString()}::timestamptz at time zone ${zone}) at time zone ${zone})`;
  const monthEnd = sql`((date_trunc('month', ${now.toISOString()}::timestamptz at time zone ${zone}) + interval '1 month') at time zone ${zone})`;
  const [recorded, carried, called] = await Promise.all([
    db
      .select({ listId: contactListUse.contactListId })
      .from(contactListUse)
      .where(
        and(eq(contactListUse.organisationId, organisationId), eq(contactListUse.month, month)),
      ),
    db
      .select({ listId: campaign.contactListId })
      .from(campaign)
      .where(
        and(
          eq(campaign.organisationId, organisationId),
          inArray(campaign.status, CARRIED_OVER),
          isNotNull(campaign.contactListId),
        ),
      ),
    db
      .selectDistinct({ listId: campaign.contactListId })
      .from(callAttempt)
      .innerJoin(campaign, eq(campaign.id, callAttempt.campaignId))
      .where(
        and(
          eq(callAttempt.organisationId, organisationId),
          gte(callAttempt.createdAt, monthStart),
          lt(callAttempt.createdAt, monthEnd),
          isNotNull(campaign.contactListId),
        ),
      ),
  ]);
  const listIds = [
    ...new Set([...recorded, ...carried, ...called].map((row) => row.listId!).filter(Boolean)),
  ].sort();
  return { month, listIds };
}

export type CrmFeeResult = { month: string; lists: number; feeCharged: boolean; feeDue: boolean };

/**
 * Deduct this month's CRM fee if campaigns have used more than {@link CRM_FEE_FREE_LISTS} lists and
 * it has not been deducted yet. The credit account row lock serialises concurrent checks, and the
 * ledger's unique `crm-fee:YYYY-MM` reference keeps the fee to one charge a month even if this runs
 * again. When the balance can't cover it, a launch (`required`) is refused with
 * {@link InsufficientCrmFeeCredits}; any other check leaves the fee due for the next launch.
 */
export async function settleCrmFee(
  tx: CreditTx,
  input: { organisationId: string; now?: Date; required: boolean; campaignId?: string },
): Promise<CrmFeeResult> {
  const { organisationId } = input;
  await tx.insert(creditAccount).values({ organisationId }).onConflictDoNothing();
  const [account] = await tx
    .select({ balanceUnits: creditAccount.balanceUnits })
    .from(creditAccount)
    .where(eq(creditAccount.organisationId, organisationId))
    .for('update');
  const { month, listIds } = await listsUsedThisMonth(tx, organisationId, input.now);
  const lists = listIds.length;
  const none = { month, lists, feeCharged: false, feeDue: false };
  if (lists <= CRM_FEE_FREE_LISTS) return none;
  const reference = crmFeeReference(month);
  const [already] = await tx
    .select({ id: creditLedger.id })
    .from(creditLedger)
    .where(
      and(eq(creditLedger.organisationId, organisationId), eq(creditLedger.reference, reference)),
    );
  if (already) return none;
  if ((account?.balanceUnits ?? 0) < CRM_FEE_UNITS) {
    if (input.required) throw new InsufficientCrmFeeCredits(month, lists);
    return { ...none, feeDue: true };
  }
  const charged = await tx
    .insert(creditLedger)
    .values({ id: createId('cl'), organisationId, amountUnits: -CRM_FEE_UNITS, reference })
    .onConflictDoNothing()
    .returning({ id: creditLedger.id });
  if (!charged.length) return none;
  await tx
    .update(creditAccount)
    .set({ balanceUnits: sql`${creditAccount.balanceUnits} - ${CRM_FEE_UNITS}` })
    .where(eq(creditAccount.organisationId, organisationId));
  await tx.insert(eventOutbox).values({
    eventId: createId('evt'),
    organisationId,
    eventType: 'billing.crm_fee_charged',
    payloadJson: { month, credits: CRM_FEE_CREDITS, lists, listIds },
    aggregateRefsJson: input.campaignId ? { campaign_id: input.campaignId } : {},
    sequenceNo: 0,
    traceId: 'untraced',
  });
  return { month, lists, feeCharged: true, feeDue: false };
}

/**
 * A campaign starts, resumes or calls again from its list: count the list for this month and
 * deduct the CRM fee if that takes campaigns past 10 lists. Runs inside the caller's transaction,
 * so a launch that is refused or fails counts nothing.
 */
export async function recordContactListUse(
  tx: CreditTx,
  input: { organisationId: string; campaignId: string; contactListId: string; now?: Date },
): Promise<CrmFeeResult> {
  const [org] = await tx
    .select({ timezone: organisation.timezone })
    .from(organisation)
    .where(eq(organisation.id, input.organisationId));
  await tx
    .insert(contactListUse)
    .values({
      id: createId('clu'),
      organisationId: input.organisationId,
      contactListId: input.contactListId,
      month: crmMonth(input.now ?? new Date(), org?.timezone),
      campaignId: input.campaignId,
    })
    .onConflictDoNothing();
  return settleCrmFee(tx, { ...input, required: true });
}

/**
 * Check the CRM fee after a campaign or contact list changes, without holding up that change: lists
 * carried over from last month are charged here rather than by a scheduled job. A fee the balance
 * can't cover stays due and is collected before the next launch.
 */
export async function checkCrmFee(
  db: Db,
  organisationId: string,
  log?: { warn: (obj: object, msg: string) => void },
): Promise<CrmFeeResult | null> {
  try {
    return await db.transaction((tx) => settleCrmFee(tx, { organisationId, required: false }));
  } catch (err) {
    log?.warn({ err, organisationId }, 'crm_fee_check_failed');
    return null;
  }
}

/** This month's contact lists used by campaigns, and whether the CRM fee has been deducted. */
export async function crmUsage(
  db: Reader,
  organisationId: string,
  now = new Date(),
): Promise<CrmUsage> {
  const { month, listIds } = await listsUsedThisMonth(db, organisationId, now);
  const [fee] = await db
    .select({ createdAt: creditLedger.createdAt })
    .from(creditLedger)
    .where(
      and(
        eq(creditLedger.organisationId, organisationId),
        eq(creditLedger.reference, crmFeeReference(month)),
      ),
    );
  return {
    month,
    lists: listIds.length,
    listIds,
    freeLists: CRM_FEE_FREE_LISTS,
    feeCredits: CRM_FEE_CREDITS,
    charged: Boolean(fee),
    chargedAt: fee?.createdAt.toISOString() ?? null,
  };
}

/** Past CRM fee charges, newest first, for the credit history. */
export async function recentCrmFees(db: Reader, organisationId: string) {
  const rows = await db
    .select({
      reference: creditLedger.reference,
      amountUnits: creditLedger.amountUnits,
      createdAt: creditLedger.createdAt,
    })
    .from(creditLedger)
    .where(
      and(
        eq(creditLedger.organisationId, organisationId),
        like(creditLedger.reference, `${CRM_FEE_REFERENCE_PREFIX}%`),
      ),
    )
    .orderBy(desc(creditLedger.createdAt))
    .limit(12);
  return rows.map((row) => ({
    month: row.reference.slice(CRM_FEE_REFERENCE_PREFIX.length),
    credits: -row.amountUnits / CREDIT_UNITS,
    chargedAt: row.createdAt,
  }));
}
