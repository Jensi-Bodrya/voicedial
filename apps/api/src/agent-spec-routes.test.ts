import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentBusinessFixture } from '@voice/test-fixtures';
import { sessionCookie, tryCreateTestApp, type TestApp } from './test-app.js';

let ctx: TestApp | undefined;

beforeAll(async () => {
  ctx = await tryCreateTestApp();
}, 60_000);

afterAll(async () => {
  await ctx?.close();
});

async function register(email: string) {
  const res = await ctx!.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email, password: 'test-password', name: 'Test Owner', organisationName: 'Spec Org' },
  });
  expect(res.statusCode).toBe(200);
  return sessionCookie(res)!;
}

const speech = { stack: 'workspace', language: 'hinglish-IN', voice: 'simran_enhi_customer', pace: 0.92 };

describe('spec agents (postgres inject)', () => {
  it('builds, previews, publishes and runs a v2 agent with contact variables', async ({ skip }) => {
    if (!ctx) skip();
    const sid = await register(`spec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@voice.test`);
    const auth = { cookies: { voice_session: sid } };

    const templates = await ctx!.app.inject({ method: 'GET', url: '/api/v1/agent-templates', ...auth });
    expect(templates.statusCode).toBe(200);
    const cod = (templates.json().templates as Array<{ key: string; spec: Record<string, unknown> & { persona: object } }>).find(
      (t) => t.key === 'cod_confirmation',
    )!;

    const drafted = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents/generate',
      ...auth,
      payload: { description: 'Confirm cash on delivery orders before we ship them.', useCase: 'cod_confirmation', businessName: 'Narmada Retail' },
    });
    expect(drafted.statusCode).toBe(200);
    expect(drafted.json()).toMatchObject({ generated: false, spec: { business_name: 'Narmada Retail' } });

    const spec = { ...cod.spec, business_name: 'Narmada Retail', facts: 'COD fee is ₹49.' };
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      ...auth,
      payload: { name: 'COD confirmation', spec, speech },
    });
    expect(created.statusCode).toBe(200);
    const agentId = created.json().id as string;

    const renamed = await ctx!.app.inject({
      method: 'PATCH',
      url: `/api/v1/agents/${agentId}/draft`,
      ...auth,
      payload: { spec: { ...spec, persona: { ...(spec.persona as object), name: 'Meera' } }, speech },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().draft).toMatchObject({
      identity: 'Meera',
      disclosure: { mode: 'on_ask' },
      business: { businessName: 'Narmada Retail' },
      goal: { goal_type: 'open_conversation', agent_spec: { persona: { name: 'Meera' } } },
    });

    const bad = await ctx!.app.inject({
      method: 'PATCH',
      url: `/api/v1/agents/${agentId}/draft`,
      ...auth,
      payload: { spec: { ...spec, goal: 'short' }, speech },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('Describe the one goal of the call.');

    const preview = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agent-specs/preview',
      ...auth,
      payload: { spec: renamed.json().draft.spec, variables: { customer_name: 'Asha' } },
    });
    expect(preview.json().greetings['hinglish-IN']).toContain('Hello Asha जी');

    const validated = await ctx!.app.inject({ method: 'POST', url: `/api/v1/agents/${agentId}/validate`, ...auth, payload: {} });
    expect(validated.json()).toMatchObject({ ok: true, errors: [] });
    const published = await ctx!.app.inject({ method: 'POST', url: `/api/v1/agents/${agentId}/publish`, ...auth, payload: {} });
    expect(published.statusCode).toBe(200);
    const detail = await ctx!.app.inject({ method: 'GET', url: `/api/v1/agents/${agentId}`, ...auth });
    const version = detail.json().versions[0];
    expect(version.goalSchemaJson.agent_spec.persona.name).toBe('Meera');
    expect(version.policyJson).toMatchObject({ disclosureRequired: false, disclosure: { mode: 'on_ask' } });

    const session = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/agents/${agentId}/browser-sessions`,
      ...auth,
      payload: {
        languageProfile: 'hinglish-IN',
        variables: { 'Customer Name': 'Asha', order_item: 'a steel bottle', order_amount: '₹499', Phone: '+919999999999' },
      },
    });
    expect(session.statusCode).toBe(200);
    const callId = session.json().sessionId as string;
    const internal = { headers: { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN } };

    const greeting = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/internal/runtime/decide',
      ...internal,
      payload: { callId, callerText: null, languageProfileId: 'hinglish-IN' },
    });
    expect(greeting.statusCode).toBe(200);
    const opening = greeting.json().decision.speech_text as string;
    expect(opening).toContain('Asha');
    expect(opening).toContain('Meera');
    expect(opening).not.toMatch(/AI assistant|record/i);

    const optOut = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/internal/runtime/decide',
      ...internal,
      payload: { callId, callerText: 'मुझे call मत करो', languageProfileId: 'hinglish-IN', state: greeting.json().state },
    });
    expect(optOut.json().decision).toMatchObject({ action: 'OPT_OUT' });
    expect(optOut.json().decision.speech_text).toMatch(/call नहीं/);

    const simulations = await ctx!.app.inject({ method: 'POST', url: `/api/v1/agents/${agentId}/simulations`, ...auth, payload: {} });
    expect(simulations.statusCode).toBe(503);
  });

  it('opens a briefed agent\'s call by name and company, once', async ({ skip }) => {
    if (!ctx) skip();
    const sid = await register(`opening-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`);
    const auth = { cookies: { voice_session: sid } };
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      ...auth,
      payload: { name: 'Free talk', templateKey: 'open_conversation', business: { ...agentBusinessFixture, useCase: 'custom' } },
    });
    expect(created.statusCode).toBe(200);
    const session = await ctx!.app.inject({
      method: 'POST',
      url: `/api/v1/agents/${created.json().id}/browser-sessions`,
      ...auth,
      payload: { languageProfile: 'en-IN', variables: { Name: 'Kaushal Desai', 'Company Name': "McDonald's" } },
    });
    expect(session.statusCode).toBe(200);
    const callId = session.json().sessionId as string;
    const headers = { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN };

    const opened = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/internal/runtime/decide',
      headers,
      payload: { callId, callerText: null, languageProfileId: 'en-IN' },
    });
    expect(opened.json().decision.speech_text).toBe("Hi, is this Kaushal Desai from McDonald's?");

    const reply = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/internal/runtime/decide-stream',
      headers,
      payload: { callId, callerText: 'Yes, speaking', languageProfileId: 'en-IN', state: opened.json().state },
    });
    const final = reply.body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string; result?: { decision: { speech_text: string }; state: { disclosurePending?: boolean } } })
      .find((event) => event.event === 'final')!;
    expect(final.result!.decision.speech_text).toMatch(/^I am an AI assistant for /);
    expect(final.result!.decision.speech_text).not.toContain('Kaushal Desai from');
    expect(final.result!.state.disclosurePending).toBe(false);

    // A turn the runtime starts itself streams too: no caller text, just the event.
    const nudge = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/internal/runtime/decide-stream',
      headers,
      payload: { callId, callerText: null, systemEvent: 'silence', languageProfileId: 'en-IN', state: { ...final.result!.state, policyState: 'ACTIVE' } },
    });
    const nudged = nudge.body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string; result?: { decision: { speech_text: string }; state: { silenceCount?: number } } })
      .find((event) => event.event === 'final')!;
    expect(nudged.result!.state.silenceCount).toBe(1);
    expect(nudged.result!.decision.speech_text).toBeTruthy();
  });

  it('converts a legacy brief into a spec without saving it', async ({ skip }) => {
    if (!ctx) skip();
    const sid = await register(`legacy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@voice.test`);
    const auth = { cookies: { voice_session: sid } };
    const created = await ctx!.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      ...auth,
      payload: { name: 'Legacy', templateKey: 'open_conversation', business: { ...agentBusinessFixture, useCase: 'custom' } },
    });
    const agentId = created.json().id as string;
    const upgraded = await ctx!.app.inject({ method: 'POST', url: `/api/v1/agents/${agentId}/upgrade-spec`, ...auth, payload: {} });
    expect(upgraded.statusCode).toBe(200);
    expect(upgraded.json().spec).toMatchObject({ spec_version: 2, disclosure: { mode: 'upfront', recording_notice: true } });
    const detail = await ctx!.app.inject({ method: 'GET', url: `/api/v1/agents/${agentId}`, ...auth });
    expect(detail.json().agent.currentDraftJson.spec).toBeUndefined();
    const simulations = await ctx!.app.inject({ method: 'POST', url: `/api/v1/agents/${agentId}/simulations`, ...auth, payload: {} });
    expect(simulations.statusCode).toBe(400);
  });
});
