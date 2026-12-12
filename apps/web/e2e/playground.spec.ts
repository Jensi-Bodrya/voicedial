import { test, expect } from './test';

test('playground offers a public demo, custom setup, and available connections', async ({
  page,
}) => {
  await page.route('**/api/v1/playground/catalog', (route) =>
    route.fulfill({
      json: {
        agents: [
          {
            id: 'agt_public_demo',
            name: 'Open conversation',
            status: 'TESTED',
            templateKey: 'open_conversation',
          },
        ],
        defaultPath: 'cascaded',
        defaultVoice: 'rehan',
        paths: [{ id: 'livekit', available: false }],
      },
    }),
  );
  await page.goto('/playground');
  await expect(
    page.getByRole('heading', { name: /Speak with your agent in the browser/i }),
  ).toBeVisible();
  await expect(page.getByText(/No phone number is needed/i)).toBeVisible();
  await expect(page.getByLabel('Agent', { exact: true })).toHaveValue('agt_public_demo');
  const voice = page.getByLabel('Voice', { exact: true });
  await expect(voice).toHaveValue('rehan');
  await voice.selectOption('simran');
  await expect(voice).toHaveValue('simran');
  const connection = page.getByLabel('Connection', { exact: true });
  await expect(connection).toHaveValue('cascaded');
  await expect(connection.locator('option[value="livekit"]')).toBeDisabled();
  const agent = page.getByLabel('Agent', { exact: true });
  await expect(agent).toHaveValue('agt_public_demo');
  await expect(agent.locator('option[value="create_custom"]')).toHaveText(
    'Create customised agent',
  );
  await expect(page.getByRole('button', { name: /Start voice session/i })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(/exotel|plivo|telnyx|sarvam|livekit/i);
});
