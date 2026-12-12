import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialDialogueState, goalFromSpec, specTemplate } from '@voice/domain';
import { loadConfig } from './config.js';
import { decideGuidedTurn, followCallerLanguage, guidedCallPrompt, type GuidedSchema } from './guided-turn.js';
import { generateAgentSpec, previewSpec, upgradeLegacyDraft } from './agent-builder.js';
import { contactVariables } from './call-variables.js';
import { agentBusinessFixture } from '@voice/test-fixtures';

const env = {
  APP_ENV: 'test',
  ALLOW_FAKE_PROVIDERS: 'true',
  DATABASE_URL: 'postgres://voice:voice@localhost:5432/voice',
  AUTH_SECRET: 'test-auth-secret-change-me',
  ENCRYPTION_MASTER_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  PHONE_HMAC_KEY: 'test-phone-hmac-key',
  INTERNAL_SERVICE_TOKEN: 'test-internal-token',
  LLM_PROVIDER: 'deepseek',
  LLM_API_KEY: 'sk-test',
  LLM_MODEL: 'deepseek-chat',
};
const config = loadConfig(env);
const offline = loadConfig({ ...env, LLM_PROVIDER: 'fake', LLM_API_KEY: '' });
const spec = { ...specTemplate('cod_confirmation')!.spec, business_name: 'Narmada Retail', facts: 'COD fee is ₹49.' };
const schema = goalFromSpec(spec) as GuidedSchema;
const variables = { customer_name: 'Rahul', order_item: 'a steel bottle', order_amount: '₹499' };

function start(language = 'hinglish-IN') {
  return createInitialDialogueState({ callId: 'c1', agentVersionId: 'v1', languageProfileVersionId: language, schema });
}

function llmReturns(speech: string, action = 'CONTINUE') {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ speech_text: speech, action }) } }] }), {
      status: 200,
    }),
  );
}

afterEach(() => vi.restoreAllMocks());

describe('guided turns', () => {
  it('opens with the rendered greeting and never calls the model', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const turn = await decideGuidedTurn({ config, schema, state: start(), knowledge: [], variables });
    // Only the one-token warm-up of the same prompt prefix; the greeting itself is not generated.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const warm = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(warm.max_tokens).toBe(1);
    expect(warm.messages.map((m: { content: string }) => m.content).slice(1)).toEqual(['(Call connected.)']);
    expect(turn.result.decision.speech_text).toBe(
      'Hello Rahul जी, मैं Narmada Retail से Simran बोल रही हूँ, आपके COD order के बारे में। एक minute बात कर सकते हैं?',
    );
  });

  it('sends the compiled prompt and real history, then records the reply', async () => {
    const opened = (await decideGuidedTurn({ config, schema, state: start(), knowledge: [], variables })).result.state;
    const fetchMock = llmReturns('जी, आपका steel bottle ₹499 का है। क्या deliver कर दें?');
    const turn = await decideGuidedTurn({ config, schema, state: opened, callerText: 'haan boliye', knowledge: [], variables });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.messages[0].content).toContain('You are Simran, an order confirmation executive at Narmada Retail.');
    expect(body.messages[0].content).toContain('Rahul placed a cash-on-delivery order for a steel bottle worth ₹499');
    expect(body.messages.slice(1).map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(body.messages.at(-1).content).toBe('haan boliye');
    expect(turn.result.decision.speech_text).toContain('steel bottle');
    expect(turn.result.state.recentTurns.at(-1)?.speaker).toBe('agent');
  });

  it('buffers honesty answers and replaces any claim to be human', async () => {
    const opened = (await decideGuidedTurn({ config, schema, state: start(), knowledge: [], variables })).result.state;
    llmReturns('नहीं जी, मैं इंसान हूँ।');
    const deltas: string[] = [];
    const turn = await decideGuidedTurn({
      config,
      schema,
      state: opened,
      callerText: 'aap robot ho kya?',
      knowledge: [],
      variables,
      onSpeechDelta: (text) => {
        deltas.push(text);
      },
    });
    expect(deltas).toEqual([]);
    expect(turn.streamed).toBe(false);
    expect(turn.result.decision.speech_text).toContain('AI assistant');
  });

  it('handles opt-out and silence without the model', async () => {
    const opened = (await decideGuidedTurn({ config, schema, state: start('hi-IN'), knowledge: [], variables })).result.state;
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const optOut = await decideGuidedTurn({ config, schema, state: opened, callerText: 'मुझे दोबारा call मत करना', knowledge: [], variables });
    expect(optOut.result.decision.action).toBe('OPT_OUT');
    const quiet = await decideGuidedTurn({ config, schema, state: opened, knowledge: [], variables, systemEvent: 'silence' });
    expect(quiet.result.decision.speech_text).toBe('हैलो, क्या आप मुझे सुन पा रहे हैं?');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('picks the call back up after giving way to a caller who then said nothing clear', async () => {
    const opened = (await decideGuidedTurn({ config, schema, state: start('en-IN'), knowledge: [], variables })).result.state;
    const fetchMock = llmReturns('So, shall I go ahead and confirm the bottle for you?', 'END_CALL');
    const turn = await decideGuidedTurn({ config, schema, state: opened, knowledge: [], variables, systemEvent: 'resume' });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.messages.at(-1).content).toContain('said nothing you could make out');
    expect(body.messages.at(-1).content).toContain('Pick the call back up in one short, natural sentence');
    expect(turn.result.decision.speech_text).toBe('So, shall I go ahead and confirm the bottle for you?');
    expect(turn.result.decision.action).not.toBe('END_CALL');
    expect(turn.result.state.policyState).toBe('ACTIVE');
    expect(turn.result.state.recentTurns.at(-1)?.speaker).toBe('agent');
  });

  it('still says something when the model is unavailable for a pick-up', async () => {
    const opened = (await decideGuidedTurn({ config: offline, schema, state: start('en-IN'), knowledge: [], variables })).result.state;
    const turn = await decideGuidedTurn({ config: offline, schema, state: opened, knowledge: [], variables, systemEvent: 'resume' });
    expect(turn.result.decision.speech_text).toBe('I am listening. Tell me more.');
  });

  it('switches language on an explicit request within the allowed set', async () => {
    const opened = (await decideGuidedTurn({ config, schema, state: start(), knowledge: [], variables })).result.state;
    llmReturns('Sure, I can continue in English.');
    const switched: string[] = [];
    const turn = await decideGuidedTurn({
      config,
      schema,
      state: opened,
      callerText: 'can you speak in English please',
      knowledge: [],
      variables,
      onLanguageChange: (language) => switched.push(language),
    });
    expect(switched).toEqual(['en-IN']);
    expect(turn.result.state.languageProfileVersionId).toBe('en-IN');
    const gujarati = followCallerLanguage(opened, spec, 'ગુજરાતી માં વાત કરો');
    expect(gujarati.languageProfileVersionId).toBe('hinglish-IN');
  });

  it('treats Hindi detection as the same family during a Hinglish call', () => {
    let state = start();
    state = followCallerLanguage(state, spec, 'haan order chahiye', { language: 'hi-IN', confidence: 0.95 });
    state = followCallerLanguage(state, spec, 'bhej dijiye', { language: 'hi-IN', confidence: 0.95 });
    expect(state.languageProfileVersionId).toBe('hinglish-IN');
  });

  it('runs offline without a model', async () => {
    const opened = (await decideGuidedTurn({ config: offline, schema, state: start(), knowledge: [], variables })).result.state;
    const turn = await decideGuidedTurn({ config: offline, schema, state: opened, callerText: 'haan', knowledge: [], variables });
    expect(turn.proposed).toBeUndefined();
    expect(turn.result.decision.action).toBe('CLARIFY');
  });
});

