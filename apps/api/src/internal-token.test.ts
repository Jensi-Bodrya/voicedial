import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tryCreateTestApp, type TestApp } from './test-app.js';

let ctx: TestApp | undefined;
beforeAll(async () => {
  ctx = await tryCreateTestApp();
}, 60_000);
afterAll(async () => {
  await ctx?.close();
});

describe('internal routes', () => {
  const routes: Array<['GET' | 'POST', string]> = [
    ['POST', '/api/v1/internal/runtime/sessions/bind'],
    ['GET', '/api/v1/internal/runtime/sessions/by-token/x'],
    ['POST', '/api/v1/internal/runtime/decide'],
    ['POST', '/api/v1/internal/runtime/decide-stream'],
    ['POST', '/api/v1/internal/runtime/events/batch'],
    ['POST', '/api/v1/internal/usage/batch'],
    ['GET', '/api/v1/internal/simulate-call'],
    ['POST', '/api/v1/internal/caller-ids'],
    ['POST', '/api/v1/internal/plan/calls/x/reconcile'],
    ['GET', '/api/v1/internal/number-requests'],
  ];
  it.each(routes)('%s %s needs the internal token', async (method, url) => {
    if (!ctx) return;
    const none = await ctx.app.inject({ method, url, payload: method === 'POST' ? {} : undefined });
    expect(none.statusCode).toBe(401);
    const wrong = await ctx.app.inject({
      method,
      url,
      headers: { 'x-internal-token': 'nope' },
      payload: method === 'POST' ? {} : undefined,
    });
    expect(wrong.statusCode).toBe(401);
  });

  it('lets the right token through', async ({ skip }) => {
    if (!ctx) skip();
    const res = await ctx!.app.inject({
      method: 'GET',
      url: '/api/v1/internal/simulate-call',
      headers: { 'x-internal-token': ctx!.config.INTERNAL_SERVICE_TOKEN },
    });
    expect(res.statusCode).toBe(200);
  });

  it('leaves the cron tick to its own secret', async ({ skip }) => {
    if (!ctx) skip();
    process.env.CRON_SECRET = 'cron-test-secret';
    try {
      const res = await ctx!.app.inject({
        method: 'GET',
        url: '/api/v1/internal/campaigns/tick',
        headers: { authorization: 'Bearer cron-test-secret' },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      delete process.env.CRON_SECRET;
    }
  });
});
