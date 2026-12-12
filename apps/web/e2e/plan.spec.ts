import { expect, test } from './test';

const INR_BILLING = {
  country: 'IN',
  currency: 'INR',
  creditsPerPack: 100,
  packPriceMinor: 10000,
  numberPriceMinor: 30000,
  minutePriceMinor: 500,
  packs: [
    { credits: 300, amountMinor: 30000 },
    { credits: 1000, amountMinor: 100000 },
    { credits: 2500, amountMinor: 250000 },
    { credits: 5000, amountMinor: 500000 },
  ],
  maxCredits: 100000,
  checkoutEnabled: true,
};
const USD_BILLING = {
  ...INR_BILLING,
  country: 'US',
  currency: 'USD',
  packPriceMinor: 100,
  numberPriceMinor: 300,
  minutePriceMinor: 5,
  packs: INR_BILLING.packs.map((pack) => ({ ...pack, amountMinor: pack.credits })),
};

const lanes = (purchase: { US_CA: boolean; IN: boolean }) => ({
  US_CA: { pool: 0, purchase: purchase.US_CA },
  IN: { pool: 0, purchase: purchase.IN },
});

test('a number uses 300 credits only after confirming, right beside the number chosen', async ({ page }) => {
  let balance = 1000;
  let buys = 0;
  const purchases: Array<{ id: string; e164: string; status: string; credits: number }> = [];
  const numbers: Array<{ id: string; e164: string; provider: string }> = [];
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/v1/me')
      return route.fulfill({
        json: { organisation: { name: 'Number test' }, email: 'owner@example.test', role: 'OWNER' },
      });
    if (url.pathname === '/api/v1/plan')
      return route.fulfill({
        json: {
          balance,
          numberCredits: 300,
          callCreditsPerMinute: 5,
          callUsage: [{ callId: 'test-call', durationSeconds: 30, credits: 2.5, status: 'settled' }],
          lanes: lanes({ US_CA: true, IN: false }),
          purchases,
          numbers,
          requests: [],
        },
      });
    if (url.pathname.endsWith('/available'))
      return route.fulfill({
        json: {
          numbers: Array.from({ length: 20 }, (_, i) => ({
            e164: `+1415555${String(1000 + i)}`,
            city: 'San Francisco, CA',
          })),
          credits: 300,
        },
      });
    if (url.pathname.endsWith('/purchases')) {
      expect(route.request().postDataJSON()).toMatchObject({ e164: '+14155551019', confirmCredits: 300 });
      buys++;
      balance -= 300;
      numbers.push({ id: 'num', e164: '+14155551019', provider: 'telnyx' });
      return route.fulfill({
        json: { purchase: { id: 'purchase', e164: '+14155551019', status: 'succeeded', credits: 300 } },
      });
    }
    return route.fulfill({ status: 404, json: { error: 'unexpected request' } });
  });
  await page.goto('/app/plan');
  await expect(page.getByRole('heading', { name: 'Numbers & credits' })).toBeVisible();
  // The list loads with the country; the last of 20 rows is the hardest to see a reaction from.
  const row = page.locator('.number-option', { hasText: '+14155551019' });
  await row.getByRole('button', { name: 'Get this number' }).click();
  expect(buys).toBe(0);
  const confirm = row.getByRole('button', { name: 'Use 300 credits' });
  await expect(confirm).toBeInViewport();
  await confirm.click();
  // The outcome shows in the Numbers card right under the new number, not in a banner at the top.
  const outcome = page.locator('.numbers-card .inline-message-success');
  await expect(outcome).toContainText('+14155551019 is yours');
  await expect(outcome).toBeInViewport();
  await expect(page.locator('.number-row', { hasText: '+14155551019' }).first()).toContainText('Ready for campaigns');
  expect(buys).toBe(1);
  expect(balance).toBe(700);
  await expect(page.locator('body')).not.toContainText('monthly_rental_rate');
});

