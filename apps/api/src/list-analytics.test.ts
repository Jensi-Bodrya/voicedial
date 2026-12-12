import { agentBusinessFixture } from '@voice/test-fixtures';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  callAttempt,
  callTurn,
  contact,
  createDb,
  feedbackResult,
  qualityScore,
  reviewTask,
  suppressionEntry,
  usageLedgerEntry,
} from '@voice/database';
import { sessionCookie, tryCreateTestApp, type TestApp } from './test-app.js';

let ctx: TestApp | undefined;
let pg: ReturnType<typeof createDb> | undefined;
let sid = '';
let orgId = '';
const tag = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;

beforeAll(async () => {
  ctx = await tryCreateTestApp();
  if (!ctx) return;
  pg = createDb(process.env.TEST_DATABASE_URL!);
  const db = pg.db;
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      email: `paging-${tag}@voice.test`,
      password: 'test-password',
      name: 'Paging Owner',
      organisationName: 'Paging Org',
    },
  });
  sid = sessionCookie(res)!;
  orgId = res.json().organisationId as string;

  const base = Date.UTC(2026, 0, 1);
  const callId = (i: number) => `call_${tag}_${i}`;
  const calls = Array.from({ length: 7 }, (_, i) => ({
    id: callId(i),
    organisationId: orgId,
    idempotencyKey: `idem_${tag}_${i}`,
    direction: i === 6 ? 'BROWSER_TEST' : 'OUTBOUND',
    state: i < 2 ? 'IN_PROGRESS' : 'COMPLETED',
    answeredAt: i % 2 === 0 ? new Date(base) : null,
    // Two calls share a timestamp so the cursor must break ties by id.
    createdAt: new Date(base + Math.min(i, 5) * 60_000),
  }));
  await db.insert(callAttempt).values(calls);
  await db.insert(callTurn).values([
    { id: `turn_${tag}_0`, callId: callId(0), organisationId: orgId, sequenceNo: 1, speaker: 'agent', language: 'hi-IN', latencyJson: { eos_to_audio_ms: 400, llm_first_delta_ms: 200 } },
    { id: `turn_${tag}_1`, callId: callId(0), organisationId: orgId, sequenceNo: 2, speaker: 'agent', language: 'en-IN', latencyJson: { eos_to_audio_ms: 800 } },
    { id: `turn_${tag}_2`, callId: callId(2), organisationId: orgId, sequenceNo: 1, speaker: 'user', language: 'hi-IN', latencyJson: { eos_to_audio_ms: 'bad', x: -1 } },
    { id: `turn_${tag}_3`, callId: callId(6), organisationId: orgId, sequenceNo: 1, speaker: 'user', language: 'gu-IN', latencyJson: { eos_to_audio_ms: 9000 } },
  ]);
  await db.insert(usageLedgerEntry).values([
    { id: `use_${tag}_0`, organisationId: orgId, callId: callId(0), provider: 'p', category: 'stt', quantity: 1, unit: 's', price: 1, cost: 2.5 },
    { id: `use_${tag}_1`, organisationId: orgId, callId: callId(2), provider: 'p', category: 'tts', quantity: 1, unit: 's', price: 1, cost: 1.5 },
    { id: `use_${tag}_2`, organisationId: orgId, callId: callId(2), provider: 'p', category: 'stt', quantity: 1, unit: 's', price: 1, cost: 1 },
    { id: `use_${tag}_3`, organisationId: orgId, callId: callId(6), provider: 'p', category: 'stt', quantity: 1, unit: 's', price: 1, cost: 100 },
    { id: `use_${tag}_4`, organisationId: orgId, callId: null, provider: 'p', category: 'number', quantity: 1, unit: 'm', price: 1, cost: 50 },
  ]);
  await db.insert(feedbackResult).values([
    { id: `fbr_${tag}_0`, callId: callId(0), organisationId: orgId, usable: true },
    { id: `fbr_${tag}_1`, callId: callId(2), organisationId: orgId, usable: false },
    { id: `fbr_${tag}_2`, callId: callId(6), organisationId: orgId, usable: true },
  ]);
  await db.insert(qualityScore).values([
    { id: `qs_${tag}_0`, organisationId: orgId, callId: callId(0) },
    { id: `qs_${tag}_1`, organisationId: orgId, callId: callId(2) },
    { id: `qs_${tag}_2`, organisationId: orgId, callId: callId(6) },
  ]);
  await db.insert(reviewTask).values(
    Array.from({ length: 5 }, (_, i) => ({
      id: `rev_${tag}_${i}`,
      organisationId: orgId,
      callId: callId(i === 4 ? 6 : 0),
      reason: 'low_confidence',
      priority: i < 2 ? 90 : 50,
      status: i === 3 ? 'completed' : 'open',
    })),
  );
  await db.insert(suppressionEntry).values(
    Array.from({ length: 3 }, (_, i) => ({
      id: `sup_${tag}_${i}`,
      organisationId: orgId,
      phoneHash: `hash_${tag}_${i}`,
      reason: 'opt_out',
      createdAt: new Date(base + i * 1000),
    })),
  );
  await db.insert(contact).values(
    Array.from({ length: 5 }, (_, i) => ({
      id: `con_${tag}_${i}`,
      organisationId: orgId,
      phoneE164Encrypted: 'x',
      phoneHash: `chash_${tag}_${i}`,
      name: `C${i}`,
      createdAt: new Date(base + (i % 3) * 1000),
    })),
  );
}, 60_000);

