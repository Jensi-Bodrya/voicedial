import { test, expect } from './test';

test('login form renders without prefilled credentials', async ({ page }) => {
  await page.goto('/login');
  await expect(page.getByRole('link', { name: /VoiceDial home/i }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: /console login/i })).toBeVisible();
  await expect(page.getByLabel('Email')).toHaveValue('');
  await expect(page.getByRole('button', { name: /sign in/i })).toBeVisible();
});