test('a refused purchase explains itself inside the number that was chosen', async ({ page }) => {
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/purchases'))
      return route.fulfill({
        status: 409,
        json: { error: 'The service declined this purchase. Your 300 credits were returned.' },
      });
    if (path.endsWith('/available'))
      return route.fulfill({
        json: {
          numbers: Array.from({ length: 12 }, (_, i) => ({ e164: `+1415555${1000 + i}`, city: 'San Francisco, CA' })),
          credits: 300,
        },
      });
    return route.fulfill({
      json: path.endsWith('/plan')
        ? { balance: 1000, numberCredits: 300, callCreditsPerMinute: 5, lanes: lanes({ US_CA: true, IN: false }), purchases: [] }
        : { role: 'OWNER' },
    });
  });
  await page.goto('/app/plan');
  const row = page.locator('.number-option', { hasText: '+14155551011' });
  await row.getByRole('button', { name: 'Get this number' }).click();
  await row.getByRole('button', { name: 'Use 300 credits' }).click();
  const error = row.getByRole('alert');
  await expect(error).toContainText('declined this purchase');
  await expect(error).toBeInViewport();
  await expect(row.getByRole('button', { name: 'Use 300 credits' })).toBeEnabled();
  await page.screenshot({ path: '/tmp/voicedial-number-refused.png' });
});

test('too few credits explains why a number cannot be taken', async ({ page }) => {
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({
      json: path.endsWith('/plan')
        ? {
            balance: 100,
            numberCredits: 300,
            callCreditsPerMinute: 5,
            lanes: lanes({ US_CA: true, IN: false }),
            purchases: [],
          }
        : path.endsWith('/available')
          ? { numbers: [{ e164: '+14155551000', city: 'San Francisco, CA' }], credits: 300 }
          : { role: 'OWNER' },
    });
  });
  await page.goto('/app/plan');
  // Short on credits: the number can still be picked, and topping up happens in the same step.
  await expect(page.getByText('A number uses 300 credits and you have 100.')).toBeVisible();
  await page.getByRole('button', { name: 'Get this number' }).click();
  await expect(page.locator('.number-confirm')).toContainText('This number uses 300 credits and you have 100');
  await expect(page.getByRole('button', { name: 'Use 300 credits' })).toHaveCount(0);
});

test('India without its own KYC offers a request that charges and promises 24 hours', async ({ page }) => {
  const requests: unknown[] = [];
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/requests')) {
      expect(route.request().postDataJSON()).toMatchObject({ country: 'IN', preference: 'Bengaluru', confirmCredits: 300 });
      requests.push({
        id: 'nrq',
        country: 'IN',
        preference: 'Bengaluru',
        status: 'pending',
        credits: 300,
        createdAt: new Date().toISOString(),
      });
      return route.fulfill({ json: { request: requests[0] } });
    }
    return route.fulfill({
      json: path.endsWith('/plan')
        ? {
            balance: requests.length ? 700 : 1000,
            numberCredits: 300,
            callCreditsPerMinute: 5,
            lanes: lanes({ US_CA: true, IN: false }),
            purchases: [],
            numbers: [],
            requests,
          }
        : path.endsWith('/available')
          ? { numbers: [{ e164: '+14155551000', city: 'San Francisco, CA' }], credits: 300 }
          : { role: 'OWNER' },
    });
  });
  await page.goto('/app/plan');
  await page.getByRole('radio', { name: 'India' }).click();
  await expect(page.getByRole('heading', { name: 'Request an India number' })).toBeVisible();
  await expect(page.locator('.number-request')).toContainText('within 24 hours');
  await page.getByLabel('City or area you would like').fill('Bengaluru');
  await page.getByRole('button', { name: 'Request a number' }).click();
  expect(requests).toHaveLength(0);
  await page.getByRole('button', { name: 'Use 300 credits' }).click();
  await expect(page.getByRole('status')).toContainText('within 24 hours');
  await expect(page.locator('.number-row')).toContainText('India number requested');
});

function planJson(billing: typeof INR_BILLING, extra: Record<string, unknown> = {}) {
  return {
    balance: 0,
    numberCredits: 300,
    callCreditsPerMinute: 5,
    lanes: lanes({ US_CA: true, IN: false }),
    purchases: [],
    numbers: [],
    requests: [],
    creditOrders: [],
    billing,
    ...extra,
  };
}
const paidOrder = {
  id: 'co_1',
  credits: 1000,
  credited: 1000,
  currency: 'INR',
  amountMinor: 100000,
  status: 'paid',
  createdAt: '2026-10-31T07:00:00.000Z',
};

