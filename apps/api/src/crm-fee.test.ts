import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '@voice/database';
import { CREDIT_UNITS } from './call-credits.js';
import { creditUsage } from './credit-usage.js';
import {
  checkCrmFee,
  CRM_FEE_UNITS,
  crmMonth,
  crmUsage,
  InsufficientCrmFeeCredits,
  recentCrmFees,
  recordContactListUse,
  settleCrmFee,
} from './crm-fee.js';

const pg = new PGlite();
const db = drizzle(pg);
const dir = fileURLToPath(new URL('../../../packages/database/drizzle/', import.meta.url));
const NOV = new Date('2026-11-20T10:00:00.000Z');
const DEC = new Date('2026-12-02T10:00:00.000Z');
let org: string;

beforeAll(async () => {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files.filter((f) => f < '0012'))
    await pg.exec(readFileSync(dir + file, 'utf8'));
  // Launches recorded before the fee counted lists: two starts and a rerun from one list.
  await pg.exec(`INSERT INTO contact_list_use (id, organisation_id, campaign_id, contact_list_id, kind, month)
    VALUES ('old_1', 'upgraded', 'cmp_a', 'list_a', 'start', '2026-11'),
           ('old_2', 'upgraded', 'cmp_b', 'list_a', 'start', '2026-11'),
           ('old_3', 'upgraded', 'cmp_a', 'list_a', 'rerun', '2026-11'),
           ('old_4', 'upgraded', 'cmp_c', 'list_b', 'start', '2026-11')`);
  // Every file runs on each deploy, so the conversion must survive running twice.
  for (const file of [...files, ...files.filter((f) => f >= '0011')])
    await pg.exec(readFileSync(dir + file, 'utf8'));
}, 30000);
beforeEach(async () => {
  org = randomUUID();
  await db
    .insert(schema.organisation)
    .values({ id: org, name: 'CRM fee test', timezone: 'Asia/Kolkata' });
  await setBalance(1000);
});
afterAll(() => pg.close());

async function setBalance(credits: number) {
  await db
    .insert(schema.creditAccount)
    .values({ organisationId: org, balanceUnits: credits * CREDIT_UNITS })
    .onConflictDoUpdate({
      target: schema.creditAccount.organisationId,
      set: { balanceUnits: credits * CREDIT_UNITS },
    });
}
async function balance() {
  const [account] = await db
    .select()
    .from(schema.creditAccount)
    .where(eq(schema.creditAccount.organisationId, org));
  return account!.balanceUnits / CREDIT_UNITS;
}
const fees = () =>
  db.select().from(schema.creditLedger).where(eq(schema.creditLedger.organisationId, org));

/** A campaign starts, resumes or calls again from `listId`. */
const launch = (listId = `list_${randomUUID()}`, now = NOV) =>
  db.transaction((tx) =>
    recordContactListUse(tx as never, {
      organisationId: org,
      campaignId: `cmp_${randomUUID()}`,
      contactListId: listId,
      now,
    }),
  );
async function launchLists(n: number, now = NOV) {
  let last: Awaited<ReturnType<typeof launch>> | undefined;
  for (let i = 0; i < n; i++) last = await launch(`list_${randomUUID()}`, now);
  return last!;
}
/** A campaign on its own list, left in `status` (for example still running from last month). */
async function campaignOnList(status: string) {
  const listId = `list_${randomUUID()}`;
  const id = `cmp_${randomUUID()}`;
  await db
    .insert(schema.campaign)
    .values({ id, organisationId: org, name: 'Earlier', status, contactListId: listId });
  return { id, listId };
}
const usage = (now = NOV) => crmUsage(db as never, org, now);

