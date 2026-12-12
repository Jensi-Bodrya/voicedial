import { expect, test } from './test';

const person = (i: number, over: Record<string, unknown> = {}) => ({
  contactId: `c${i}`,
  name: `Person ${i}`,
  phone: `+1415555100${i}`,
  details: {},
  result: 'not_called',
  goalAchieved: null,
  attempts: 0,
  lastCallId: null,
  durationSeconds: null,
  answers: {},
  summary: '',
  sentiment: '',
  flags: [],
  analyzed: false,
  ...over,
});

test('a new campaign defaults to contact-local time and can start with an override', async ({ page }) => {
  let created: Record<string, unknown> | undefined;
  let started = false;
  await page.route('**/api/v1/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const method = route.request().method();
    if (pathname === '/api/v1/campaigns/setup')
      return route.fulfill({
        json: {
          agents: [{ id: 'a', name: 'Feedback agent', versionId: 'ver' }],
          lists: [{ id: 'l', name: 'October customers', validCount: 40, countries: { US_CA: 40 } }],
          numbers: [{ id: 'n', e164: '+14155550000', provider: 'telnyx' }],
          credits: 1000,
          callCreditsPerMinute: 5,
          maxLines: 2,
        },
      });
    if (pathname === '/api/v1/campaigns' && method === 'POST') {
      created = route.request().postDataJSON();
      return route.fulfill({ json: { id: 'cmp' } });
    }
    if (pathname === '/api/v1/campaigns') return route.fulfill({ json: { campaigns: [] } });
    if (pathname === '/api/v1/campaigns/cmp/start') {
      started = true;
      return route.fulfill({ json: { status: 'RUNNING' } });
    }
    if (pathname === '/api/v1/campaigns/cmp')
      return route.fulfill({
        json: { campaign: { id: 'cmp', name: 'x', status: 'RUNNING', concurrency: 1 }, audienceCount: 40 },
      });
    if (pathname.endsWith('/results')) return route.fulfill({ json: { fields: [], rows: [] } });
    if (pathname.endsWith('/live'))
      return route.fulfill({
        json: { status: 'RUNNING', pauseReason: null, active: [], rows: [], waitingFor: null, cursor: new Date().toISOString() },
      });
    return route.fulfill({ json: {} });
  });
  await page.goto('/app/campaigns');
  await page.getByRole('button', { name: 'New campaign' }).click();
  await expect(page.getByLabel('Who should we call?')).toHaveValue('l');
  await expect(page.getByLabel('Which agent should call them?')).toHaveValue('ver');
  await expect(page.getByText('US / Canada calls come from +14155550000.')).toBeVisible();
  await expect(page.getByLabel('Calling starts')).toHaveValue('10');
  const timezone = page.getByLabel('Calling timezone');
  // The picker is a searchable combobox that starts on each contact's local time.
  await expect(timezone).toHaveValue(/local time \(automatic\)/);
  await timezone.click();
  await timezone.fill('Los Angeles');
  await page.getByRole('option', { name: /Los Angeles/ }).click();
  await page.getByRole('button', { name: 'Start calling' }).click();
  await expect(page).toHaveURL(/\/app\/campaigns\/cmp/);
  expect(created).toMatchObject({
    agentVersionId: 'ver',
    contactListId: 'l',
    phoneNumberId: 'n',
    callerIds: { telnyx: 'n' },
    concurrency: 1,
    schedule: { startHour: 10, endHour: 18, timezoneOverride: 'America/Los_Angeles' },
  });
  expect(String(created?.name)).toContain('October customers');
  expect(created?.budget).toBeUndefined();
  expect(started).toBe(true);
});

