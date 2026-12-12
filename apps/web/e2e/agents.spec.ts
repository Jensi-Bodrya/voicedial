import { test, expect } from './test';

const speechOptions = {
  freeSpeech: { ready: false, reason: 'Prepare the Whisper models on the realtime server.' },
  voices: {
    'en-IN': [{ id: 'en-IN-NeerjaNeural', name: 'Neerja' }],
    'hi-IN': [
      { id: 'hi-IN-SwaraNeural', name: 'Swara' },
      { id: 'hi-IN-MadhurNeural', name: 'Madhur' },
    ],
  },
};

const codTemplate = {
  key: 'cod_confirmation',
  title: 'COD order confirmation',
  summary: 'Confirms cash-on-delivery orders before dispatch.',
  factsHint: 'Delivery times and the cancellation policy.',
  spec: {
    spec_version: 2,
    use_case: 'cod_confirmation',
    business_name: 'Your Store',
    persona: { name: 'Simran', gender: 'female', role: 'an order confirmation executive', personality: '' },
    tone: '',
    direction: 'outbound',
    context: '{{customer_name}} placed a cash on delivery order.',
    goal: 'Confirm the customer still wants the order.',
    done_when: 'the customer confirms or cancels',
    steps: ['Confirm the order and the amount.'],
    facts: '',
    unhappy_paths: { busy: '', not_interested: '', wrong_person: '', unknown_question: '', custom: [] },
    guardrails: [],
    greeting: { 'hinglish-IN': 'Hello {{customer_name}} जी, मैं {{business_name}} से {{agent_name}} बोल रही हूँ। एक minute बात कर सकते हैं?' },
    outcomes: [{ id: 'order_status', label: 'Order decision', type: 'enum', options: ['confirmed', 'cancelled'] }],
    success_rule: { outcome: 'order_status', op: 'equals', value: 'confirmed' },
    variables: [{ key: 'customer_name', label: 'Customer name', required: true }],
    disclosure: { mode: 'on_ask', recording_notice: false },
    languages: { start: 'hinglish-IN', allowed: ['hinglish-IN'] },
  },
};

test('new agents start from a template and need a real business name before creation', async ({ page }) => {
  await page.route('**/api/v1/me', (route) =>
    route.fulfill({
      json: { role: 'OWNER', email: 'test@voice.test', organisation: { name: 'Test workspace' } },
    }),
  );
  await page.route('**/api/v1/agents', (route) => route.fulfill({ json: { agents: [] } }));
  await page.route('**/api/v1/speech-options', (route) => route.fulfill({ json: speechOptions }));
  await page.route('**/api/v1/agent-templates', (route) => route.fulfill({ json: { templates: [codTemplate] } }));
  await page.route('**/api/v1/agent-specs/preview', async (route) => {
    const { spec } = route.request().postDataJSON() as { spec: { business_name: string } };
    const placeholder = /^your store$/i.test(spec.business_name);
    await route.fulfill({
      json: {
        ok: true,
        lint: placeholder
          ? [{ level: 'error', path: 'business_name', message: 'Replace the placeholder with your real business name.' }]
          : [],
        greetings: { 'hinglish-IN': 'Hello जी, मैं Narmada Retail से Simran बोल रही हूँ। एक minute बात कर सकते हैं?' },
        systemPrompt: '# Voice rules',
      },
    });
  });
  await page.goto('/app/agents');
  await expect(page.getByRole('heading', { name: 'Let’s build your agent' })).toBeVisible();
  await page.getByText('Prefer a starting template?').click();
  await page.getByRole('button', { name: /COD order confirmation/ }).click();
  await expect(page.getByLabel('Agent name', { exact: true })).toHaveValue('COD order confirmation');
  const create = page.getByRole('button', { name: 'Create agent', exact: true });
  await expect(page.getByText('Replace the placeholder with your real business name.').first()).toBeVisible();
  await create.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Review the highlighted details' })).toBeVisible();
  await page.getByLabel('Business name', { exact: true }).fill('Narmada Retail');
  await expect(create).toBeEnabled();
  await expect(page.getByText('How the call opens')).toBeVisible();
});

