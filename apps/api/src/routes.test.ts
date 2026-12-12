import { agentBusinessFixture } from '@voice/test-fixtures';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CUSTOMER_FEEDBACK_GOAL } from '@voice/contracts';
import { exotelStatusCallback } from '@voice/test-fixtures';
import { eq } from 'drizzle-orm';
import {
  callAttempt,
  callDialogueState,
  createDb,
  providerSession,
  recording,
  evaluationDatasetItem,
  feedbackFieldResult,
  feedbackResult,
  reviewEvent,
  reviewTask,
} from '@voice/database';
import { sessionCookie, tryCreateTestApp, type TestApp } from './test-app.js';

let ctx: TestApp | undefined;

beforeAll(async () => {
  ctx = await tryCreateTestApp();
}, 60_000);

afterAll(async () => {
  await ctx?.close();
});

describe('api routes (postgres inject)', () => {
  it('returns 401 for invalid login', async ({ skip }) => {
    if (!ctx) skip();
    const res = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'nobody@voice.test', password: 'wrong' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: 'invalid_credentials' });
  });

  it('returns 401 for unauthenticated console routes', async ({ skip }) => {
    if (!ctx) skip();
    const res = await ctx!.app.inject({ method: 'GET', url: '/api/v1/me' });
    expect(res.statusCode).toBe(401);
  });

  it('isolates tenants: org B cannot read org A agents', async ({ skip }) => {
    if (!ctx) skip();
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const orgA = await register(`owner-a-${suffix}@voice.test`, 'Org A');
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies: { voice_session: orgA.sid },
      payload: {
        name: 'Feedback A',
        templateKey: 'customer_feedback',
        business: { ...agentBusinessFixture, useCase: 'customer_feedback' },
      },
    });
    expect(created.statusCode).toBe(200);
    const agentId = created.json().id as string;

    const orgB = await register(`owner-b-${suffix}@voice.test`, 'Org B');
    const cross = await ctx!.app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agentId}`,
      cookies: { voice_session: orgB.sid },
    });
    expect(cross.statusCode).toBe(404);
    expect(cross.json()).toMatchObject({ error: 'not_found' });
    const crossKnowledge = await ctx!.app.inject({ method: 'POST', url: `/api/v1/agents/${agentId}/knowledge`, cookies: { voice_session: orgB.sid }, payload: { title: 'Foreign facts', questionPatterns: ['price'], approvedAnswer: 'Invented business facts' } });
    expect(crossKnowledge.statusCode).toBe(404);
  });

  it('rejects an incomplete campaign before saving demo defaults', async ({ skip }) => {
    if (!ctx) skip();
    const { sid } = await register(`cmp-${Date.now()}@voice.test`, 'Campaign Org');
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/campaigns',
      cookies: { voice_session: sid },
      payload: { name: 'Incomplete campaign' },
    });
    expect(created.statusCode).toBe(400);
    const listed = await ctx!.app.inject({
      method: 'GET',
      url: '/api/v1/campaigns',
      cookies: { voice_session: sid },
    });
    expect(listed.json().campaigns).toHaveLength(0);
  });

  it('runs a sandbox conversation with fake caller turns', async ({ skip }) => {
    if (!ctx) skip();
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { sid } = await register(`sbx-${suffix}@voice.test`, 'Sandbox Org');
    const agent = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies: { voice_session: sid },
      payload: {
        name: 'Sandbox agent',
        templateKey: 'customer_feedback',
        business: { ...agentBusinessFixture, useCase: 'customer_feedback' },
      },
    });
    const id = agent.json().id as string;
    const session = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/agents/${id}/test-sessions`,
      cookies: { voice_session: sid },
      payload: {
        turns: ['Yes', 'Four', 'Yes that is right'],
        languageProfile: 'en-IN',
        goal: CUSTOMER_FEEDBACK_GOAL,
      },
    });
    expect(session.statusCode).toBe(200);
    const result = session.json() as { transcript: Array<{ speaker: string; text: string }> };
    expect(result.transcript[0]?.text.toLowerCase()).toMatch(/ai assistant/);
    expect(result.transcript.some((t) => t.speaker === 'caller')).toBe(true);
  });

  it('creates a browser voice session for a draft agent', async ({ skip }) => {
    if (!ctx) skip();
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { sid } = await register(`browser-${suffix}@voice.test`, 'Browser Voice Org');
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies: { voice_session: sid },
      payload: {
        name: 'Browser voice agent',
        templateKey: 'customer_feedback',
        business: { ...agentBusinessFixture, useCase: 'customer_feedback' },
      },
    });
    const agentId = created.json().id as string;
    const session = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/agents/${agentId}/browser-sessions`,
      cookies: { voice_session: sid },
      payload: { languageProfile: 'en-IN' },
    });
    expect(session.statusCode).toBe(200);
    const body = session.json() as {
      sessionId: string;
      websocketUrl: string;
      voicePath?: string;
      ttsProvider?: string;
      ttsSpeaker?: string;
      ttsPace?: number;
    };
    expect(body.websocketUrl).toMatch(/^ws:\/\/localhost:8088\/media\/browser\/tok_/);
    expect(body.voicePath).toBe('cascaded');
    expect(body.ttsProvider).toBe('sarvam');
    expect(body.ttsSpeaker).toBe('rehan');
    expect(body.ttsPace).toBe(1.15);

    const token = body.websocketUrl.split('/').at(-1);
    const runtime = await ctx!.app.inject({
      method: 'GET',
      url: `/api/v1/internal/runtime/sessions/by-token/${token}`,
      headers: { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN },
    });
    expect(runtime.statusCode).toBe(200);
    expect(runtime.json().goal).toMatchObject({ goal_type: 'customer_feedback' });
    expect(runtime.json().session.rawConfigJson).toMatchObject({
      ttsSpeaker: 'rehan',
      ttsPace: 1.15,
    });

    const calls = await ctx!.app.inject({
      method: 'GET',
      url: '/api/v1/calls',
      cookies: { voice_session: sid },
    });
    expect(calls.statusCode).toBe(200);
    expect(
      (calls.json().calls as Array<{ id: string }>).some((call) => call.id === body.sessionId),
    ).toBe(false);

    const ended = await ctx!.app.inject({
      method: 'DELETE',
      url: `/api/v1/browser-sessions/${body.sessionId}`,
      cookies: { voice_session: sid },
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    expect(ended.statusCode).toBe(200);
    const expired = await ctx!.app.inject({
      method: 'GET',
      url: `/api/v1/internal/runtime/sessions/by-token/${token}`,
      headers: { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN },
    });
    expect(expired.statusCode).toBe(410);

    const hinglish = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/agents/${agentId}/browser-sessions`,
      cookies: { voice_session: sid },
      payload: { languageProfile: 'hinglish-IN' },
    });
    expect(hinglish.statusCode).toBe(200);
    const hinglishBody = hinglish.json() as { sessionId: string };
    const closed = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/internal/runtime/sessions/${hinglishBody.sessionId}/ended`,
      headers: {
        'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN,
        'content-type': 'application/json',
      },
      payload: '',
    });
    expect(closed.statusCode).toBe(200);
    expect(closed.json()).toMatchObject({ ok: true });

    const livekit = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/agents/${agentId}/browser-sessions`,
      cookies: { voice_session: sid },
      payload: { languageProfile: 'en-IN', voicePath: 'livekit' },
    });
    expect(livekit.statusCode).toBe(503);
    expect(livekit.json()).toMatchObject({ error: 'livekit_unavailable' });

    const paths = await ctx!.app.inject({
      method: 'GET',
      url: '/api/v1/playground/voice-paths',
      cookies: { voice_session: sid },
    });
    expect(paths.statusCode).toBe(200);
    expect(paths.json()).toMatchObject({
      defaultPath: 'cascaded',
      paths: [
        { id: 'cascaded', tts: 'sarvam', available: true },
        {
          id: 'livekit',
          tts: 'sarvam',
          available: false,
          unavailableReason: 'livekit_not_configured',
        },
      ],
    });
  });

  it('lets anonymous users load the playground catalog and start an open conversation session', async ({
    skip,
  }) => {
    if (!ctx) skip();
    const catalog = await ctx!.app.inject({ method: 'GET', url: '/api/v1/playground/catalog' });
    expect(catalog.statusCode).toBe(200);
    const catalogBody = catalog.json() as {
      defaultPath: string;
      defaultVoice: string;
      pace: number;
      voices: Array<{ id: string }>;
      agents: Array<{ id: string; templateKey?: string; name: string }>;
    };
    expect(catalogBody.defaultPath).toBe('cascaded');
    expect(catalogBody.defaultVoice).toBe('rehan');
    expect(catalogBody.pace).toBe(1.15);
    expect(catalogBody.voices.map((voice) => voice.id)).toEqual(['rehan', 'simran']);
    expect(catalogBody.agents.some((item) => item.templateKey === 'open_conversation')).toBe(true);
    const openAgent = catalogBody.agents.find((item) => item.templateKey === 'open_conversation');
    expect(openAgent?.name).toMatch(/open conversation/i);

    const paths = await ctx!.app.inject({ method: 'GET', url: '/api/v1/playground/voice-paths' });
    expect(paths.statusCode).toBe(200);

    const session = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/playground/sessions',
      payload: { agentId: openAgent?.id, languageProfile: 'hinglish-IN', voice: 'simran' },
    });
    expect(session.statusCode).toBe(200);
    const body = session.json() as {
      sessionId: string;
      websocketUrl: string;
      voicePath?: string;
      ttsSpeaker?: string;
      ttsPace?: number;
    };
    expect(body.voicePath).toBe('cascaded');
    expect(body.ttsSpeaker).toBe('simran');
    expect(body.ttsPace).toBe(1.15);
    expect(body.websocketUrl).toMatch(/^ws:\/\/localhost:8088\/media\/browser\/tok_/);

    const token = body.websocketUrl.split('/').at(-1);
    const runtime = await ctx!.app.inject({
      method: 'GET',
      url: `/api/v1/internal/runtime/sessions/by-token/${token}`,
      headers: { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN },
    });
    expect(runtime.statusCode).toBe(200);
    expect(runtime.json().goal).toMatchObject({ goal_type: 'open_conversation' });
    expect(runtime.json().session.rawConfigJson).toMatchObject({
      ttsSpeaker: 'simran',
      ttsPace: 1.15,
      voicePath: 'cascaded',
    });

    const ended = await ctx!.app.inject({
      method: 'DELETE',
      url: `/api/v1/playground/sessions/${body.sessionId}`,
    });
    expect(ended.statusCode).toBe(200);

    const rehearsal = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/playground/rehearsals',
      payload: { agentId: openAgent?.id, languageProfile: 'en-IN', turns: ['Hello'] },
    });
    expect(rehearsal.statusCode).toBe(200);
    expect(
      (rehearsal.json() as { transcript: Array<{ speaker: string }> }).transcript[0]?.speaker,
    ).toBe('agent');

    const foreign = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/playground/sessions',
      payload: { agentId: 'agt_does_not_exist', languageProfile: 'en-IN' },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('creates an open conversation agent instead of a survey script', async ({ skip }) => {
    if (!ctx) skip();
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { sid } = await register(`open-${suffix}@voice.test`, 'Open Talk Org');
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies: { voice_session: sid },
      payload: {
        name: 'Free talk',
        templateKey: 'open_conversation',
        business: { ...agentBusinessFixture, useCase: 'custom' },
      },
    });
    expect(created.statusCode).toBe(200);
    const agentId = created.json().id as string;
    const detail = await ctx!.app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agentId}`,
      cookies: { voice_session: sid },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().agent.templateKey).toBe('open_conversation');
    expect(detail.json().agent.currentDraftJson.goal.goal_type).toBe('open_conversation');
  });

  it('accepts the provider-neutral telephony status callback without auth', async ({ skip }) => {
    if (!ctx) skip();
    const res = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/telephony/status',
      payload: exotelStatusCallback,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
  });

  it('signs a webhook subscription test payload', async ({ skip }) => {
    if (!ctx) skip();
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { sid } = await register(`wh-${suffix}@voice.test`, 'Webhook Org');
    const sub = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/webhook-subscriptions',
      cookies: { voice_session: sid },
      payload: { endpoint: 'https://example.test/hooks', eventTypes: ['call.completed'] },
    });
    expect(sub.statusCode).toBe(200);
    const tested = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/webhook-subscriptions/${sub.json().id}/test`,
      cookies: { voice_session: sid },
    });
    expect(tested.statusCode).toBe(200);
    const body = tested.json() as { signature: string; timestamp: string };
    expect(body.signature).toMatch(/^[a-f0-9]{64}$/);
    expect(body.timestamp).toMatch(/^\d+$/);
  });

  it('blocks seed placeholder numbers on the test-call endpoint', async ({ skip }) => {
    if (!ctx) skip();
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { sid } = await register(`live-${suffix}@voice.test`, 'Live Org');
    const res = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/calls/test',
      cookies: { voice_session: sid },
      payload: { toE164: '+919876543210' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'placeholder_number_blocked' });
  });

  it('reports fake providers as allowed in the test app', async ({ skip }) => {
    if (!ctx) skip();
    const res = await ctx!.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true,
      fake_allowed: true,
      providers: { telephony: 'fake', llm: 'fake' },
    });
  });

  it('reports ready without probing live integrations in the test app', async ({ skip }) => {
    if (!ctx) skip();
    const res = await ctx!.app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, mode: 'test' });
  });

  it('persists live dialogue state and reviews flagged answers field by field', async ({
    skip,
  }) => {
    if (!ctx) skip();
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { sid, organisationId } = await register(`review-${suffix}@voice.test`, 'Review Org');
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies: { voice_session: sid },
      payload: {
        name: 'Review agent',
        templateKey: 'customer_feedback',
        business: { ...agentBusinessFixture, useCase: 'customer_feedback' },
      },
    });
    const session = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/agents/${created.json().id}/browser-sessions`,
      cookies: { voice_session: sid },
      payload: { languageProfile: 'hinglish-IN' },
    });
    const callId = session.json().sessionId as string;

    const decided = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/internal/runtime/decide',
      headers: { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN },
      payload: { callId, callerText: null, languageProfileId: 'hinglish-IN' },
    });
    expect(decided.statusCode).toBe(200);

    const { db, client } = createDb(ctx!.config.DATABASE_URL);
    try {
      const [dialogue] = await db
        .select()
        .from(callDialogueState)
        .where(eq(callDialogueState.callId, callId));
      expect(dialogue?.stateJson).toMatchObject({ callId, policyState: 'ACTIVE' });

      const feedbackId = `fbr_${suffix}`;
      await db
        .insert(feedbackResult)
        .values({
          id: feedbackId,
          callId,
          organisationId,
          status: 'PARTIAL',
          reviewerStatus: 'queued',
        });
      await db.insert(feedbackFieldResult).values([
        {
          id: `ffr_sat_${suffix}`,
          feedbackResultId: feedbackId,
          organisationId,
          fieldId: 'satisfaction',
          valueJson: 2,
          confidence: 0.5,
        },
        {
          id: `ffr_res_${suffix}`,
          feedbackResultId: feedbackId,
          organisationId,
          fieldId: 'issue_resolved',
          valueJson: true,
          confidence: 0.6,
        },
      ]);
      const taskId = `rvt_${suffix}`;
      await db.insert(reviewTask).values({
        id: taskId,
        organisationId,
        callId,
        reason: 'MISSING_EVIDENCE',
        priority: 80,
        fieldIdsJson: ['satisfaction', 'issue_resolved'],
        reasonsJson: {
          satisfaction: 'MISSING_EVIDENCE',
          issue_resolved: 'LOW_EXTRACTION_CONFIDENCE',
        },
      });

      const complete = (corrections: unknown[]) =>
        ctx!.app.inject({
          method: 'POST',
          url: `/api/v1/review-tasks/${taskId}/complete`,
          cookies: { voice_session: sid },
          payload: { corrections },
        });

      const invalid = await complete([
        { fieldId: 'satisfaction', decision: 'correct', correctedValue: 9 },
      ]);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({ error: 'invalid_value', fieldId: 'satisfaction' });

      const partial = await complete([
        {
          fieldId: 'satisfaction',
          decision: 'correct',
          correctedValue: '4',
          notes: 'caller said char',
        },
      ]);
      expect(partial.statusCode).toBe(200);
      expect(partial.json()).toMatchObject({
        completed: false,
        remainingFieldIds: ['issue_resolved'],
      });

      const done = await complete([{ fieldId: 'issue_resolved', decision: 'accept' }]);
      expect(done.json()).toMatchObject({ completed: true, remainingFieldIds: [] });

      const [sat] = await db
        .select()
        .from(feedbackFieldResult)
        .where(eq(feedbackFieldResult.id, `ffr_sat_${suffix}`));
      expect(sat).toMatchObject({ valueJson: 4, confirmationStatus: 'reviewed' });
      const events = await db
        .select()
        .from(reviewEvent)
        .where(eq(reviewEvent.reviewTaskId, taskId));
      expect(events.map((e) => [e.fieldId, e.reasonCodesJson]).sort()).toEqual([
        ['issue_resolved', ['LOW_EXTRACTION_CONFIDENCE']],
        ['satisfaction', ['MISSING_EVIDENCE']],
      ]);
      const evals = await db
        .select()
        .from(evaluationDatasetItem)
        .where(eq(evaluationDatasetItem.callId, callId));
      expect(evals).toHaveLength(2);
      const [fb] = await db.select().from(feedbackResult).where(eq(feedbackResult.id, feedbackId));
      expect(fb).toMatchObject({ usable: true, reviewerStatus: 'completed' });

      const again = await complete([{ fieldId: 'satisfaction', decision: 'accept' }]);
      expect(again.statusCode).toBe(409);
    } finally {
      await client.end({ timeout: 5 });
    }
  });
});

describe('call recordings (postgres inject)', () => {
  it('plays a saved recording only for its own workspace, including older calls', async ({
    skip,
  }) => {
    if (!ctx) skip();
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const owner = await register(`rec-a-${suffix}@voice.test`, 'Recording A');
    const other = await register(`rec-b-${suffix}@voice.test`, 'Recording B');
    const database = createDb(ctx!.config.DATABASE_URL);
    try {
      const seed = async (id: string, sessionRecording?: Record<string, unknown>) => {
        await database.db.insert(callAttempt).values({
          id,
          organisationId: owner.organisationId,
          provider: 'plivo',
          providerCallId: `uuid-${id}`,
          idempotencyKey: id,
          state: 'COMPLETED',
        });
        await database.db.insert(providerSession).values({
          id: `pss-${id}`,
          callId: id,
          organisationId: owner.organisationId,
          provider: 'plivo',
          providerCallId: `uuid-${id}`,
          rawConfigJson: sessionRecording ? { recording: sessionRecording } : {},
        });
      };
      const stored = `call-rec-${suffix}`;
      const older = `call-old-${suffix}`;
      const none = `call-none-${suffix}`;
      await seed(stored);
      await database.db.insert(recording).values({
        id: `rec-${suffix}`,
        callId: stored,
        organisationId: owner.organisationId,
        provider: 'plivo',
        objectKey: 'https://media.plivo.com/v1/Account/X/Recording/a.wav',
        durationMs: 61_000,
      });
      await seed(older, { url: 'https://media.plivo.com/v1/Account/X/Recording/b.wav' });
      await seed(none);
      const get = (url: string, sid = owner.sid) =>
        ctx!.app.inject({ method: 'GET', url, cookies: { voice_session: sid } });

      const detail = (await get(`/api/v1/calls/${stored}`)).json();
      expect(detail.recordingPlaybackAvailable).toBe(true);
      expect(detail.recording).toEqual({ provider: 'plivo', durationMs: 61_000 });
      const link = await get(`/api/v1/calls/${stored}/recording-url`);
      expect(link.statusCode).toBe(200);
      expect(link.headers['cache-control']).toBe('no-store');
      expect(link.json()).toEqual({ url: 'https://media.plivo.com/v1/Account/X/Recording/a.wav' });

      expect((await get(`/api/v1/calls/${older}`)).json().recordingPlaybackAvailable).toBe(true);
      expect((await get(`/api/v1/calls/${older}/recording-url`)).json()).toEqual({
        url: 'https://media.plivo.com/v1/Account/X/Recording/b.wav',
      });

      expect((await get(`/api/v1/calls/${none}`)).json().recordingPlaybackAvailable).toBe(false);
      expect((await get(`/api/v1/calls/${none}/recording-url`)).statusCode).toBe(404);
      expect((await get(`/api/v1/calls/${stored}/recording-url`, other.sid)).statusCode).toBe(404);
    } finally {
      await database.client.end({ timeout: 5 });
    }
  });
});

async function register(email: string, organisationName: string) {
  const res = await ctx!.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email, password: 'test-password', name: 'Test Owner', organisationName },
  });
  expect(res.statusCode).toBe(200);
  const sid = sessionCookie(res);
  expect(sid).toBeTruthy();
  return { sid: sid!, organisationId: res.json().organisationId as string };
}
