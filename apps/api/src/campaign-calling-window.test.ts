import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { agentBusinessFixture } from '@voice/test-fixtures';
import { CUSTOMER_FEEDBACK_GOAL, type CampaignSchedule } from '@voice/contracts';
import {
  agent,
  agentVersion,
  callAttempt,
  campaign,
  campaignContact,
  consentEvidence,
  contact,
  contactList,
  contactListMember,
  encryptString,
  hmacPhone,
  organisation,
  phoneNumber,
  scrubRun,
} from '@voice/database';
import { CampaignInput } from './campaign-input.js';
import { campaignHeartbeat, campaignStartBlockers, tickCampaign } from './campaign-dialer.js';
import { loadConfig } from './config.js';

const pg = new PGlite();
const db = drizzle(pg);
const config = loadConfig({
  APP_ENV: 'test',
  DATABASE_URL: 'postgres://unused',
  AUTH_SECRET: 'test-secret',
  ENCRYPTION_MASTER_KEY: 'test-encryption-key',
  PHONE_HMAC_KEY: 'test-hmac',
  INTERNAL_SERVICE_TOKEN: 'internal-test',
  TELEPHONY_PROVIDER: 'fake',
  MAX_CONCURRENT_CALLS: '10',
});

beforeAll(async () => {
  const dir = fileURLToPath(new URL('../../../packages/database/drizzle/', import.meta.url));
  for (const file of readdirSync(dir).filter((file) => file.endsWith('.sql')).sort())
    await pg.exec(readFileSync(dir + file, 'utf8'));
}, 30_000);

afterAll(() => pg.close());

const NEW_YORK = '+12125550100';
const LOS_ANGELES = '+14155550100';
const MUMBAI = '+919812340000';

// Monday 2026-09-07, 12:30 UTC: 08:30 in New York, 05:30 in Los Angeles, 18:00 in Mumbai.
const MIXED_MOMENT = new Date('2026-09-07T12:30:00.000Z');
const MIDNIGHT_IN_NEW_YORK = new Date('2026-09-07T04:00:00.000Z');

async function runningCampaign(
  phones: string[],
  schedule: CampaignSchedule = { daysOfWeek: [1], startHour: 0, endHour: 23 },
) {
  const { ENCRYPTION_MASTER_KEY: key, PHONE_HMAC_KEY: hmac } = config;
  const suffix = randomUUID().slice(0, 12);
  const orgId = `org_${suffix}`;
  const versionId = `ver_${suffix}`;
  const listId = `lst_${suffix}`;
  const numberId = `num_${suffix}`;
  const campaignId = `cmp_${suffix}`;
  await db.insert(organisation).values({ id: orgId, name: `Org ${suffix}` });
  await db.insert(agent).values({
    id: `agt_${suffix}`,
    organisationId: orgId,
    name: 'Agent',
    templateKey: 'customer_feedback',
  });
  await db.insert(agentVersion).values({
    id: versionId,
    organisationId: orgId,
    agentId: `agt_${suffix}`,
    versionNo: 1,
    goalSchemaJson: { ...CUSTOMER_FEEDBACK_GOAL, agent_context: agentBusinessFixture },
    policyJson: {},
    contentHash: suffix,
  });
  await db.insert(contactList).values({
    id: listId,
    organisationId: orgId,
    name: 'Mixed',
    sourceHash: suffix,
    validCount: phones.length,
    countriesJson: { IN: 1, US_CA: 2 },
  });
  await db.insert(phoneNumber).values({
    id: numberId,
    organisationId: orgId,
    e164: `+1646${suffix.replace(/\D/g, '').padEnd(7, '0').slice(0, 7)}`,
    provider: 'fake',
    complianceStatus: 'approved',
  });
  await db.insert(scrubRun).values({
    id: `scr_${suffix}`,
    organisationId: orgId,
    inputHash: suffix,
    artifactKey: 'scrub.csv',
    validUntil: new Date(Date.now() + 86_400_000),
  } as never);
  const contactIds: string[] = [];
  for (const phone of phones) {
    const contactId = `ctc_${randomUUID().slice(0, 12)}`;
    contactIds.push(contactId);
    await db.insert(contact).values({
      id: contactId,
      organisationId: orgId,
      phoneHash: hmacPhone(phone, hmac),
      phoneE164Encrypted: encryptString(phone, key),
    });
    await db.insert(contactListMember).values({ contactListId: listId, contactId, organisationId: orgId });
    await db.insert(consentEvidence).values({
      id: `cns_${contactId}`,
      organisationId: orgId,
      contactId,
      purpose: 'service',
      source: 'test',
      wordingVersion: 'v1',
      capturedAt: new Date(),
    });
    await db.insert(campaignContact).values({
      id: `cc_${contactId}`,
      organisationId: orgId,
      campaignId,
      contactId,
      status: 'PENDING',
    });
  }
  await db.insert(campaign).values({
    id: campaignId,
    organisationId: orgId,
    name: 'Mixed campaign',
    status: 'RUNNING',
    agentVersionId: versionId,
    contactListId: listId,
    phoneNumberId: numberId,
    scheduleJson: schedule,
    budgetJson: { currency: 'USD', maxAmount: 100, reservedAmount: 0, spentAmount: 0 },
    purposeJson: { category: 'service', principalEntity: 'Acme', scrubRunId: `scr_${suffix}` },
    concurrency: 10,
  });
  expect(await campaignStartBlockers(db as never, config, orgId, campaignId)).toEqual([]);
  return { orgId, campaignId };
}

async function attemptCount(campaignId: string) {
  const rows = await db.select().from(callAttempt).where(eq(callAttempt.campaignId, campaignId));
  return rows.length;
}

