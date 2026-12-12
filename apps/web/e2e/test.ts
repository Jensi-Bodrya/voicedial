import { test as base, type Page } from '@playwright/test';

export { expect, type Page } from '@playwright/test';

/** A workspace that has finished setup, so the corner guide stays closed unless a test opens it. */
export const SETUP_COMPLETE = {
  agent: 'ready',
  agentId: 'agent',
  contacts: 1,
  credits: 1000,
  minuteCredits: 5,
  numberCredits: 300,
  numbers: 1,
  numberPending: false,
  campaign: 'started',
  draftCampaignId: null,
  complete: true,
  next: '',
  dismissed: false,
};
const PROGRESS = '**/api/v1/onboarding/progress';

async function answerProgress(page: Page) {
  await page.unroute(PROGRESS).catch(() => undefined);
  await page.route(PROGRESS, (route) => route.fulfill({ json: SETUP_COMPLETE }));
}

/**
 * Tests mock the API with catch-all routes that would answer setup progress with unrelated data
 * and open the guide over the page. The newest route wins, so progress is re-added after each one.
 * A test that needs its own progress routes the exact progress URL; that route is left alone.
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    const route = page.route.bind(page);
    let custom = false;
    page.route = (async (...args: Parameters<Page['route']>) => {
      if (args[0] === PROGRESS) custom = true;
      const added = await route(...args);
      if (!custom && args[0] !== PROGRESS) await answerProgress(page);
      return added;
    }) as Page['route'];
    await route(PROGRESS, (r) => r.fulfill({ json: SETUP_COMPLETE }));
    await use(page);
  },
});