test('editing speech configuration saves the selected profile and requires saving before publishing', async ({
  page,
}) => {
  const business = {
    useCase: 'custom',
    businessName: 'Example Retail',
    businessDetails: 'We sell household goods to existing customers.',
    audience: 'Customers who requested a follow-up.',
    objective: 'Record whether the customer wants a callback.',
    successCriteria: 'Preferred callback time',
    handoff: 'Record a request for the support team without promising a time.',
    instructions: 'Ask one question at a time and use only approved facts.',
  };
  const detail = {
    agent: {
      id: 'agent-review',
      name: 'Review agent',
      status: 'DRAFT',
      templateKey: 'open_conversation',
      currentDraftJson: {
        identity: 'Review assistant',
        business,
        speech: { stack: 'workspace', language: 'en-IN', voice: 'en-IN-NeerjaNeural', pace: 1 },
        goal: { fields: [] },
      },
    },
    versions: [],
    profiles: [],
  };
  let saved: Record<string, any> | undefined;
  await page.route('**/api/v1/me', (route) =>
    route.fulfill({
      json: { role: 'OWNER', email: 'test@voice.test', organisation: { name: 'Test workspace' } },
    }),
  );
  await page.route('**/api/v1/speech-options', (route) => route.fulfill({ json: speechOptions }));
  await page.route('**/api/v1/agents/agent-review', (route) => route.fulfill({ json: detail }));
  await page.route('**/api/v1/agents/agent-review/draft', (route) => {
    saved = route.request().postDataJSON();
    detail.agent.name = saved!.name;
    Object.assign(detail.agent.currentDraftJson, saved);
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/app/agents/agent-review');
  await page.getByLabel('Agent name', { exact: true }).fill('Edited review agent');
  await expect(page.getByLabel('Speech option', { exact: true })).toContainText('Free speech');
  await page.getByLabel('Speech option', { exact: true }).selectOption('whisper_edge');
  await page.getByLabel('Recognition model', { exact: true }).selectOption('small');
  await page.getByLabel('Speech language', { exact: true }).selectOption('hi-IN');
  await page.getByLabel('Speech voice', { exact: true }).selectOption('hi-IN-MadhurNeural');
  await page.getByLabel('Speaking speed', { exact: true }).selectOption('1.08');
  await expect(page.getByRole('button', { name: 'Publish version', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Save agent setup', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Edited review agent', exact: true }),
  ).toBeVisible();
  expect(saved).toMatchObject({
    name: 'Edited review agent',
    speech: {
      stack: 'whisper_edge',
      language: 'hi-IN',
      voice: 'hi-IN-MadhurNeural',
      pace: 1.08,
      recognitionModel: 'small',
    },
  });
  await expect(page.getByLabel('Speech voice', { exact: true })).toHaveValue('hi-IN-MadhurNeural');
});

async function setupCreation(page: import('@playwright/test').Page, previewFails = false) {
  const requests: Record<string, any>[] = [];
  let failSave = false;
  await page.route('**/api/v1/me', (route) => route.fulfill({ json: { role: 'OWNER', organisation: { name: 'Test workspace' } } }));
  await page.route('**/api/v1/agent-templates', (route) => route.fulfill({ json: { templates: [codTemplate] } }));
  await page.route('**/api/v1/speech-options', (route) => route.fulfill({ json: speechOptions }));
  await page.route('**/api/v1/agents/generate', async (route) => {
    const body = route.request().postDataJSON();
    requests.push({ kind: 'generate', ...body });
    const spec = { ...codTemplate.spec, business_name: body.businessName,
      languages: { start: body.startLanguage, allowed: body.languages }, facts: body.businessText,
      greeting: Object.fromEntries(body.languages.map((language: string) => [language, 'Hello, may I confirm your order?'])) };
    await route.fulfill({ json: { spec, followUps: [], generated: true } });
  });
  await page.route('**/api/v1/agent-specs/preview', (route) => previewFails ? route.abort('failed') : route.fulfill({ json: { ok: true, lint: [], greetings: {}, systemPrompt: 'Call instructions' } }));
  await page.route('**/api/v1/agents', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { agents: [] } });
    requests.push({ kind: 'create', ...route.request().postDataJSON() });
    return failSave
      ? route.fulfill({ status: 400, json: { error: 'Please review the agent details.', details: ['Add an opening line for the starting language.'] } })
      : route.fulfill({ json: { id: 'created-agent' } });
  });
  await page.route('**/api/v1/agents/created-agent', (route) => route.fulfill({ json: { agent: { id: 'created-agent', name: 'Saved agent', currentDraftJson: { spec: codTemplate.spec } }, versions: [], profiles: [] } }));
  return { requests, setFailSave: (value: boolean) => { failSave = value; } };
}