async function campaignStatus(campaignId: string) {
  const [row] = await db.select().from(campaign).where(eq(campaign.id, campaignId));
  return row?.status;
}

describe('dialer calling windows (postgres)', () => {
  it('does not dial a +1 contact outside 08:00-21:00 local time, even with all-day hours', async () => {
    const { orgId, campaignId } = await runningCampaign([NEW_YORK]);
    await tickCampaign(db as never, config, campaignId, orgId, MIDNIGHT_IN_NEW_YORK);
    expect(await attemptCount(campaignId)).toBe(0);
    expect(await campaignStatus(campaignId)).toBe('RUNNING');
    const [entry] = await db
      .select()
      .from(campaignContact)
      .where(eq(campaignContact.campaignId, campaignId));
    expect(entry?.status).toBe('PENDING');
  });

  it('dials only the contacts inside their own window on a mixed list, and the rest later', async () => {
    const { orgId, campaignId } = await runningCampaign([LOS_ANGELES, NEW_YORK, MUMBAI]);
    // Room for every contact at once, so only the calling window can hold one back.
    for (let tick = 0; tick < 4; tick += 1) {
      await tickCampaign(db as never, config, campaignId, orgId, MIXED_MOMENT);
    }
    expect(await attemptCount(campaignId)).toBe(2);
    const entries = await db
      .select()
      .from(campaignContact)
      .where(eq(campaignContact.campaignId, campaignId));
    expect(entries.filter((entry) => entry.status === 'PENDING')).toHaveLength(1);
    expect(await campaignStatus(campaignId)).toBe('RUNNING');

    // 15:00 UTC is 08:00 in Los Angeles: the contact that waited now gets its call.
    await tickCampaign(db as never, config, campaignId, orgId, new Date('2026-09-07T15:00:00.000Z'));
    expect(await attemptCount(campaignId)).toBe(3);
  });

  it.each([
    { timezoneOverride: undefined, closes: '2026-09-07T22:00:00Z', opens: '2026-09-08T14:00:00Z' },
    { timezoneOverride: 'America/Chicago', closes: '2026-09-07T23:00:00Z', opens: '2026-09-08T15:00:00Z' },
  ])('automatically continues at the next opening with timezone $timezoneOverride', async ({
    timezoneOverride,
    closes,
    opens,
  }) => {
    const { campaignId } = await runningCampaign([NEW_YORK], {
      timezoneOverride,
      daysOfWeek: [1, 2],
      startHour: 10,
      endHour: 18,
    });
    const heartbeat = (now: Date) => campaignHeartbeat(db as never, config, { campaignId, now });
    await heartbeat(new Date(closes));
    expect(await campaignStatus(campaignId)).toBe('RUNNING');
    const [entry] = await db.select().from(campaignContact).where(eq(campaignContact.campaignId, campaignId));
    expect(entry?.nextAttemptAt).toEqual(new Date(opens));
    await heartbeat(new Date(Date.parse(opens) - 1));
    expect(await attemptCount(campaignId)).toBe(0);
    await heartbeat(new Date(opens));
    expect(await attemptCount(campaignId)).toBe(1);
  });
});

describe('campaign input', () => {
  const base = {
    name: 'Campaign',
    agentVersionId: 'ver',
    contactListId: 'lst',
    phoneNumberId: 'num',
    purpose: { category: 'service', principalEntity: 'Acme' },
    budget: { currency: 'INR', maxAmount: 100 },
    schedule: { daysOfWeek: [1], startHour: 10, endHour: 18 },
  };
  const valid = (patch: Record<string, unknown>) => CampaignInput.safeParse({ ...base, ...patch }).success;

  it('lets customers choose their own hours without naming a time zone', () => {
    expect(valid({})).toBe(true);
    expect(valid({ schedule: { daysOfWeek: [1], startHour: 6, endHour: 23 } })).toBe(true);
    expect(valid({ schedule: { daysOfWeek: [1], startHour: 8, endHour: 9 } })).toBe(true);
  });

  it('keeps existing India-only schedules valid', () => {
    const legacy = { timezone: 'Asia/Kolkata', daysOfWeek: [1, 2, 3, 4, 5, 6], startHour: 9, endHour: 21 };
    expect(valid({ schedule: legacy })).toBe(true);
  });

  it('validates the override timezone and interprets hours on its clock', () => {
    const schedule = { daysOfWeek: [1], startHour: 2, endHour: 7, timezoneOverride: 'Pacific/Honolulu' };
    expect(valid({ schedule })).toBe(true);
    expect(valid({ schedule: { ...schedule, timezoneOverride: 'America/Invalid' } })).toBe(false);
  });

  it('refuses hours no contact could ever be called in', () => {
    expect(valid({ schedule: { daysOfWeek: [1], startHour: 2, endHour: 7 } })).toBe(false);
    expect(valid({ schedule: { daysOfWeek: [1], startHour: 21, endHour: 23 } })).toBe(false);
    expect(valid({ schedule: { daysOfWeek: [1], startHour: 12, endHour: 12 } })).toBe(false);
    expect(valid({ schedule: { daysOfWeek: [], startHour: 10, endHour: 18 } })).toBe(false);
  });

  it('accepts INR and USD budgets only', () => {
    expect(valid({ budget: { currency: 'USD', maxAmount: 100 } })).toBe(true);
    expect(valid({ budget: { currency: 'EUR', maxAmount: 100 } })).toBe(false);
    expect(valid({ budget: { currency: 'USD', maxAmount: 0 } })).toBe(false);
  });
});
