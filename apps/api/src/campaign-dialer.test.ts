import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { agentBusinessFixture } from '@voice/test-fixtures';
import { CUSTOMER_FEEDBACK_GOAL } from '@voice/contracts';
import {
  agent,
  agentVersion,
  callAttempt,
  callTurn,
  campaign,
  campaignContact,
  contact,
  contactList,
  contactListMember,
  contactListUse,
  creditLedger,
  createDb,
  creditAccount,
  encryptString,
  feedbackFieldResult,
  feedbackResult,
  hmacPhone,
  organisation,
  phoneNumber,
  reviewTask,
  suppressionEntry,
} from '@voice/database';
import { analyzeCall } from '@voice/analysis';
import { backgroundSettled } from './background.js';
import { CREDIT_UNITS } from './call-credits.js';
import { crmUsage } from './crm-fee.js';
import {
  campaignHeartbeat,
  fillLines,
  handleCallEnded,
  materializeCampaignContacts,
  relabelOldVoicemails,
} from './campaign-dialer.js';
import { tryCreateTestApp, sessionCookie, type TestApp } from './test-app.js';
import * as factory from './providers/factory.js';
import { FakeTelephony } from './providers/fake-telephony.js';

let ctx: TestApp | undefined;
let handle: ReturnType<typeof createDb> | undefined;

beforeAll(async () => {
  ctx = await tryCreateTestApp();
  if (ctx) handle = createDb(ctx.config.DATABASE_URL);
}, 60_000);

afterAll(async () => {
  await backgroundSettled();
  await handle?.client.end({ timeout: 5 });
  await ctx?.close();
});

// Monday 2026-09-07, 15:00 UTC: 20:30 in Mumbai and 11:00 in New York, both inside all-day hours.
const OPEN = new Date('2026-09-07T15:00:00.000Z');

function phones(count: number) {
  return Array.from({ length: count }, (_, i) => `+1212555${String(1000 + i)}`);
}

