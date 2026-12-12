import { expect, test, type Page } from './test';
import type { PlatformExpenseEntry, PlatformFinanceReport } from '@voice/contracts';

async function workspace(page: Page, platformAdmin: boolean) {
  await page.route('**/api/v1/me', (route) =>
    route.fulfill({
      json: {
        role: 'OWNER',
        platformAdmin,
        organisation: { name: 'Test workspace' },
      },
    }),
  );
}

test('customer overview shows credit usage and hides platform finances', async ({ page }) => {
  await workspace(page, false);
  await page.route('**/api/v1/analytics/overview', (route) =>
    route.fulfill({
      json: {
        attempts: 5,
        answerRate: 0.4,
        usableCompletionRate: 0.5,
        costPerTrustworthy: 9,
        creditUsage: { total: 305.25, calls: 5.25, numbers: 300 },
      },
    }),
  );
  await page.route(/\/api\/v1\/calls(\?|$)/, (route) => route.fulfill({ json: { calls: [] } }));
  await page.route('**/api/v1/analytics/languages', (route) =>
    route.fulfill({ json: { counts: {} } }),
  );
  await page.route('**/api/v1/analytics/conversation-quality', (route) =>
    route.fulfill({ json: { samples: 0 } }),
  );
  await page.route('**/api/v1/admin/finance?*', (route) =>
    route.fulfill({ status: 403, json: { error: 'Forbidden' } }),
  );
  await page.goto('/app');
  await expect(page.locator('.kpi-card').filter({ hasText: 'Credits used' })).toContainText(
    '305.25',
  );
  await expect(page.getByText('₹9.00')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Admin dashboard' })).toHaveCount(0);
  await page.goto('/app/analytics');
  await expect(page.getByRole('heading', { name: 'Credit usage' })).toBeVisible();
  await expect(page.getByText('5.25 credits', { exact: true })).toBeVisible();
  await expect(page.getByText('300 credits', { exact: true })).toBeVisible();
  await page.goto('/app/admin');
  await expect(
    page.getByRole('alert').filter({ hasText: 'Platform administrator access is required.' }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Cash summary' })).toHaveCount(0);
});

test('admin can compare payment currencies, inspect usage, and record an expense', async ({
  page,
}) => {
  await workspace(page, true);
  let expense: PlatformExpenseEntry | undefined;
  await page.route('**/api/v1/admin/finance?*', (route) => {
    const period = Number(new URL(route.request().url()).searchParams.get('days'));
    const days: PlatformFinanceReport['days'] = Array.from({ length: period }, (_, index) => ({
      day: new Date(Date.UTC(2026, 10, 21 - period + index + 1)).toISOString().slice(0, 10),
      receipts: {},
      costs: {},
      creditsSold: 0,
      creditsUsed: 0,
    }));
    Object.assign(days.at(-1)!, {
      receipts: { INR: 35400, USD: 300 },
      costs: { INR: 48 + (expense?.amountMinor ?? 0) },
      creditsSold: 600,
      creditsUsed: 305.25,
    });
    const report: PlatformFinanceReport = {
      days,
      estimatedPayments: 0,
      unclassifiedPayments: 0,
      expenses: expense ? [expense] : [],
      costs: [
        {
          source: 'usage',
          provider: 'sarvam',
          category: 'stt_seconds',
          currency: 'INR',
          amountMinor: 48,
        },
      ],
    };
    return route.fulfill({ json: report });
  });
  await page.route('**/api/v1/admin/expenses', (route) => {
    expense = route.request().postDataJSON() as PlatformExpenseEntry;
    return route.fulfill({ json: { id: expense.id } });
  });

  await page.goto('/app/admin');
  await expect(page.getByRole('link', { name: 'Admin dashboard' })).toBeVisible();
  await expect(page.getByRole('row', { name: /Gross checkout receipts/ })).toContainText('₹354.00');
  await expect(page.getByRole('row', { name: /Gross checkout receipts/ })).toContainText('$3.00');
  await page.getByRole('button', { name: '7 days' }).click();
  await expect(page.getByRole('status').filter({ hasText: '15 Nov' })).toBeVisible();
  await page.getByLabel('Reporting currency').selectOption('combined');
  await page.getByLabel('Rupees per US dollar').fill('85');
  await expect(page.getByText('₹608.52', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Credits', exact: true }).click();
  await page.getByText('View chart data').click();
  await expect(page.getByRole('columnheader', { name: 'Credits used' })).toBeVisible();
  await expect(page.getByRole('row', { name: /21 Nov 600 305.25/ })).toBeVisible();
  await page.getByText('Add expense', { exact: true }).click();
  await page.getByLabel('Category').selectOption('hosting');
  await page.getByLabel('Amount').fill('120');
  await page.getByLabel('Description').fill('Compute invoice');
  await page.getByRole('button', { name: 'Record expense' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Expense recorded.' })).toBeVisible();
  await expect(page.getByRole('row', { name: /Compute invoice/ })).toContainText('₹120.00');
  await expect(page.getByRole('row', { name: /^Recorded costs/ })).toContainText('₹120.48');
  expect(expense).toMatchObject({ category: 'hosting', currency: 'INR', amountMinor: 12000 });
});