async function answerQuestions(page: import('@playwright/test').Page) {
  await page.getByLabel('Agent purpose', { exact: true }).fill('Confirm cash-on-delivery orders before dispatch.');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Business name', { exact: true }).fill('Narmada Retail');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Audience', { exact: true }).fill('Customers who placed an order yesterday.');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Starting language', { exact: true }).selectOption('hi-IN');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Business facts', { exact: true }).fill('Delivery takes 3 days. Support is available from 9 am to 6 pm.');
}

test('guided conversation validates answers, preserves edits and creates the reviewed agent', async ({ page }) => {
  const state = await setupCreation(page);
  await page.goto('/app/agents');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'at least 15 characters' })).toBeVisible();
  expect(state.requests).toHaveLength(0);
  await answerQuestions(page);
  await page.getByRole('button', { name: 'Edit business name answer', exact: true }).click();
  await expect(page.getByLabel('Business name', { exact: true })).toHaveValue('Narmada Retail');
  await page.getByLabel('Business name', { exact: true }).fill('Narmada Home');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByLabel('Audience', { exact: true })).toHaveValue('Customers who placed an order yesterday.');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByLabel('Business facts', { exact: true })).toHaveValue(/Delivery takes 3 days/);
  await page.getByRole('button', { name: 'Review my agent', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Review your agent', exact: true })).toBeVisible();
  expect(state.requests[0]).toMatchObject({ businessName: 'Narmada Home', startLanguage: 'hi-IN', businessText: expect.stringContaining('Delivery takes 3 days') });
  await page.getByLabel('Agent name', { exact: true }).fill('Order confirmation assistant');
  await page.getByLabel('Business name', { exact: true }).fill('Narmada Home Store');
  state.setFailSave(true);
  await page.getByRole('button', { name: 'Create agent', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Please review the agent details.' })).toContainText('Add an opening line');
  await expect(page.getByLabel('Agent name', { exact: true })).toHaveValue('Order confirmation assistant');
  state.setFailSave(false);
  await page.getByRole('button', { name: 'Create agent', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/agents\/created-agent$/);
  expect(state.requests.at(-1)).toMatchObject({ name: 'Order confirmation assistant', spec: { business_name: 'Narmada Home Store' }, speech: { language: 'hi-IN' } });
});

test('failed preview explains the failure and does not prevent saving a draft', async ({ page }) => {
  const state = await setupCreation(page, true);
  await page.goto('/app/agents');
  await answerQuestions(page);
  await page.getByRole('button', { name: 'Review my agent', exact: true }).click();
  await expect(page.getByText('The preview could not be loaded.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry preview' })).toBeVisible();
  await page.getByRole('button', { name: 'Create agent', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/agents\/created-agent$/);
  expect(state.requests.filter((request) => request.kind === 'create')).toHaveLength(1);
});

test('generation errors preserve the conversation for retry', async ({ page }) => {
  await setupCreation(page);
  await page.route('**/api/v1/agents/generate', (route) => route.fulfill({ status: 503, json: { error: 'Unavailable' } }));
  await page.goto('/app/agents');
  await answerQuestions(page);
  await page.getByRole('button', { name: 'Review my agent', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'The server could not complete this request' })).toBeVisible();
  await expect(page.getByLabel('Business facts', { exact: true })).toHaveValue(/Delivery takes 3 days/);
  await expect(page.getByRole('button', { name: 'Review my agent', exact: true })).toBeEnabled();
});

const exportedSpeech = {
  stack: 'workspace',
  language: 'hinglish-IN',
  voice: 'shubh_enhi_banking',
  pace: 0.92,
  recognitionModel: 'auto',
};

for (const legacy of [false, true]) {
  test(`Markdown round trip restores a ${legacy ? 'legacy' : 'spec'} agent for review`, async ({ page }) => {
    const state = await setupCreation(page);
    const business = {
      useCase: 'custom',
      businessName: 'Narmada Retail',
      businessDetails: 'Orders are dispatched within 3 days.',
      audience: 'Customers who placed an order.',
      objective: 'Confirm the pending order.',
      successCriteria: 'Customer confirmation',
      handoff: 'Record requests for the support team.',
      instructions: 'Ask one question at a time and confirm the order.',
    };
    const spec = {
      ...codTemplate.spec,
      business_name: business.businessName,
      facts: 'Delivery takes 3 days.\n## Weekend hours\nClosed on Sundays.',
      outcomes: codTemplate.spec.outcomes.map((outcome) => ({ ...outcome, required: false, confirm: false })),
    };
    const configuration = legacy
      ? { identity: 'Riya', business }
      : { spec };
    const name = 'Order confirmation';
    await page.route('**/api/v1/agents/export-source', (route) => route.fulfill({
      json: {
        agent: {
          name, status: 'DRAFT', templateKey: 'open_conversation',
          currentDraftJson: { ...configuration, speech: exportedSpeech },
        },
        profiles: [],
        versions: [],
      },
    }));

    await page.goto('/app/agents/export-source');
    const downloading = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export agent', exact: true }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe('Order-confirmation.md');
    const path = await download.path();
    expect(path).not.toBeNull();

    await page.goto('/app/agents');
    const upload = page.getByRole('button', { name: 'Upload Markdown', exact: true });
    await expect(upload).toBeVisible();
    if (!legacy) {
      await page.getByLabel('Agent Markdown file').setInputFiles({
        name: 'invalid.md', mimeType: 'text/markdown', buffer: Buffer.from('# Ordinary Markdown'),
      });
      await expect(page.getByRole('alert').filter({
        hasText: 'Choose a Markdown file downloaded with Export agent',
      })).toBeVisible();
    }
    const choosing = page.waitForEvent('filechooser');
    await upload.click();
    const chooser = await choosing;
    const { readFile } = await import('node:fs/promises');
    await chooser.setFiles({
      name: download.suggestedFilename(), mimeType: 'text/markdown', buffer: await readFile(path!),
    });
    await expect(page.getByRole('heading', { name: 'Review your agent' })).toBeVisible();
    await expect(page.getByLabel('Agent name', { exact: true })).toHaveValue(name);
    await expect(page.getByLabel('Business name', { exact: true })).toHaveValue(business.businessName);
    await expect(page.getByLabel('Speech voice', { exact: true })).toHaveValue(exportedSpeech.voice);
    if (legacy) {
      await expect(page.getByLabel('Spoken name', { exact: true })).toHaveValue('Riya');
    } else {
      await expect(page.getByLabel('Facts it may share', { exact: true })).toHaveValue(spec.facts);
    }
    expect(state.requests).toHaveLength(0);
    await page.getByRole('button', { name: 'Create agent', exact: true }).click();
    await expect(page).toHaveURL(/\/app\/agents\/created-agent$/);
    expect(state.requests).toEqual([{
      kind: 'create', name, speech: exportedSpeech, ...configuration,
      ...(legacy ? { templateKey: 'open_conversation' } : {}),
    }]);
  });
}
