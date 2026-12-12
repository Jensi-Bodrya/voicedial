import { expect, test, type Page } from './test';

const LIST = {
  id: 'list',
  name: 'November customers',
  validCount: 12,
  issueCount: 0,
  countriesJson: { IN: 12 },
};
const usage = (lists: number, charged = false) => ({
  month: '2026-11',
  lists,
  // The page's own list is among those counted; the rest belong to other campaigns.
  listIds: ['list', ...Array.from({ length: Math.max(0, lists - 1) }, (_, i) => `other_${i}`)],
  freeLists: 10,
  feeCredits: 600,
  charged,
  chargedAt: charged ? '2026-11-20T10:00:00.000Z' : null,
});

async function workspace(page: Page, crmUsage: ReturnType<typeof usage>) {
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/v1/me')
      return route.fulfill({
        json: { organisation: { name: 'CRM test' }, email: 'owner@example.test', role: 'OWNER' },
      });
    if (path === '/api/v1/contact-lists')
      return route.fulfill({ json: { lists: [LIST], crmUsage } });
    if (path === '/api/v1/crm-usage') return route.fulfill({ json: crmUsage });
    return route.fulfill({ status: 404, json: { error: 'unexpected request' } });
  });
}

test('the contact list page counts this month’s lists used by campaigns as plain information', async ({
  page,
}) => {
  await workspace(page, usage(3));
  await page.goto('/app/contacts');
  const line = page.locator('.crm-usage');
  await expect(line).toContainText('3 of 10 contact lists used by campaigns this month.');
  await expect(line).toContainText('600-credit CRM management fee');
  await expect(line).toHaveClass(/crm-usage-info/);
  await expect(
    page.getByRole('meter', { name: 'Contact lists used by campaigns this month' }),
  ).toHaveAttribute('aria-valuenow', '3');
  await expect(page.getByRole('row', { name: /November customers/ })).toContainText(
    'In use this month',
  );
  // Nothing is charged yet, so the console shows no fee notice.
  await expect(page.getByText('credits were deducted for CRM management')).toHaveCount(0);
});

test('the note turns into a heads-up when the next launch would add the fee', async ({ page }) => {
  await workspace(page, usage(10));
  await page.goto('/app/contacts');
  const line = page.locator('.crm-usage');
  await expect(line).toHaveClass(/crm-usage-near/);
  await expect(line).toContainText(
    'A campaign on any other list adds the 600-credit CRM management fee, once for November.',
  );
});

test('once the fee is deducted, the console says so until dismissed', async ({ page }) => {
  await workspace(page, usage(11, true));
  await page.goto('/app/contacts');
  await expect(page.locator('.crm-usage')).toContainText(
    'Campaigns have used 11 contact lists in November',
  );
  const notice = page
    .getByRole('status')
    .filter({ hasText: '600 credits were deducted for CRM management in November' });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole('link', { name: 'See credits' })).toHaveAttribute(
    'href',
    '/app/plan',
  );
  await notice.getByRole('button', { name: 'Dismiss' }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.crm-usage')).toBeVisible();
  await expect(page.getByText('600 credits were deducted for CRM management')).toHaveCount(0);
});
