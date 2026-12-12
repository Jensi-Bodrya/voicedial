import { test, expect } from './test';

for (const target of [
  { language: 'en-CA', voice: 'en-CA-LiamNeural', label: 'Liam · male' },
  { language: 'hi-IN', voice: 'hi-IN-MadhurNeural', label: 'Madhur · male' },
]) {
  test(`audition then save an Azure voice for ${target.language}`, async ({ page }) => {
    const draft: Record<string, any> = {
      identity: 'Appointment assistant',
      speech: { stack: 'workspace', language: 'en-IN', voice: 'simran_en_customer', pace: 1 },
      business: {
        useCase: 'custom',
        businessName: 'North Star Clinic',
        businessDetails: 'We provide appointment scheduling for existing patients.',
        audience: 'Patients requesting a callback',
        objective: 'Find a convenient appointment time',
        successCriteria: 'A preferred date and time',
        handoff: 'Record a callback request for the clinic team.',
        instructions: 'Ask one question at a time and confirm the appointment request.',
      },
      goal: { fields: [] },
    };
    const detail = {
      agent: {
        id: 'voice-choice',
        name: 'Appointment assistant',
        status: 'DRAFT',
        templateKey: 'open_conversation',
        currentDraftJson: draft,
      },
      versions: [],
      profiles: [],
    };
    await page.route('**/api/v1/me', (route) =>
      route.fulfill({
        json: { role: 'OWNER', email: 'test@voice.test', organisation: { name: 'Test clinic' } },
      }),
    );
    await page.route('**/api/v1/agents/voice-choice', (route) => route.fulfill({ json: detail }));
    await page.route('**/api/v1/speech-options', (route) =>
      route.fulfill({
        json: {
          freeSpeech: { ready: false, reason: 'Not enabled' },
          azureSpeech: { ready: true, reason: '' },
          voices: {},
        },
      }),
    );
    let preview: any;
    await page.route('**/api/v1/voice-preview', (route) => {
      preview = route.request().postDataJSON();
      // Valid short PCM WAV; playback uses the real browser audio element.
      const wav = Buffer.alloc(44 + 3200);
      wav.write('RIFF');
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.write('WAVEfmt ', 8);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(16000, 24);
      wav.writeUInt32LE(32000, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write('data', 36);
      wav.writeUInt32LE(3200, 40);
      return route.fulfill({ contentType: 'audio/wav', body: wav });
    });
    let saved: any;
    await page.route('**/api/v1/agents/voice-choice/draft', (route) => {
      saved = route.request().postDataJSON();
      Object.assign(draft, saved);
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto('/app/agents/voice-choice');
    await page.getByLabel('Speech option', { exact: true }).selectOption('azure');
    await page.getByLabel('Speech language', { exact: true }).selectOption(target.language);
    await page.getByLabel('Speaking speed', { exact: true }).selectOption('0.92');
    await page
      .getByLabel('Voice sample', { exact: true })
      .fill('Hello, your appointment is on Friday at ten.');
    await page.getByRole('button', { name: `Preview ${target.label}`, exact: true }).click();
    await expect(page.locator('audio')).toHaveAttribute('src', /^blob:/);
    expect(preview).toMatchObject({
      speech: { stack: 'azure', language: target.language, voice: target.voice, pace: 0.92 },
      text: 'Hello, your appointment is on Friday at ten.',
    });
    // Auditioning must not silently change the agent's selected voice.
    await expect(page.getByLabel('Speech voice', { exact: true })).not.toHaveValue(target.voice);
    await page.getByRole('button', { name: `Use ${target.label}`, exact: true }).click();
    await expect(page.getByLabel('Speech voice', { exact: true })).toHaveValue(target.voice);
    await page
      .getByRole('group', { name: 'Speech configuration', exact: true })
      .screenshot({ path: `/tmp/azure-voice-${target.language}.png` });
    await page.getByRole('button', { name: 'Save agent setup', exact: true }).click();
    await expect.poll(() => saved?.speech?.voice).toBe(target.voice);
    await expect(page.getByLabel('Speech voice', { exact: true })).toHaveValue(target.voice);
    expect(saved.speech).toMatchObject({ stack: 'azure', language: target.language, pace: 0.92 });
    // Switching providers cannot leave an unsupported North American voice on the India stack.
    await page.getByLabel('Speech option', { exact: true }).selectOption('workspace');
    await expect(page.getByLabel('Speech language', { exact: true })).toHaveValue(
      target.language === 'hi-IN' ? 'hi-IN' : 'en-IN',
    );
  });
}

test('preview failure is recoverable and does not select a voice', async ({ page }) => {
  await page.route('**/api/v1/me', (route) =>
    route.fulfill({ json: { role: 'OWNER', organisation: { name: 'Test' } } }),
  );
  await page.route('**/api/v1/agents/voice-error', (route) =>
    route.fulfill({
      json: {
        agent: {
          id: 'voice-error',
          templateKey: 'open_conversation',
          name: 'Test agent',
          status: 'DRAFT',
          currentDraftJson: {
            speech: { stack: 'azure', language: 'en-US', voice: 'en-US-JennyNeural', pace: 1 },
            goal: { fields: [] },
          },
        },
        versions: [],
        profiles: [],
      },
    }),
  );
  await page.route('**/api/v1/speech-options', (route) =>
    route.fulfill({
      json: { freeSpeech: { ready: false }, azureSpeech: { ready: true }, voices: {} },
    }),
  );
  await page.route('**/api/v1/voice-preview', (route) =>
    route.fulfill({ status: 503, json: { error: 'unavailable' } }),
  );
  await page.goto('/app/agents/voice-error');
  const preview = page.getByRole('button', { name: 'Preview Guy · male', exact: true });
  await preview.click();
  await expect(page.getByRole('alert').filter({ hasText: 'could not be previewed' })).toBeVisible();
  await expect(preview).toBeEnabled();
  await expect(page.getByLabel('Speech voice', { exact: true })).toHaveValue('en-US-JennyNeural');
});
