import { test, expect } from './test';
const brands = /plivo|exotel|telnyx|telynx|exophone|sarvam|deepseek|livekit|whisper|microsoft/i;

test('settings use service labels', async ({ page }) => {
  const requests: string[] = [];
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    const data =
      path === '/api/v1/service-status'
        ? {
            internationalEnabled: true,
            services: [
              { name: 'Indian calling', configured: true },
              { name: 'International calling', configured: true },
            ],
          }
        : path === '/api/v1/service-status/probe'
          ? { probes: [{ name: 'Indian calling', ok: false, detail: 'Connection unavailable' }] }
          : path === '/api/v1/caller-ids'
            ? route.request().method() === 'POST'
              ? { id: 'number' }
              : {
                  numbers: [
                    { e164: '+918012345678', region: 'india' },
                    { e164: '+12125550123', region: 'international' },
                  ],
                }
            : path === '/api/v1/speech-options'
              ? { freeSpeech: { ready: false, reason: 'Whisper backend unavailable' } }
              : { role: 'OWNER', organisation: { name: 'My workspace' } };
    return route.fulfill({ json: data });
  });
  await page.goto('/app/settings');
  // Caller IDs are now picked on the plan page from available numbers, not typed in settings.
  await page.getByRole('button', { name: 'Check connection' }).click();
  await expect(page.getByText('Connection unavailable')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(brands);
  expect(requests.join(' ')).not.toMatch(brands);
  await page.screenshot({ path: '/tmp/voicedial-white-label-settings.png', fullPage: true });
});

test('upstream integration failures show a neutral customer message', async ({ page }) => {
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/plan'))
      return route.fulfill({
        json: {
          balance: 1000,
          numberCredits: 300,
          callCreditsPerMinute: 5,
          lanes: { US_CA: { pool: 0, purchase: true }, IN: { pool: 0, purchase: false } },
          purchases: [],
        },
      });
    if (path.endsWith('/available'))
      return route.fulfill({
        status: 503,
        json: { error: 'PLIVO_AUTH_TOKEN missing; Telnyx and Exotel credentials unavailable' },
      });
    return route.fulfill({ json: { role: 'OWNER' } });
  });
  await page.goto('/app/plan');
  await expect(page.getByRole('alert').filter({ hasText: 'could not complete this request' })).toBeVisible();
  // Numbers cannot be listed, so the page offers the way to still get one.
  await expect(page.getByRole('button', { name: 'Request a number' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(brands);
});

test('call activity hides raw supplier diagnostics', async ({ page }) => {
  await page.route('**/api/v1/**', (route) =>
    route.fulfill({
      json:
        new URL(route.request().url()).pathname === '/api/v1/me'
          ? { role: 'OWNER' }
          : {
              call: { state: 'COMPLETED', provider: 'plivo', createdAt: '2026-10-24T00:00:00Z' },
              turns: [],
              fields: [],
              evidence: [],
              usage: [{ id: 'usage', category: 'telnyx', cost: 1 }],
              quality: { latencyJson: { sarvam_stt_ms: 100 } },
              traces: [
                {
                  id: 'trace',
                  source: 'exotel',
                  event: 'telnyx_call_failed',
                  createdAt: '2026-10-24T00:00:00Z',
                  detailJson: {
                    provider: 'plivo',
                    url: 'https://api.plivo.com',
                    error: 'PLIVO_AUTH_TOKEN',
                  },
                },
              ],
            },
    }),
  );
  await page.goto('/app/calls/example');
  await expect(page.getByRole('heading', { name: 'Call activity' })).toBeVisible();
  await page.locator('.trace summary').click();
  await expect(page.locator('body')).not.toContainText(brands);
  await expect(page.getByText('VoiceDial voice')).toBeVisible();
});
