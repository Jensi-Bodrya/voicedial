import { test, expect } from './test';

test('marketing home presents outbound campaigns and a working pilot entry point', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('banner').getByRole('link', { name: /VoiceDial home/i })).toBeVisible();
  await expect(page.getByRole('heading', { name: /AI voice agents for outbound campaigns/i })).toBeVisible();
  await expect(page.getByText(/Handle cold calling, marketing outreach, and discovery conversations/i)).toBeVisible();
  await expect(page.getByText(/US, Canada, and India/i).first()).toBeVisible();
  await page.getByRole('link', { name: 'Plan your campaign' }).first().click();
  await expect(page.getByRole('heading', { name: 'Plan your next outbound campaign.' })).toBeVisible();
  await expect(page.getByLabel('Use case')).toHaveValue('cold_calling');
  await page.getByLabel('Use case').selectOption('discovery');
  await expect(page.getByLabel('Use case')).toHaveValue('discovery');
});