describe('monthly CRM management fee', () => {
  it('keeps one row per list and month from launches recorded before the upgrade', async () => {
    const rows = await db
      .select()
      .from(schema.contactListUse)
      .where(eq(schema.contactListUse.organisationId, 'upgraded'));
    expect(rows.map((row) => row.contactListId).sort()).toEqual(['list_a', 'list_b']);
  });

  it('counts months in the workspace time zone', () => {
    const lateNovUtc = new Date('2026-11-30T20:00:00.000Z');
    expect(crmMonth(lateNovUtc, 'Asia/Kolkata')).toBe('2026-12');
    expect(crmMonth(lateNovUtc, 'America/New_York')).toBe('2026-11');
    expect(crmMonth(lateNovUtc, 'Not/AZone')).toBe('2026-12');
    expect(crmMonth(lateNovUtc, null)).toBe('2026-12');
  });

  it('includes 10 lists a month and deducts 600 credits when campaigns use an 11th', async () => {
    expect(await launchLists(10)).toMatchObject({ month: '2026-11', lists: 10, feeCharged: false });
    expect(await balance()).toBe(1000);
    expect(await usage()).toMatchObject({ lists: 10, charged: false, chargedAt: null });

    const eleventh = await launch();
    expect(eleventh).toEqual({ month: '2026-11', lists: 11, feeCharged: true, feeDue: false });
    expect(await balance()).toBe(400);
    const ledger = await fees();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ amountUnits: -CRM_FEE_UNITS, reference: 'crm-fee:2026-11' });
    const [event] = await db
      .select()
      .from(schema.eventOutbox)
      .where(eq(schema.eventOutbox.organisationId, org));
    expect(event).toMatchObject({
      eventType: 'billing.crm_fee_charged',
      payloadJson: { month: '2026-11', credits: 600, lists: 11 },
    });
    const now = await usage();
    expect(now).toMatchObject({ month: '2026-11', lists: 11, freeLists: 10, feeCredits: 600 });
    expect(now.charged).toBe(true);
    expect(now.listIds).toHaveLength(11);
  });

  it('counts each list once, however many campaigns use it', async () => {
    const list = 'list_shared';
    for (let i = 0; i < 15; i++) await launch(list);
    expect(await usage()).toMatchObject({ lists: 1, listIds: [list] });
    expect(await fees()).toHaveLength(0);
  });

  it('never charges twice in a month', async () => {
    await launchLists(11);
    expect(await launchLists(5)).toMatchObject({ lists: 16, feeCharged: false });
    expect(await checkCrmFee(db as never, org)).toMatchObject({ feeCharged: false });
    expect(await fees()).toHaveLength(1);
    expect(await balance()).toBe(400);
  });

  it('counts lists of campaigns still running or scheduled from an earlier month', async () => {
    for (let i = 0; i < 6; i++) await campaignOnList('RUNNING');
    for (let i = 0; i < 5; i++) await campaignOnList('SCHEDULED');
    // Idle or finished campaigns that placed no calls this month do not count.
    await campaignOnList('PAUSED');
    await campaignOnList('COMPLETED');
    await campaignOnList('DRAFT');
    expect((await usage()).lists).toBe(11);
    // No launch this month: the next campaign or list change settles it, with no scheduled job.
    expect(await checkCrmFee(db as never, org)).toMatchObject({ lists: 11, feeCharged: true });
    expect(await balance()).toBe(400);
  });

  it('counts lists whose campaigns placed calls this month, even if they have finished', async () => {
    const finished = await campaignOnList('COMPLETED');
    const lastMonth = await campaignOnList('COMPLETED');
    const call = (campaignId: string, createdAt: Date) =>
      db.insert(schema.callAttempt).values({
        id: randomUUID(),
        organisationId: org,
        campaignId,
        idempotencyKey: randomUUID(),
        provider: 'fake',
        createdAt,
      });
    await call(finished.id, new Date('2026-11-03T08:00:00.000Z'));
    await call(lastMonth.id, new Date('2026-10-28T08:00:00.000Z'));
    // 00:30 on 1 November in India is still October in UTC; the workspace's month decides.
    const lateOctUtc = await campaignOnList('COMPLETED');
    await call(lateOctUtc.id, new Date('2026-10-31T19:00:00.000Z'));
    expect((await usage()).listIds.sort()).toEqual([finished.listId, lateOctUtc.listId].sort());
  });

  it('refuses a launch it cannot charge for and counts nothing; other checks leave it due', async () => {
    await launchLists(10);
    await setBalance(599);
    await expect(launch()).rejects.toBeInstanceOf(InsufficientCrmFeeCredits);
    await expect(launch()).rejects.toThrow(
      /used 11 contact lists in November.*600-credit monthly CRM management fee\. Add credits/,
    );
    expect((await usage()).lists).toBe(10);
    expect(await fees()).toHaveLength(0);

    // Lists carried over push it past 10, but a list edit is never held up by the fee.
    await campaignOnList('RUNNING');
    expect(await checkCrmFee(db as never, org)).toMatchObject({ lists: 11, feeDue: true });
    expect(await balance()).toBe(599);
    // Even a list that already counts can't launch until the fee is paid.
    await expect(launch('list_known')).rejects.toBeInstanceOf(InsufficientCrmFeeCredits);

    await setBalance(600);
    expect((await launch()).feeCharged).toBe(true);
    expect(await balance()).toBe(0);
  });

  it('starts counting again each month and charges that month once', async () => {
    await launchLists(11, NOV);
    await setBalance(1000);
    expect(await launchLists(10, DEC)).toMatchObject({ month: '2026-12', lists: 10 });
    expect(await launch(undefined, DEC)).toMatchObject({ lists: 11, feeCharged: true });
    expect(await balance()).toBe(400);
    expect((await fees()).map((row) => row.reference).sort()).toEqual([
      'crm-fee:2026-11',
      'crm-fee:2026-12',
    ]);
  });

  it('shows charges in the credit history and in credit usage', async () => {
    await launchLists(11);
    expect(await recentCrmFees(db as never, org)).toEqual([
      expect.objectContaining({ month: '2026-11', credits: 600 }),
    ]);
    expect(await creditUsage(db as never, { organisationId: org })).toMatchObject({
      crm: 600,
      total: 600,
    });
  });

  it('keeps the fee to one when several checks cross the limit together', async () => {
    await launchLists(11 - 1);
    await campaignOnList('RUNNING');
    const results = await Promise.all([
      launch(),
      checkCrmFee(db as never, org),
      db.transaction((tx) => settleCrmFee(tx as never, { organisationId: org, required: false })),
    ]);
    expect(results.filter((r) => r?.feeCharged)).toHaveLength(1);
    expect(await fees()).toHaveLength(1);
    expect(await balance()).toBe(400);
  });
});