test('a running campaign updates by itself and finishes when the last call ends', async ({ page }) => {
  let round = 0;
  const liveRequests: string[] = [];
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const { pathname } = url;
    if (pathname === '/api/v1/campaigns/cmp')
      return route.fulfill({
        json: {
          campaign: { id: 'cmp', name: 'October customers', status: 'RUNNING', concurrency: 1 },
          audienceCount: 2,
          contactListName: 'October',
        },
      });
    if (pathname.endsWith('/results'))
      return route.fulfill({
        json: {
          fields: [{ id: 'rating', label: 'Rating', type: 'rating' }],
          rows: [person(1, { result: 'in_progress' }), person(2)],
        },
      });
    if (pathname.endsWith('/live')) {
      round += 1;
      liveRequests.push(url.search);
      const cursor = new Date().toISOString();
      if (round === 1)
        return route.fulfill({
          json: { status: 'RUNNING', pauseReason: null, active: [{ contactId: 'c1', callId: 'k1', state: 'IN_PROGRESS' }], rows: [], waitingFor: null, cursor },
        });
      if (round === 2)
        return route.fulfill({
          json: {
            status: 'RUNNING',
            pauseReason: null,
            active: [{ contactId: 'c2', callId: 'k2', state: 'RINGING' }],
            rows: [
              person(1, { result: 'reached', lastCallId: 'k1', answers: { rating: '4' }, analyzed: true, summary: 'Happy with delivery.', goalAchieved: true }),
              person(2, { result: 'in_progress', lastCallId: 'k2' }),
            ],
            waitingFor: null,
            cursor,
          },
        });
      return route.fulfill({
        json: {
          status: 'COMPLETED',
          pauseReason: null,
          active: [],
          rows: round === 3 ? [person(2, { result: 'reached', lastCallId: 'k2', analyzed: true, summary: 'Asked for a refund.', flags: ['Unhappy caller'] })] : [],
          waitingFor: null,
          cursor,
        },
      });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/app/campaigns/cmp');
  await expect(page.locator('.campaign-line')).toHaveText('On a call with Person 1');
  await expect(page.locator('.campaign-line')).toHaveText('Calling Person 2', { timeout: 8000 });
  await expect(page.getByText('Happy with delivery.')).toBeVisible();
  await expect(page.locator('.results-table')).toContainText('Goal met');
  await expect(page.locator('.campaign-status').first()).toHaveText('Completed', { timeout: 8000 });
  await expect(page.locator('.campaign-line')).toHaveText('All 2 contacts done.');
  await expect(page.locator('.flag')).toHaveText('Unhappy caller');
  await expect(page.getByText('2 of 2 done')).toBeVisible();
  // Every request after the first asks only for what changed.
  expect(liveRequests.every((query) => query.includes('since='))).toBe(true);
  // Nothing is left to wait for, so the page stops asking.
  const asked = round;
  await page.waitForTimeout(4000);
  expect(round).toBe(asked);
});

test('out-of-hours and out-of-credits say what is happening and what to do', async ({ page }) => {
  const opens = new Date(Date.now() + 3_600_000).toISOString();
  let status = 'RUNNING';
  await page.route('**/api/v1/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/v1/campaigns/cmp')
      return route.fulfill({
        json: { campaign: { id: 'cmp', name: 'Evening', status: 'RUNNING', concurrency: 1 }, audienceCount: 1 },
      });
    if (pathname.endsWith('/results')) return route.fulfill({ json: { fields: [], rows: [person(1)] } });
    if (pathname.endsWith('/live')) {
      const paused = status === 'PAUSED';
      status = 'PAUSED';
      return route.fulfill({
        json: {
          status: paused ? 'PAUSED' : 'RUNNING',
          pauseReason: paused ? 'Out of credits. Add credits, then resume.' : null,
          active: [],
          rows: [],
          waitingFor: paused ? null : opens,
          cursor: new Date().toISOString(),
        },
      });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/app/campaigns/cmp');
  await expect(page.locator('.campaign-line')).toContainText('Waiting for calling hours');
  await expect(page.locator('.campaign-line')).toHaveText('Out of credits. Add credits, then resume.', { timeout: 8000 });
  await expect(page.getByRole('button', { name: 'Add 1,000 credits' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
});

test('a finished campaign calls again only the groups picked', async ({ page }) => {
  let rerunBody: unknown;
  await page.route('**/api/v1/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/v1/campaigns/cmp/rerun') {
      rerunBody = route.request().postDataJSON();
      return route.fulfill({ json: { status: 'RUNNING', queued: 2 } });
    }
    if (pathname === '/api/v1/campaigns/cmp')
      return route.fulfill({
        json: {
          campaign: { id: 'cmp', name: 'October customers', status: 'COMPLETED', concurrency: 1 },
          audienceCount: 6,
          contactListName: 'October',
          rerunCount: 5,
          rerun: { no_answer: 2, voicemail: 3, failed: 0, not_heard: 0 },
        },
      });
    if (pathname.endsWith('/results')) return route.fulfill({ json: { fields: [], rows: [person(1, { result: 'voicemail' })] } });
    if (pathname.endsWith('/live'))
      return route.fulfill({
        json: { status: 'RUNNING', pauseReason: null, active: [], rows: [], waitingFor: null, cursor: new Date().toISOString() },
      });
    return route.fulfill({ json: {} });
  });
  await page.goto('/app/campaigns/cmp');
  await page.getByRole('button', { name: 'Call 5 again…' }).click();
  const picker = page.getByRole('region', { name: 'Who to call again' });
  // Only groups with someone in them are offered, and all of them start ticked.
  await expect(picker.getByRole('checkbox')).toHaveCount(2);
  await expect(picker.getByLabel(/Went to voicemail/)).toBeChecked();
  await picker.getByLabel(/Went to voicemail/).uncheck();
  await picker.getByRole('button', { name: 'Call 2 people again' }).click();
  await expect.poll(() => rerunBody).toEqual({ groups: ['no_answer'] });
});

test('a summary that never arrives stops the page asking after the wait runs out', async ({ page }) => {
  await page.clock.install();
  let detailLoads = 0;
  let liveCalls = 0;
  await page.route('**/api/v1/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/v1/campaigns/cmp') {
      detailLoads += 1;
      return route.fulfill({
        json: {
          campaign: { id: 'cmp', name: 'October customers', status: 'COMPLETED', concurrency: 1 },
          audienceCount: 1,
          contactListName: 'October',
          rerunCount: 0,
          rerun: null,
        },
      });
    }
    // Reached, but its summary is never written.
    if (pathname.endsWith('/results'))
      return route.fulfill({ json: { fields: [], rows: [person(1, { result: 'reached', analyzed: false })] } });
    if (pathname.endsWith('/live')) {
      liveCalls += 1;
      return route.fulfill({
        json: { status: 'COMPLETED', pauseReason: null, active: [], rows: [], waitingFor: null, cursor: new Date().toISOString() },
      });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/app/campaigns/cmp');
  await expect(page.getByText('Person 1')).toBeVisible();
  await expect.poll(() => liveCalls).toBeGreaterThan(0);
  // An already completed campaign loads its details once.
  expect(detailLoads).toBe(1);
  // Past the five-minute wait for summaries, polling stops for good.
  for (let i = 0; i < 70; i += 1) await page.clock.runFor(5_000);
  const settled = liveCalls;
  for (let i = 0; i < 12; i += 1) await page.clock.runFor(5_000);
  expect(liveCalls).toBe(settled);
});