test('an India workspace buys credits in rupees through Dodo checkout', async ({ page }) => {
  let checkoutBody: unknown = null;
  let reconcileBody: unknown = null;
  let balance = 0;
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/v1/plan')
      return route.fulfill({
        json: planJson(INR_BILLING, { balance, creditOrders: balance ? [paidOrder] : [] }),
      });
    if (url.pathname === '/api/v1/billing/checkout') {
      checkoutBody = route.request().postDataJSON();
      // Stand-in for the hosted checkout: come straight back the way Dodo redirects.
      return route.fulfill({
        json: {
          orderId: 'co_1',
          checkoutUrl: '/app/plan?credit_order=co_1&payment_id=pay_1&status=succeeded',
        },
      });
    }
    if (url.pathname === '/api/v1/billing/orders/co_1/reconcile') {
      reconcileBody = route.request().postDataJSON();
      balance = 1000;
      return route.fulfill({ json: { order: paidOrder } });
    }
    if (url.pathname.endsWith('/available')) return route.fulfill({ json: { numbers: [], credits: 300 } });
    return route.fulfill({ json: { role: 'OWNER' } });
  });
  await page.goto('/app/plan');
  await expect(page.getByText(/You pay in INR on a secure checkout page/)).toBeVisible();
  await expect(page.getByText(/Calls use 5 credits a minute \(₹5\)\. A number uses 300 \(₹300\)/)).toBeVisible();
  // India workspaces start on the +91 lane.
  await expect(page.getByRole('radio', { name: 'India', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('radio', { name: '300 credits · ₹300' })).toBeVisible();
  await page.getByRole('radio', { name: '1,000 credits · ₹1,000' }).click();
  await page.getByRole('button', { name: 'Buy 1,000 credits — ₹1,000' }).click();
  await expect(page.locator('#credits-heading ~ .inline-message')).toContainText('1,000 credits were added');
  expect(checkoutBody).toEqual({ credits: 1000 });
  expect(reconcileBody).toEqual({ paymentId: 'pay_1' });
  await expect(page.getByText(/Paid, credits added/)).toBeVisible();
  expect(new URL(page.url()).search).toBe('');
  await page.screenshot({ path: '/tmp/voicedial-buy-credits-inr.png', fullPage: true });
});

test('a US workspace sees every price in dollars', async ({ page }) => {
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/available'))
      return route.fulfill({ json: { numbers: [{ e164: '+14155551000', city: 'San Francisco, CA' }], credits: 300 } });
    return route.fulfill({ json: path.endsWith('/plan') ? planJson(USD_BILLING) : { role: 'OWNER' } });
  });
  await page.goto('/app/plan');
  await expect(page.getByText(/You pay in USD on a secure checkout page/)).toBeVisible();
  await expect(page.getByText(/Calls use 5 credits a minute \(\$0\.05\)\. A number uses 300 \(\$3\)/)).toBeVisible();
  await expect(page.getByRole('radio', { name: 'US / Canada' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('A number uses 300 credits and you have 0.')).toBeVisible();
  await expect(page.getByRole('radio', { name: '1,000 credits · $10' })).toBeVisible();
  await page.getByLabel('Or enter credits (steps of 100)').fill('2500');
  await expect(page.getByRole('button', { name: 'Buy 2,500 credits — $25' })).toBeEnabled();
  await page.getByLabel('Or enter credits (steps of 100)').fill('250');
  await expect(page.getByRole('button', { name: 'Buy credits', exact: true })).toBeDisabled();
  await expect(page.locator('body')).not.toContainText('₹');
  await page.screenshot({ path: '/tmp/voicedial-buy-credits-usd.png', fullPage: true });
});

test('workspace location in settings switches the billing currency', async ({ page }) => {
  let patched: unknown = null;
  let country = 'IN';
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/v1/me')
      return route.fulfill({ json: { role: 'OWNER', organisation: { id: 'org_1', name: 'Acme', country } } });
    if (path === '/api/v1/organisations/org_1') {
      patched = route.request().postDataJSON();
      country = (patched as { country: string }).country;
      return route.fulfill({ json: { id: 'org_1', name: 'Acme', country } });
    }
    if (path === '/api/v1/service-status') return route.fulfill({ json: { services: [] } });
    if (path === '/api/v1/caller-ids') return route.fulfill({ json: { numbers: [] } });
    if (path === '/api/v1/speech-options')
      return route.fulfill({ json: { freeSpeech: { ready: false, reason: '' } } });
    return route.fulfill({ status: 404, json: { error: 'unexpected request' } });
  });
  await page.goto('/app/settings');
  const location = page.getByLabel('Location');
  await expect(location).toHaveValue('IN');
  await expect(page.getByText('Currency: INR')).toBeVisible();
  await location.selectOption('CA');
  await expect(page.getByText('Currency: USD')).toBeVisible();
  await page.getByRole('button', { name: 'Save location' }).click();
  await expect(page.getByText('Workspace location saved. Prices are now shown in USD.')).toBeVisible();
  expect(patched).toEqual({ country: 'CA' });
  await expect(page.getByRole('button', { name: 'Save location' })).toBeDisabled();
});