async function seedCampaign(
  numbers: string[],
  { concurrency = 1, status = 'RUNNING', callers = 1 }: { concurrency?: number; status?: string; callers?: number } = {},
) {
  const { db } = handle!;
  const { ENCRYPTION_MASTER_KEY: key, PHONE_HMAC_KEY: hmac } = ctx!.config;
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const orgId = `org_${suffix}`;
  const versionId = `ver_${suffix}`;
  const listId = `lst_${suffix}`;
  const campaignId = `cmp_${suffix}`;
  await db.insert(organisation).values({ id: orgId, name: `Org ${suffix}` });
  await db.insert(agent).values({ id: `agt_${suffix}`, organisationId: orgId, name: 'Agent', templateKey: 'customer_feedback' });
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
    name: 'List',
    sourceHash: suffix,
    validCount: numbers.length,
    countriesJson: { US_CA: numbers.length },
  });
  const numberIds: string[] = [];
  for (let i = 0; i < callers; i += 1) {
    const id = `num_${suffix}_${i}`;
    numberIds.push(id);
    await db.insert(phoneNumber).values({
      id,
      organisationId: orgId,
      e164: `+1646555${String(1000 + i)}`,
      provider: 'fake',
      complianceStatus: 'approved',
    });
  }
  for (const phone of numbers) {
    const contactId = `ctc_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    await db.insert(contact).values({
      id: contactId,
      organisationId: orgId,
      phoneHash: hmacPhone(phone, hmac),
      phoneE164Encrypted: encryptString(phone, key),
      name: `Person ${phone.slice(-4)}`,
    });
    await db.insert(contactListMember).values({ contactListId: listId, contactId, organisationId: orgId });
  }
  await db.insert(campaign).values({
    id: campaignId,
    organisationId: orgId,
    name: 'Dialer campaign',
    status,
    agentVersionId: versionId,
    contactListId: listId,
    phoneNumberId: numberIds[0],
    scheduleJson: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 23 },
    budgetJson: { currency: 'USD', maxAmount: 100, reservedAmount: 0, spentAmount: 0 },
    concurrency,
  });
  const [row] = await db.select().from(campaign).where(eq(campaign.id, campaignId));
  await materializeCampaignContacts(db as never, orgId, row!);
  return { orgId, campaignId };
}

async function attempts(campaignId: string) {
  return handle!.db.select().from(callAttempt).where(eq(callAttempt.campaignId, campaignId));
}
async function contactsOf(campaignId: string) {
  return handle!.db.select().from(campaignContact).where(eq(campaignContact.campaignId, campaignId));
}
async function statusOf(campaignId: string) {
  const [row] = await handle!.db.select().from(campaign).where(eq(campaign.id, campaignId));
  return row!;
}
async function hangUp(callId: string, state = 'COMPLETED') {
  await handle!.db.update(callAttempt).set({ state, endedAt: new Date() }).where(eq(callAttempt.id, callId));
  await handleCallEnded(handle!.db as never, { ...ctx!.config }, callId);
}
const live = <T extends { state: string }>(rows: T[]) =>
  rows.filter((r) => !['COMPLETED', 'FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED'].includes(r.state));

describe('campaign dialer (postgres)', () => {
  it('calls one contact after another, in list order, and completes on the last hang-up', async ({ skip }) => {
    if (!ctx) skip();
    const numbers = phones(3);
    const { campaignId } = await seedCampaign(numbers);
    await fillLines(handle!.db as never, ctx!.config, { campaignId, now: OPEN });
    let calls = await attempts(campaignId);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.state).toBe('REQUESTED');
    expect((await contactsOf(campaignId)).filter((c) => c.status === 'IN_PROGRESS')).toHaveLength(1);

    // Hanging up immediately places the next call, with nothing else driving it.
    vi.useFakeTimers({ now: OPEN, toFake: ['Date'] });
    try {
      await hangUp(calls[0]!.id);
      calls = await attempts(campaignId);
      expect(calls).toHaveLength(2);
      expect(live(calls)).toHaveLength(1);
      expect((await statusOf(campaignId)).status).toBe('RUNNING');
      await hangUp(live(calls)[0]!.id, 'NO_ANSWER');
      calls = await attempts(campaignId);
      expect(calls).toHaveLength(3);
      await hangUp(live(calls)[0]!.id);
    } finally {
      vi.useRealTimers();
    }

    expect((await statusOf(campaignId)).status).toBe('COMPLETED');
    const entries = await contactsOf(campaignId);
    expect(entries.map((e) => e.terminalOutcome).sort()).toEqual(['no_answer', 'reached', 'reached']);
    expect(entries.every((e) => e.status !== 'IN_PROGRESS')).toBe(true);
    // List order is the calling order.
    const order = [...entries].sort((a, b) => a.position - b.position).map((e) => e.lastCallId);
    const byCreated = (await attempts(campaignId)).sort((a, b) => +a.createdAt - +b.createdAt).map((c) => c.id);
    expect(order).toEqual(byCreated);
  });

  it('records a call a recording answered as voicemail, not reached', async ({ skip }) => {
    if (!ctx) skip();
    const { orgId, campaignId } = await seedCampaign(phones(1));
    await fillLines(handle!.db as never, ctx!.config, { campaignId, now: OPEN });
    const [call] = await attempts(campaignId);
    // Words a recording might say that would otherwise be read as answers.
    await handle!.db.insert(callTurn).values({
      id: `trn_${randomUUID()}`,
      callId: call!.id,
      organisationId: orgId,
      sequenceNo: 1,
      speaker: 'caller',
      verbatimText: 'Press one for English. Your call is resolved after the tone.',
    });
    await handle!.db.update(callAttempt).set({ outcome: 'VOICEMAIL' }).where(eq(callAttempt.id, call!.id));
    await hangUp(call!.id);
    const [entry] = await contactsOf(campaignId);
    expect(entry).toMatchObject({ status: 'FAILED', terminalOutcome: 'voicemail' });

    expect(await analyzeCall(handle!.db as never, call!.id)).toBe(true);
    const [result] = await handle!.db.select().from(feedbackResult).where(eq(feedbackResult.callId, call!.id));
    expect(
      await handle!.db.select().from(feedbackFieldResult).where(eq(feedbackFieldResult.feedbackResultId, result!.id)),
    ).toHaveLength(0);
  });

  it('finds calls saved as reached that a recording answered, and relabels them only when asked', async ({ skip }) => {
    if (!ctx) skip();
    const { orgId, campaignId } = await seedCampaign(phones(2));
    await fillLines(handle!.db as never, ctx!.config, { campaignId, now: OPEN });
    const [recorded] = await attempts(campaignId);
    await handle!.db.insert(callTurn).values({
      id: `trn_${randomUUID()}`,
      callId: recorded!.id,
      organisationId: orgId,
      sequenceNo: 1,
      speaker: 'caller',
      verbatimText: 'The person you are calling is not available.',
    });
    vi.useFakeTimers({ now: OPEN, toFake: ['Date'] });
    try {
      await hangUp(recorded!.id);
    } finally {
      vi.useRealTimers();
    }
    await analyzeCall(handle!.db as never, recorded!.id);
    const [person] = (await attempts(campaignId)).filter((c) => c.id !== recorded!.id);
    await handle!.db.insert(callTurn).values({
      id: `trn_${randomUUID()}`,
      callId: person!.id,
      organisationId: orgId,
      sequenceNo: 1,
      speaker: 'caller',
      verbatimText: 'Haan boliye, kaun?',
    });
    await hangUp(person!.id);

    const found = await relabelOldVoicemails(handle!.db as never);
    expect(found).toContain(recorded!.id);
    expect(found).not.toContain(person!.id);
    // A dry run changes nothing.
    expect((await contactsOf(campaignId)).find((c) => c.lastCallId === recorded!.id)?.terminalOutcome).toBe('reached');

    await relabelOldVoicemails(handle!.db as never, { apply: true });
    const contacts = await contactsOf(campaignId);
    expect(contacts.find((c) => c.lastCallId === recorded!.id)).toMatchObject({ status: 'FAILED', terminalOutcome: 'voicemail' });
    expect(contacts.find((c) => c.lastCallId === person!.id)?.terminalOutcome).toBe('reached');
    const [result] = await handle!.db.select().from(feedbackResult).where(eq(feedbackResult.callId, recorded!.id));
    expect(
      await handle!.db.select().from(feedbackFieldResult).where(eq(feedbackFieldResult.feedbackResultId, result!.id)),
    ).toHaveLength(0);
    expect(await relabelOldVoicemails(handle!.db as never)).not.toContain(recorded!.id);
  });

  it('never overbooks lines when many triggers race, and keeps every line full', async ({ skip }) => {
    if (!ctx) skip();
    const { campaignId } = await seedCampaign(phones(12), { concurrency: 3 });
    const config = { ...ctx!.config, MAX_CONCURRENT_CALLS: 10 };
    await Promise.all(
      Array.from({ length: 8 }, () => fillLines(handle!.db as never, config, { campaignId, now: OPEN })),
    );
    const calls = await attempts(campaignId);
    expect(live(calls)).toHaveLength(3);
    // No contact was dialled twice.
    expect(new Set(calls.map((c) => c.campaignContactId)).size).toBe(calls.length);
  });

  it('spreads parallel lines across the numbers a workspace owns', async ({ skip }) => {
    if (!ctx) skip();
    const { campaignId } = await seedCampaign(phones(4), { concurrency: 3, callers: 3 });
    const config = { ...ctx!.config, MAX_CONCURRENT_CALLS: 10 };
    await fillLines(handle!.db as never, config, { campaignId, now: OPEN });
    const from = (await attempts(campaignId)).map((c) => c.fromNumber);
    expect(new Set(from).size).toBe(3);
  });

  it('holds real calls to the shared voice agent limit, and shares lines fairly between campaigns', async ({ skip }) => {
    if (!ctx) skip();
    const first = await seedCampaign(phones(3), { concurrency: 3 });
    const second = await seedCampaign(phones(3), { concurrency: 3 });
    for (const { orgId } of [first, second]) {
      await handle!.db.update(phoneNumber).set({ provider: 'telnyx' }).where(eq(phoneNumber.organisationId, orgId));
      await handle!.db.insert(creditAccount).values({ organisationId: orgId, balanceUnits: 1000 * CREDIT_UNITS });
    }
    const real = { ...ctx!.config, TELEPHONY_PROVIDER: 'telnyx', TELNYX_API_KEY: 'test', TELNYX_CONNECTION_ID: 'test' };
    // A call from another workspace holds the only voice agent, so neither campaign may dial.
    const elsewhere = `call_${randomUUID()}`;
    await handle!.db.insert(callAttempt).values({
      id: elsewhere,
      organisationId: first.orgId,
      idempotencyKey: elsewhere,
      state: 'IN_PROGRESS',
      provider: 'plivo',
    });
    const spy = vi.spyOn(factory, 'createTelephony').mockReturnValue(new FakeTelephony());
    try {
      await fillLines(handle!.db as never, { ...real, MAX_CONCURRENT_CALLS: 1 }, { now: OPEN });
      expect(await attempts(first.campaignId)).toHaveLength(0);
      expect(await attempts(second.campaignId)).toHaveLength(0);
      await handle!.db.update(callAttempt).set({ state: 'COMPLETED' }).where(eq(callAttempt.id, elsewhere));

      await fillLines(handle!.db as never, { ...real, MAX_CONCURRENT_CALLS: 1_000_000 }, { now: OPEN });
    } finally {
      spy.mockRestore();
    }
    const placed = [...(await attempts(first.campaignId)), ...(await attempts(second.campaignId))].sort(
      (a, b) => +a.createdAt - +b.createdAt,
    );
    expect(placed).toHaveLength(6);
    // Lines go to each campaign in turn, so a long list cannot starve a short one.
    expect(new Set(placed.slice(0, 2).map((call) => call.campaignId)).size).toBe(2);
  });

  it('gives a freed line to the campaign with the fewest calls in progress', async ({ skip }) => {
    if (!ctx) skip();
    const busy = await seedCampaign(phones(3));
    const config = { ...ctx!.config, MAX_CONCURRENT_CALLS: 1_000_000 };
    await fillLines(handle!.db as never, config, { campaignId: busy.campaignId, now: OPEN });
    await handle!.db.update(campaign).set({ concurrency: 3 }).where(eq(campaign.id, busy.campaignId));
    const idle = await seedCampaign(phones(2), { concurrency: 3 });
    await fillLines(handle!.db as never, config, { now: OPEN });
    const [idleFirst] = (await attempts(idle.campaignId)).sort((a, b) => +a.createdAt - +b.createdAt);
    const busySecond = (await attempts(busy.campaignId)).sort((a, b) => +a.createdAt - +b.createdAt)[1];
    expect(+idleFirst!.createdAt).toBeLessThanOrEqual(+busySecond!.createdAt);
  });

  it('parks contacts outside their hours so later passes skip them, then calls them when they open', async ({ skip }) => {
    if (!ctx) skip();
    const { campaignId } = await seedCampaign(phones(2));
    await handle!.db
      .update(campaign)
      .set({ scheduleJson: { daysOfWeek: [1], startHour: 10, endHour: 18 } })
      .where(eq(campaign.id, campaignId));
    // 04:00 in New York: nobody may be called, and the campaign must keep waiting rather than complete.
    const night = new Date('2026-09-07T08:00:00.000Z');
    await fillLines(handle!.db as never, ctx!.config, { campaignId, now: night });
    expect(await attempts(campaignId)).toHaveLength(0);
    expect((await statusOf(campaignId)).status).toBe('RUNNING');
    const parked = await contactsOf(campaignId);
    expect(parked.every((c) => c.nextAttemptAt?.toISOString() === '2026-09-07T14:00:00.000Z')).toBe(true);

    await fillLines(handle!.db as never, ctx!.config, { campaignId, now: new Date('2026-09-07T14:00:00.000Z') });
    expect(await attempts(campaignId)).toHaveLength(1);
  });

  it('skips opted-out contacts and keeps dialling in the same pass', async ({ skip }) => {
    if (!ctx) skip();
    const numbers = phones(3);
    const { orgId, campaignId } = await seedCampaign(numbers);
    await handle!.db.insert(suppressionEntry).values({
      id: `sup_${randomUUID()}`,
      organisationId: orgId,
      phoneHash: hmacPhone(numbers[0]!, ctx!.config.PHONE_HMAC_KEY),
      scope: 'global',
      reason: 'caller_opt_out',
    });
    await fillLines(handle!.db as never, ctx!.config, { campaignId, now: OPEN });
    vi.useFakeTimers({ now: OPEN, toFake: ['Date'] });
    try {
      for (let call = live(await attempts(campaignId))[0]; call; call = live(await attempts(campaignId))[0])
        await hangUp(call.id);
    } finally {
      vi.useRealTimers();
    }
    expect(await attempts(campaignId)).toHaveLength(2);
    const entries = await contactsOf(campaignId);
    expect(entries.filter((e) => e.status === 'SUPPRESSED')).toHaveLength(1);
    expect(entries.find((e) => e.status === 'SUPPRESSED')?.terminalOutcome).toBe('opted_out');
    expect((await statusOf(campaignId)).status).toBe('COMPLETED');
  });

  it('pauses with a reason instead of burning the list when starts keep failing', async ({ skip }) => {
    if (!ctx) skip();
    const { campaignId } = await seedCampaign(phones(10));
    const fake = new FakeTelephony();
    vi.spyOn(fake, 'startOutboundCall').mockRejectedValue(new Error('telnyx_request_failed:403:10010:Not allowed'));
    const spy = vi.spyOn(factory, 'createTelephony').mockReturnValue(fake);
    try {
      await fillLines(handle!.db as never, ctx!.config, { campaignId, now: OPEN });
    } finally {
      spy.mockRestore();
    }
    const row = await statusOf(campaignId);
    expect(row.status).toBe('PAUSED');
    expect(row.pauseReason).toContain('Not allowed');
    expect(await attempts(campaignId)).toHaveLength(3);
    expect((await contactsOf(campaignId)).filter((c) => c.status === 'PENDING')).toHaveLength(7);
  });

  it('puts a rate limited contact back and retries it', async ({ skip }) => {
    if (!ctx) skip();
    const { campaignId } = await seedCampaign(phones(1));
    const fake = new FakeTelephony();
    const start = vi
      .spyOn(fake, 'startOutboundCall')
      .mockRejectedValueOnce(new Error('plivo_request_failed:429'))
      .mockResolvedValueOnce({ providerCallId: 'accepted', status: 'initiated' });
    const spy = vi.spyOn(factory, 'createTelephony').mockReturnValue(fake);
    try {
      await fillLines(handle!.db as never, ctx!.config, { campaignId, now: OPEN });
    } finally {
      spy.mockRestore();
    }
    expect(start).toHaveBeenCalledTimes(2);
    const calls = (await attempts(campaignId)).sort((a, b) => a.attemptNo - b.attemptNo);
    expect(calls.map((c) => c.state)).toEqual(['CANCELLED', 'REQUESTED']);
    expect((await contactsOf(campaignId))[0]!.status).toBe('IN_PROGRESS');
  });

  it('pauses when the workspace runs out of credits and leaves the contact to call later', async ({ skip }) => {
    if (!ctx) skip();
    const { orgId, campaignId } = await seedCampaign(phones(2));
    await handle!.db.update(phoneNumber).set({ provider: 'telnyx' }).where(eq(phoneNumber.organisationId, orgId));
    await handle!.db.insert(creditAccount).values({ organisationId: orgId, balanceUnits: 0 });
    const config = {
      ...ctx!.config,
      TELEPHONY_PROVIDER: 'telnyx',
      TELNYX_API_KEY: 'test',
      TELNYX_CONNECTION_ID: 'test',
      TELNYX_FROM_NUMBER: '+16465551000',
      MAX_CONCURRENT_CALLS: 1_000_000,
    };
    await fillLines(handle!.db as never, config, { campaignId, now: OPEN });
    const row = await statusOf(campaignId);
    expect(row.status).toBe('PAUSED');
    expect(row.pauseReason).toContain('credits');
    expect(await attempts(campaignId)).toHaveLength(0);
    expect((await contactsOf(campaignId)).every((c) => c.status === 'PENDING')).toBe(true);
    await handle!.db
      .update(creditAccount)
      .set({ balanceUnits: 100 * CREDIT_UNITS })
      .where(eq(creditAccount.organisationId, orgId));
  });

  it('frees a line whose final callback never arrived, so the campaign still finishes', async ({ skip }) => {
    if (!ctx) skip();
    const { campaignId } = await seedCampaign(phones(2));
    await fillLines(handle!.db as never, ctx!.config, { campaignId, now: OPEN });
    const [stuck] = await attempts(campaignId);
    // Ringing with no callback, ten minutes after it was created. The carrier says it finished unanswered.
    await handle!.db
      .update(callAttempt)
      .set({ state: 'RINGING', createdAt: new Date(OPEN.getTime() - 10 * 60_000) })
      .where(eq(callAttempt.id, stuck!.id));
    const fake = new FakeTelephony();
    vi.spyOn(fake, 'getCall').mockResolvedValue({ providerCallId: 'x', status: 'completed', durationSeconds: 0, recordingAvailable: false });
    const spy = vi.spyOn(factory, 'createTelephony').mockReturnValue(fake);
    try {
      await campaignHeartbeat(handle!.db as never, ctx!.config, { campaignId, now: OPEN });
    } finally {
      spy.mockRestore();
    }
    const calls = await attempts(campaignId);
    expect(calls.find((c) => c.id === stuck!.id)?.state).toBe('NO_ANSWER');
    expect((await contactsOf(campaignId)).find((c) => c.lastCallId === stuck!.id)?.terminalOutcome).toBe('no_answer');
    // The freed line went to the next contact.
    expect(live(calls)).toHaveLength(1);
  });

  it('does not double analyse a call and marks its row changed', async ({ skip }) => {
    if (!ctx) skip();
    const { orgId, campaignId } = await seedCampaign(phones(1));
    await fillLines(handle!.db as never, ctx!.config, { campaignId, now: OPEN });
    const [call] = await attempts(campaignId);
    await handle!.db.insert(callTurn).values({
      id: `trn_${randomUUID()}`,
      callId: call!.id,
      organisationId: orgId,
      sequenceNo: 1,
      speaker: 'caller',
      verbatimText: 'Four out of five, resolved, confirmed',
    });
    await handle!.db
      .update(callAttempt)
      .set({ state: 'COMPLETED', endedAt: new Date() })
      .where(eq(callAttempt.id, call!.id));
    const before = (await contactsOf(campaignId))[0]!.updatedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const results = await Promise.all([
      analyzeCall(handle!.db as never, call!.id),
      analyzeCall(handle!.db as never, call!.id),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await handle!.db.select().from(feedbackResult).where(eq(feedbackResult.callId, call!.id))).toHaveLength(1);
    expect((await contactsOf(campaignId))[0]!.updatedAt.getTime()).toBeGreaterThan(before.getTime());
  });
});

describe('upgrading from the old dialer (postgres)', () => {
  it('pauses campaigns stalled before the upgrade once, so nobody is called by a deploy', async ({ skip }) => {
    if (!ctx) skip();
    const { campaignId } = await seedCampaign(phones(2));
    // Contacts the old dialer queued have no position.
    await handle!.db.update(campaignContact).set({ position: 0 }).where(eq(campaignContact.campaignId, campaignId));
    const migration = readFileSync(
      new URL('../../../packages/database/drizzle/0007_campaign_dialer.sql', import.meta.url),
      'utf8',
    );
    await handle!.client.unsafe(migration);
    expect(await statusOf(campaignId)).toMatchObject({ status: 'PAUSED', pauseReason: expect.stringContaining('Resume') });
    expect((await contactsOf(campaignId)).every((c) => c.position > 0)).toBe(true);
    // Resuming sticks, even when migrations run again on a later deploy.
    await handle!.db.update(campaign).set({ status: 'RUNNING', pauseReason: null }).where(eq(campaign.id, campaignId));
    await handle!.client.unsafe(migration);
    expect((await statusOf(campaignId)).status).toBe('RUNNING');
    await handle!.db.update(campaign).set({ status: 'CANCELLED' }).where(eq(campaign.id, campaignId));
  });
});

describe('campaign routes (postgres)', () => {
  async function owner() {
    const registered = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: `dialer-${randomUUID()}@voice.test`,
        password: 'test-password',
        name: 'Owner',
        organisationName: 'Dialer',
      },
    });
    const value = sessionCookie(registered);
    const cookies = { voice_session: value! };
    const me = await ctx!.app.inject({ method: 'GET', url: '/api/v1/me', cookies });
    return { cookies, organisationId: me.json().organisationId as string };
  }

  it('flips to running at once, dials behind the response, and streams only changed rows', async ({ skip }) => {
    if (!ctx) skip();
    const { cookies, organisationId } = await owner();
    const { campaignId, orgId } = await seedCampaign(phones(2), { status: 'DRAFT' });
    await handle!.db.update(campaign).set({ organisationId }).where(eq(campaign.id, campaignId));
    await handle!.db.update(contactList).set({ organisationId }).where(eq(contactList.organisationId, orgId));
    await handle!.db.update(phoneNumber).set({ organisationId }).where(eq(phoneNumber.organisationId, orgId));
    await handle!.db.update(agentVersion).set({ organisationId }).where(eq(agentVersion.organisationId, orgId));
    await handle!.db.update(agent).set({ organisationId }).where(eq(agent.organisationId, orgId));
    await handle!.db.update(contact).set({ organisationId }).where(eq(contact.organisationId, orgId));
    await handle!.db.update(campaignContact).set({ organisationId }).where(eq(campaignContact.campaignId, campaignId));
    await handle!.db.update(campaign).set({ scheduleJson: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6], startHour: 8, endHour: 21 } }).where(eq(campaign.id, campaignId));

    const setup = await ctx!.app.inject({ method: 'GET', url: '/api/v1/campaigns/setup', cookies });
    expect(setup.statusCode).toBe(200);
    expect(setup.json().agents[0].versionId).toMatch(/^ver_/);
    expect(setup.json().lists).toHaveLength(1);

    const started = await ctx!.app.inject({ method: 'POST', url: `/api/v1/campaigns/${campaignId}/start`, cookies, payload: {} });
    expect(started.json()).toEqual({ status: 'RUNNING' });
    await backgroundSettled();

    const first = await ctx!.app.inject({ method: 'GET', url: `/api/v1/campaigns/${campaignId}/live`, cookies });
    expect(first.statusCode).toBe(200);
    expect(first.json().status).toBe('RUNNING');
    expect(first.json().rows).toEqual([]);

    const longAgo = new Date(Date.now() - 60_000).toISOString();
    const changed = await ctx!.app.inject({ method: 'GET', url: `/api/v1/campaigns/${campaignId}/live?since=${longAgo}`, cookies });
    expect(changed.json().rows).toHaveLength(2);
    await backgroundSettled();

    const later = new Date(Date.now() + 60_000).toISOString();
    const quiet = await ctx!.app.inject({ method: 'GET', url: `/api/v1/campaigns/${campaignId}/live?since=${later}`, cookies });
    expect(quiet.json().rows).toEqual([]);
    await backgroundSettled();

    const list = await ctx!.app.inject({ method: 'GET', url: '/api/v1/campaigns', cookies });
    expect(list.json().campaigns[0].progress.total).toBe(2);

    // Another workspace cannot watch this campaign.
    const stranger = await owner();
    const denied = await ctx!.app.inject({ method: 'GET', url: `/api/v1/campaigns/${campaignId}/live`, cookies: stranger.cookies });
    expect(denied.statusCode).toBe(404);
  });

  it('flags review needs on the live row', async ({ skip }) => {
    if (!ctx) skip();
    const { cookies, organisationId } = await owner();
    const { campaignId, orgId } = await seedCampaign(phones(1));
    await handle!.db.update(campaign).set({ organisationId }).where(eq(campaign.id, campaignId));
    await handle!.db.update(campaignContact).set({ organisationId }).where(eq(campaignContact.campaignId, campaignId));
    await handle!.db.update(contact).set({ organisationId }).where(eq(contact.organisationId, orgId));
    await handle!.db.update(agentVersion).set({ organisationId }).where(eq(agentVersion.organisationId, orgId));
    await handle!.db.update(agent).set({ organisationId }).where(eq(agent.organisationId, orgId));
    await handle!.db.update(phoneNumber).set({ organisationId }).where(eq(phoneNumber.organisationId, orgId));
    await fillLines(handle!.db as never, ctx!.config, { campaignId, now: OPEN });
    const [call] = await attempts(campaignId);
    await handle!.db.update(callAttempt).set({ organisationId }).where(eq(callAttempt.id, call!.id));
    await handle!.db.insert(reviewTask).values({
      id: `rvt_${randomUUID()}`,
      organisationId,
      callId: call!.id,
      reason: 'CRITICAL_VALUE_CONTRADICTION',
      priority: 90,
      status: 'open',
    });
    const res = await ctx!.app.inject({ method: 'GET', url: `/api/v1/campaigns/${campaignId}/results`, cookies });
    expect(res.json().rows[0].flags).toEqual(['Answers contradict']);
    await backgroundSettled();
  });

  let seeded = 0;
  /** A seeded campaign moved into the owner's workspace, after campaigns used `lists` other lists this month. */
  async function ownedCampaign(organisationId: string, { status = 'DRAFT', lists = 0, credits = 0 } = {}) {
    const { db } = handle!;
    seeded += 1;
    const { campaignId, orgId } = await seedCampaign([`+1212666${String(1000 + seeded)}`], { status });
    for (const table of [campaign, contactList, phoneNumber, agentVersion, agent, contact])
      await db.update(table).set({ organisationId }).where(eq(table.organisationId, orgId));
    await db.update(campaignContact).set({ organisationId }).where(eq(campaignContact.campaignId, campaignId));
    const { month } = await crmUsage(db as never, organisationId);
    for (let i = 0; i < lists; i++)
      await db.insert(contactListUse).values({
        id: `clu_${randomUUID()}`,
        organisationId,
        contactListId: `earlier_${randomUUID()}`,
        month,
        campaignId: `earlier_${randomUUID()}`,
      });
    await db.insert(creditAccount).values({ organisationId }).onConflictDoNothing();
    await setCredits(organisationId, credits);
    return { campaignId, month };
  }
  async function setCredits(organisationId: string, credits: number) {
    await handle!.db
      .update(creditAccount)
      .set({ balanceUnits: credits * CREDIT_UNITS })
      .where(eq(creditAccount.organisationId, organisationId));
  }
  async function balanceOf(organisationId: string) {
    const [account] = await handle!.db.select().from(creditAccount).where(eq(creditAccount.organisationId, organisationId));
    return account!.balanceUnits / CREDIT_UNITS;
  }
  const act = (cookies: Record<string, string>, campaignId: string, action: string) =>
    ctx!.app.inject({ method: 'POST', url: `/api/v1/campaigns/${campaignId}/${action}`, cookies, payload: {} });

  it('deducts the monthly CRM fee when campaigns use an 11th list, once, and shows it everywhere', async ({ skip }) => {
    if (!ctx) skip();
    const { cookies, organisationId } = await owner();
    const { campaignId, month } = await ownedCampaign(organisationId, { lists: 10, credits: 100 });

    // Not enough to cover the fee: the start is refused like any out-of-credits start, and counts nothing.
    const refused = await act(cookies, campaignId, 'start');
    expect(refused.statusCode).toBe(402);
    expect(refused.json().error).toMatch(/600-credit monthly CRM management fee\. Add credits/);
    expect((await statusOf(campaignId)).status).toBe('DRAFT');
    expect((await crmUsage(handle!.db as never, organisationId)).lists).toBe(10);
    expect(await balanceOf(organisationId)).toBe(100);

    await setCredits(organisationId, 1000);
    const started = await act(cookies, campaignId, 'start');
    expect(started.json()).toEqual({
      status: 'RUNNING',
      crmFee: { month, lists: 11, feeCharged: true, feeDue: false },
    });
    await backgroundSettled();
    expect(await balanceOf(organisationId)).toBe(400);

    // A page still showing the old status presses start again: it just says the campaign is running.
    const again = await act(cookies, campaignId, 'start');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ status: 'RUNNING' });
    expect(await balanceOf(organisationId)).toBe(400);
    const charges = await handle!.db.select().from(creditLedger).where(eq(creditLedger.reference, `crm-fee:${month}`));
    expect(charges.filter((row) => row.organisationId === organisationId)).toHaveLength(1);

    const lists = (await ctx!.app.inject({ method: 'GET', url: '/api/v1/contact-lists', cookies })).json();
    expect(lists.crmUsage).toMatchObject({ month, lists: 11, freeLists: 10, feeCredits: 600, charged: true });
    expect(lists.crmUsage.listIds).toContain(lists.lists[0].id);
    const usage = (await ctx!.app.inject({ method: 'GET', url: '/api/v1/crm-usage', cookies })).json();
    expect(usage).toMatchObject({ lists: 11, charged: true });
    const plan = (await ctx!.app.inject({ method: 'GET', url: '/api/v1/plan', cookies })).json();
    expect(plan.crmFees).toEqual([expect.objectContaining({ month, credits: 600 })]);
    const analytics = (await ctx!.app.inject({ method: 'GET', url: '/api/v1/analytics/overview', cookies })).json();
    expect(analytics.creditUsage).toMatchObject({ crm: 600 });
    await act(cookies, campaignId, 'cancel');
    await backgroundSettled();
  });

  it('charges for lists carried over from last month when a campaign or list changes, with no scheduled job', async ({ skip }) => {
    if (!ctx) skip();
    const { cookies, organisationId } = await owner();
    const { month } = await ownedCampaign(organisationId, { credits: 1000 });
    const carried = Array.from({ length: 11 }, () => `cmp_${randomUUID().replaceAll('-', '').slice(0, 16)}`);
    for (const id of carried)
      await handle!.db.insert(campaign).values({
        id,
        organisationId,
        name: 'Still running from last month',
        status: 'SCHEDULED',
        contactListId: `lst_${randomUUID()}`,
      });
    try {
      expect(await balanceOf(organisationId)).toBe(1000);
      // Renaming a list is enough: the check runs on list changes, not only on launches.
      const [list] = await handle!.db.select().from(contactList).where(eq(contactList.organisationId, organisationId));
      const rename = (name: string) =>
        ctx!.app.inject({ method: 'PATCH', url: `/api/v1/contact-lists/${list!.id}`, cookies, payload: { name } });
      const renamed = await rename('Renamed list');
      expect(renamed.statusCode, renamed.body).toBe(200);
      expect(await balanceOf(organisationId)).toBe(400);
      expect((await crmUsage(handle!.db as never, organisationId)).charged).toBe(true);

      // Checking again finds this month already paid.
      expect((await rename('Renamed again')).statusCode).toBe(200);
      expect(await balanceOf(organisationId)).toBe(400);
      const charges = await handle!.db.select().from(creditLedger).where(eq(creditLedger.reference, `crm-fee:${month}`));
      expect(charges.filter((row) => row.organisationId === organisationId)).toHaveLength(1);
    } finally {
      for (const id of carried) await handle!.db.update(campaign).set({ status: 'CANCELLED' }).where(eq(campaign.id, id));
    }
  });

  it('rolls a call-again run back when the CRM fee it would add cannot be covered', async ({ skip }) => {
    if (!ctx) skip();
    const { cookies, organisationId } = await owner();
    const { campaignId } = await ownedCampaign(organisationId, { status: 'COMPLETED', lists: 10, credits: 10 });
    await handle!.db
      .update(campaignContact)
      .set({ status: 'FAILED', terminalOutcome: 'no_answer' })
      .where(eq(campaignContact.campaignId, campaignId));

    const refused = await act(cookies, campaignId, 'rerun');
    expect(refused.statusCode).toBe(402);
    expect((await statusOf(campaignId)).status).toBe('COMPLETED');
    expect((await contactsOf(campaignId))[0]!.status).toBe('FAILED');
    expect((await crmUsage(handle!.db as never, organisationId)).lists).toBe(10);

    await setCredits(organisationId, 700);
    const again = await act(cookies, campaignId, 'rerun');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: 'RUNNING', queued: 1, crmFee: { lists: 11, feeCharged: true } });
    await backgroundSettled();
    expect(await balanceOf(organisationId)).toBeLessThanOrEqual(100);
    await act(cookies, campaignId, 'cancel');
    await backgroundSettled();
  });

  it('says in words why a campaign cannot do what was asked, and repeats are not errors', async ({ skip }) => {
    if (!ctx) skip();
    const { cookies, organisationId } = await owner();
    const draft = await ownedCampaign(organisationId, { credits: 1000 });
    const paused = await act(cookies, draft.campaignId, 'pause');
    expect(paused.statusCode).toBe(409);
    expect(paused.json()).toMatchObject({
      error: 'This campaign is not calling, so there is nothing to pause.',
      code: 'illegal_transition',
    });
    expect((await act(cookies, draft.campaignId, 'resume')).json().error).toBe(
      'This campaign has not started yet. Start it instead.',
    );

    const done = await ownedCampaign(organisationId, { status: 'COMPLETED', credits: 1000 });
    expect((await act(cookies, done.campaignId, 'start')).json().error).toBe(
      'This campaign has already finished. Use Call again to reach the people it missed.',
    );
    const stopped = await ownedCampaign(organisationId, { status: 'CANCELLED', credits: 1000 });
    const cancelAgain = await act(cookies, stopped.campaignId, 'cancel');
    expect(cancelAgain.statusCode).toBe(200);
    expect(cancelAgain.json()).toEqual({ status: 'CANCELLED' });
  });

  it('accepts the heartbeat with the internal token or the cron secret, and nothing else', async ({ skip }) => {
    if (!ctx) skip();
    const url = '/api/v1/internal/campaigns/tick';
    expect((await ctx!.app.inject({ method: 'POST', url })).statusCode).toBe(401);
    expect((await ctx!.app.inject({ method: 'GET', url, headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
    vi.stubEnv('CRON_SECRET', 'cron-secret');
    try {
      const viaCron = await ctx!.app.inject({ method: 'GET', url, headers: { authorization: 'Bearer cron-secret' } });
      expect(viaCron.statusCode).toBe(200);
    } finally {
      vi.unstubAllEnvs();
    }
    const viaToken = await ctx!.app.inject({ method: 'POST', url, headers: { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN } });
    expect(viaToken.statusCode).toBe(200);
  });
});
