import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { agentBusinessFixture } from '@voice/test-fixtures';
import {
  agent,
  agentVersion,
  campaign,
  createDb,
  contact,
  callAttempt,
  suppressionEntry,
  encryptString,
  hmacPhone,
  usageLedgerEntry,
} from '@voice/database';
import { campaignStartBlockers } from './create-app.js';
import { CampaignInput } from './campaign-input.js';
import { sessionCookie, tryCreateTestApp, type TestApp } from './test-app.js';

let ctx: TestApp | undefined;
beforeAll(async () => {
  ctx = await tryCreateTestApp();
}, 60_000);
afterAll(async () => {
  await ctx?.close();
});
async function owner() {
  const response = await ctx!.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      email: `setup-${crypto.randomUUID()}@voice.test`,
      password: 'test-password',
      name: 'Owner',
      organisationName: 'Setup Test',
    },
  });
  const cookies = { voice_session: sessionCookie(response)! };
  const me = await ctx!.app.inject({ method: 'GET', url: '/api/v1/me', cookies });
  return { cookies, organisationId: me.json().organisationId };
}
const campaignInput = {
  name: 'Feedback',
  agentVersionId: 'version-other',
  contactListId: 'list-other',
  phoneNumberId: 'number-other',
  purpose: { category: 'service', principalEntity: 'Retail Ltd' },
  budget: { currency: 'INR', maxAmount: 100 },
  schedule: { timezone: 'Asia/Kolkata', daysOfWeek: [1], startHour: 10, endHour: 18 },
  concurrency: 1,
};
describe('required business setup and campaign validation', () => {
  it('rejects incomplete campaign inputs and invalid schedules', () => {
    expect(CampaignInput.safeParse({ name: 'Demo' }).success).toBe(false);
    expect(CampaignInput.safeParse(campaignInput).success).toBe(true);
    expect(
      CampaignInput.safeParse({
        ...campaignInput,
        schedule: { ...campaignInput.schedule, endHour: 8 },
      }).success,
    ).toBe(false);
    expect(
      CampaignInput.safeParse({
        ...campaignInput,
        purpose: { category: 'invented', principalEntity: 'Retail' },
      }).success,
    ).toBe(false);
  });
  it('rejects name-only creation and unavailable templates', async ({ skip }) => {
    if (!ctx) skip();
    const { cookies } = await owner();
    const missing = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies,
      payload: { name: 'Empty agent', templateKey: 'customer_feedback' },
    });
    expect(missing.statusCode).toBe(400);
    const flagged = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies,
      payload: { name: 'HR', templateKey: 'candidate_screening', business: agentBusinessFixture },
    });
    expect(flagged.statusCode).toBe(400);
    const listed = await ctx!.app.inject({ method: 'GET', url: '/api/v1/agents', cookies });
    expect(listed.json().agents).toHaveLength(0);
  });
  it('freezes the business brief at publication and blocks direct publish of incomplete legacy drafts', async ({
    skip,
  }) => {
    if (!ctx) skip();
    const { cookies } = await owner();
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies,
      payload: {
        name: 'Complete agent',
        templateKey: 'customer_feedback',
        business: agentBusinessFixture,
      },
    });
    expect(created.statusCode).toBe(200);
    const id = created.json().id;
    const published = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/agents/${id}/publish`,
      cookies,
    });
    expect(published.statusCode).toBe(200);
    const changed = await ctx!.app.inject({
      method: 'PATCH',
      url: `/api/v1/agents/${id}/draft`,
      cookies,
      payload: {
        business: { ...agentBusinessFixture, objective: 'Ask about a different order next month.' },
      },
    });
    expect(changed.statusCode).toBe(200);
    const detail = await ctx!.app.inject({ method: 'GET', url: `/api/v1/agents/${id}`, cookies });
    expect(detail.json().agent.currentDraftJson.goal.agent_context.objective).toContain(
      'different order',
    );
    expect(detail.json().versions[0].goalSchemaJson.agent_context).toMatchObject(
      agentBusinessFixture,
    );
    const conn = createDb(ctx!.config.DATABASE_URL);
    try {
      await conn.db
        .update(agent)
        .set({
          currentDraftJson: {
            identity: 'Old agent',
            goal: detail.json().agent.currentDraftJson.goal,
            disclosure: { required: true, disableable: false },
          },
        })
        .where(eq(agent.id, id));
      const bypass = await ctx!.app.inject({
        method: 'POST',
        url: `/api/v1/agents/${id}/publish`,
        cookies,
      });
      expect(bypass.statusCode).toBe(400);
      expect(
        await conn.db.select().from(agentVersion).where(eq(agentVersion.agentId, id)),
      ).toHaveLength(1);
    } finally {
      await conn.client.end();
    }
  });
  it('rejects references outside the workspace and forged DND evidence', async ({ skip }) => {
    if (!ctx) skip();
    const { cookies, organisationId } = await owner();
    const cross = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/campaigns',
      cookies,
      payload: campaignInput,
    });
    expect(cross.statusCode).toBe(400);
    const conn = createDb(ctx!.config.DATABASE_URL);
    const id = `cmp_${crypto.randomUUID()}`;
    try {
      await conn.db.insert(campaign).values({
        id,
        organisationId,
        name: 'Legacy invalid campaign',
        purposeJson: { category: 'service', principalEntity: 'Retail', scrubRunId: 'manual' },
        budgetJson: { maxAmount: 100 },
      });
      const blockers = await campaignStartBlockers(conn.db, ctx!.config, organisationId, id);
      expect(blockers).toEqual(
        expect.arrayContaining(['Choose a published agent with a complete business brief.']),
      );
    } finally {
      await conn.client.end();
    }
  });
  it('does not advance onboarding without collecting the current step', async ({ skip }) => {
    if (!ctx) skip();
    const { cookies } = await owner();
    const empty = await ctx!.app.inject({
      method: 'PATCH',
      url: '/api/v1/onboarding',
      cookies,
      payload: { completeStep: true },
    });
    expect(empty.statusCode).toBe(400);
    const saved = await ctx!.app.inject({
      method: 'PATCH',
      url: '/api/v1/onboarding',
      cookies,
      payload: { completeStep: true, answers: { businessName: 'Retail Ltd' } },
    });
    expect(saved.json().currentStep).toBe('role');
  });
  it('persists caller opt-outs and preserves them after the call ends', async ({ skip }) => {
    if (!ctx) skip();
    const { organisationId } = await owner();
    const conn = createDb(ctx!.config.DATABASE_URL);
    const id = crypto.randomUUID();
    const callId = `call_optout_${id}`;
    const phoneHash = hmacPhone('+918800001234', ctx!.config.PHONE_HMAC_KEY);
    try {
      await conn.db
        .insert(contact)
        .values({
          id,
          organisationId,
          phoneHash,
          phoneE164Encrypted: encryptString('+918800001234', ctx!.config.ENCRYPTION_MASTER_KEY),
        });
      await conn.db
        .insert(callAttempt)
        .values({
          id: callId,
          organisationId,
          contactId: id,
          idempotencyKey: callId,
          state: 'IN_PROGRESS',
          provider: 'fake',
        });
      const headers = { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN };
      for (let index = 0; index < 2; index++) {
        const result = await ctx!.app.inject({
          method: 'POST',
          url: '/api/v1/internal/runtime/decide',
          headers,
          payload: { callId, callerText: 'Do not call me again' },
        });
        expect(result.json().decision.action).toBe('OPT_OUT');
      }
      expect(
        await conn.db
          .select()
          .from(suppressionEntry)
          .where(eq(suppressionEntry.phoneHash, phoneHash)),
      ).toEqual(
        expect.arrayContaining([expect.objectContaining({ organisationId, sourceCallId: callId })]),
      );
      const ended = await ctx!.app.inject({
        method: 'POST',
        url: `/api/v1/internal/runtime/sessions/${callId}/ended`,
        headers,
      });
      expect(ended.statusCode).toBe(200);
      const [stored] = await conn.db.select().from(callAttempt).where(eq(callAttempt.id, callId));
      expect(stored?.outcome).toBe('OPT_OUT');
    } finally {
      await conn.client.end();
    }
  });

  it('creates and edits a free speech agent while published versions retain their configuration', async ({
    skip,
  }) => {
    if (!ctx) skip();
    const { cookies } = await owner();
    const freeSpeech = {
      stack: 'whisper_edge',
      recognitionModel: 'small',
      language: 'hi-IN',
      voice: 'hi-IN-SwaraNeural',
      pace: 1.08,
    };
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      cookies,
      payload: {
        name: 'Free voice',
        identity: 'Meera',
        templateKey: 'open_conversation',
        business: { ...agentBusinessFixture, useCase: 'custom' },
        speech: freeSpeech,
      },
    });
    expect(created.statusCode).toBe(200);
    const id = created.json().id;
    const notReady = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/agents/${id}/publish`,
      cookies,
    });
    expect(notReady.statusCode).toBe(400);
    const previous = Boolean(ctx!.config.flags.FEATURE_FREE_SPEECH);
    ctx!.config.flags.FEATURE_FREE_SPEECH = true;
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify({ ready: true })));
    try {
      const published = await ctx!.app.inject({
        method: 'POST',
        url: `/api/v1/agents/${id}/publish`,
        cookies,
      });
      expect(published.statusCode).toBe(200);
      const edited = await ctx!.app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${id}/draft`,
        cookies,
        payload: {
          name: 'Edited free voice',
          speech: { ...freeSpeech, voice: 'hi-IN-MadhurNeural', pace: 0.92 },
        },
      });
      expect(edited.statusCode).toBe(200);
      const detail = await ctx!.app.inject({ method: 'GET', url: `/api/v1/agents/${id}`, cookies });
      expect(detail.json().agent.name).toBe('Edited free voice');
      expect(detail.json().agent.currentDraftJson.identity).toBe('Meera');
      expect(detail.json().agent.currentDraftJson.speech.voice).toBe('hi-IN-MadhurNeural');
      expect(detail.json().versions[0].goalSchemaJson.speech).toEqual(freeSpeech);
      const started = await ctx!.app.inject({
        method: 'POST',
        url: `/api/v1/agents/${id}/browser-sessions`,
        cookies,
        payload: { languageProfile: 'en-IN' },
      });
      expect(started.statusCode).toBe(200);
      expect(started.json()).toMatchObject({
        languageProfile: 'hi-IN',
        ttsProvider: 'edge',
        ttsSpeaker: 'hi-IN-MadhurNeural',
        ttsPace: 0.92,
      });
    } finally {
      fetchMock.mockRestore();
      ctx!.config.flags.FEATURE_FREE_SPEECH = previous;
    }
  });

  it('stores zero speech API cost for local Whisper and Edge usage', async ({ skip }) => {
    if (!ctx) skip();
    const { organisationId } = await owner();
    const callId = `call_usage_${crypto.randomUUID()}`;
    const result = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/internal/usage/batch',
      headers: { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN },
      payload: {
        organisationId,
        callId,
        lines: [
          { provider: 'whisper', category: 'stt_seconds', quantity: 4 },
          { provider: 'edge', category: 'tts_characters', quantity: 100 },
        ],
      },
    });
    expect(result.statusCode).toBe(200);
    const conn = createDb(ctx!.config.DATABASE_URL);
    try {
      const lines = await conn.db
        .select()
        .from(usageLedgerEntry)
        .where(eq(usageLedgerEntry.callId, callId));
      expect(lines).toHaveLength(2);
      expect(lines.every((line) => Number(line.cost) === 0 && Number(line.price) === 0)).toBe(true);
    } finally {
      await conn.client.end();
    }
  });
});