afterAll(async () => {
  await pg?.client.end();
  await ctx?.close();
});

async function get(url: string) {
  const res = await ctx!.app.inject({ method: 'GET', url, cookies: { voice_session: sid } });
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function pageAll(path: string, key: string, limit: number) {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const sep = path.includes('?') ? '&' : '?';
    const body = await get(
      `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    expect(body[key].length).toBeLessThanOrEqual(limit);
    ids.push(...body[key].map((row: { id: string }) => row.id));
    cursor = body.nextCursor;
    pages += 1;
  } while (cursor && pages < 20);
  return { ids, pages };
}

describe('list paging', () => {
  it('pages calls newest first without gaps or repeats', async ({ skip }) => {
    if (!ctx) skip();
    const full = await get('/api/v1/calls');
    expect(full.calls.map((c: { id: string }) => c.id)).toHaveLength(6);
    expect(full.nextCursor).toBeNull();
    const { ids, pages } = await pageAll('/api/v1/calls', 'calls', 2);
    expect(pages).toBe(3);
    expect(ids).toEqual(full.calls.map((c: { id: string }) => c.id));
    expect(ids[0]).toBe(`call_${tag}_5`);
  });

  it('pages contacts and suppression entries', async ({ skip }) => {
    if (!ctx) skip();
    const contacts = await pageAll('/api/v1/contacts', 'contacts', 2);
    expect(new Set(contacts.ids).size).toBe(5);
    expect(contacts.ids).toHaveLength(5);
    const first = await get('/api/v1/contacts?limit=1');
    expect(first.contacts[0]).toEqual(
      expect.objectContaining({ id: expect.any(String), name: expect.any(String) }),
    );
    const sup = await pageAll('/api/v1/suppression', 'entries', 2);
    expect(sup.ids).toEqual([`sup_${tag}_2`, `sup_${tag}_1`, `sup_${tag}_0`]);
  });

  it('pages review tasks by priority and filters by status', async ({ skip }) => {
    if (!ctx) skip();
    const all = await pageAll('/api/v1/review-tasks', 'tasks', 2);
    expect(all.ids).toHaveLength(5);
    expect(all.ids.slice(0, 2).sort()).toEqual([`rev_${tag}_0`, `rev_${tag}_1`]);
    const open = await get('/api/v1/review-tasks?status=open');
    expect(open.tasks.map((t: { id: string }) => t.id)).not.toContain(`rev_${tag}_3`);
    expect(open.tasks).toHaveLength(4);
  });

  it('rejects a malformed cursor', async ({ skip }) => {
    if (!ctx) skip();
    const res = await ctx!.app.inject({
      method: 'GET',
      url: '/api/v1/calls?cursor=garbage',
      cookies: { voice_session: sid },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('analytics', () => {
  it('overview excludes browser tests and unattached usage', async ({ skip }) => {
    if (!ctx) skip();
    const body = await get('/api/v1/analytics/overview');
    expect(body).toMatchObject({
      attempts: 6,
      answerRate: 0.5,
      usableCompletionRate: 1 / 3,
      costPerAnswered: 5 / 3,
      costPerTrustworthy: 5,
      optOuts: 3,
      totalCost: 5,
    });
  });

  it('conversation quality uses phone-call turns only', async ({ skip }) => {
    if (!ctx) skip();
    const body = await get('/api/v1/analytics/conversation-quality');
    expect(body.samples).toBe(2);
    expect(body.reviewRate).toBe(2);
    expect(body.stageLatency.eos_to_audio_ms.samples).toBe(2);
    expect(body.stageLatency.llm_first_delta_ms).toMatchObject({ samples: 1, p50: 200 });
    expect(body.stageLatency.x).toBeUndefined();
    expect(body.p50Latency).toBe(body.stageLatency.eos_to_audio_ms.p50);
  });

  it('languages and costs', async ({ skip }) => {
    if (!ctx) skip();
    expect((await get('/api/v1/analytics/languages')).counts).toEqual({ 'hi-IN': 2, 'en-IN': 1 });
    expect(await get('/api/v1/analytics/costs')).toEqual({
      byCategory: { stt: 3.5, tts: 1.5 },
      total: 5,
    });
  });

  it('agent list carries the latest published version', async ({ skip }) => {
    if (!ctx) skip();
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies: { voice_session: sid },
      payload: { name: 'Paging agent', templateKey: 'customer_feedback', business: agentBusinessFixture },
    });
    expect(created.statusCode).toBe(200);
    const body = await get('/api/v1/agents');
    const row = body.agents.find((a: { id: string }) => a.id === created.json().id);
    expect(row).toMatchObject({ name: 'Paging agent' });
    expect(row).toHaveProperty('publishedVersionId');
    expect(row).not.toHaveProperty('currentDraftJson');
  });
});