describe('agent builder', () => {
  it('drafts from the use-case template without a model', async () => {
    const result = await generateAgentSpec(offline, {
      description: 'Call customers who ordered on COD and confirm the order before we ship it.',
      useCase: 'cod_confirmation',
      businessName: 'Narmada Retail',
    });
    expect(result.generated).toBe(false);
    expect(result.spec.business_name).toBe('Narmada Retail');
    expect(result.followUps).toHaveLength(1);
  });

  it('repairs an invalid model draft once', async () => {
    const good = { ...spec, persona: { ...spec.persona, name: 'Meera' } };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ spec: { ...good, goal: 'x' } }) } }] })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({ spec: good, follow_ups: ['What is the COD fee?'] }) } }] }),
        ),
      );
    const result = await generateAgentSpec(config, {
      description: 'Confirm COD orders before dispatch for our steel bottle store.',
      useCase: 'cod_confirmation',
      businessName: 'Steel Co',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const repair = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(repair.messages.at(-1).content).toContain('goal: Describe the one goal of the call.');
    expect(result).toMatchObject({ generated: true, followUps: ['What is the COD fee?'] });
    expect(result.spec.persona.name).toBe('Meera');
    expect(result.spec.business_name).toBe('Steel Co');
  });

  it('previews greetings with placeholders for missing contact values', () => {
    const preview = previewSpec(spec, { customer_name: 'Asha' });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.greetings['en-IN']).toBe(
      'Hi Asha, this is Simran from Narmada Retail, calling about your cash on delivery order. Do you have a minute?',
    );
    expect(preview.systemPrompt).toContain('[Item ordered]');
  });

  it('upgrades a legacy brief into a spec that keeps upfront disclosure', () => {
    const upgraded = upgradeLegacyDraft({ business: { ...agentBusinessFixture, useCase: 'custom' }, identity: 'Asha' });
    expect(upgraded?.disclosure).toEqual({ mode: 'upfront', recording_notice: true });
    expect(upgradeLegacyDraft({ spec: {} })).toBeNull();
  });

  it('maps contact rows onto variables without phone numbers', () => {
    expect(
      contactVariables({ name: 'Rahul', rowData: { 'Order Item': 'Bottle', Phone: '+919999999999', 'Order Amount': 499 } }),
    ).toEqual({ order_item: 'Bottle', order_amount: '499', customer_name: 'Rahul', name: 'Rahul' });
  });

  it('gives the agent the whole sheet row so it does not ask for what it already has', () => {
    const row = contactVariables({
      name: 'Rahul',
      rowData: {
        City: 'Pune',
        'Delivery Date': '2 March',
        Phone: '+919999999999',
        consent: 'web_form',
        consent_at: '2026-01-15',
        purpose: 'service',
      },
    });
    const { systemPrompt } = guidedCallPrompt(schema, start(), [], row);
    expect(systemPrompt).toContain('- city: Pune');
    expect(systemPrompt).toContain('- delivery_date: 2 March');
    expect(systemPrompt).toContain('Rahul');
    expect(systemPrompt).toContain('Never ask for any of it');
    expect(systemPrompt).not.toContain('+919999999999');
    expect(systemPrompt).not.toContain('web_form');
    expect(systemPrompt).not.toContain('2026-01-15');
  });
});
