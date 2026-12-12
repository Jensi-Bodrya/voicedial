import { sql } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import { pilotLead } from '@voice/database';
import { allowsFakeProviders, liveProviderGaps } from '../config.js';
import type { RouteContext } from '../create-app.js';

export function registerSystemRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { clerkAuth, config, db } = ctx;
  app.get('/health', async () => ({
    ok: true,
    env: config.APP_ENV,
    fake_allowed: allowsFakeProviders(config),
    authentication: clerkAuth ? 'clerk' : 'password',
    providers: {
      telephony: config.TELEPHONY_PROVIDER,
      llm: config.LLM_PROVIDER,
      speech: config.SPEECH_PROVIDER,
      tts: config.TTS_PROVIDER,
    },
  }));

  app.get('/ready', async (_req, reply) => {
    if (allowsFakeProviders(config)) return { ok: true, mode: 'test' };
    const missing = liveProviderGaps(config);
    if (missing.length) return reply.code(503).send({ ok: false, missing });

    const unavailable: string[] = [];
    try {
      await db.execute(sql`select 1`);
    } catch {
      unavailable.push('database');
    }
    try {
      const realtime = await fetch(`${config.REALTIME_BASE_URL.replace(/\/$/, '')}/ready`, {
        signal: AbortSignal.timeout(3_000),
      });
      if (!realtime.ok) unavailable.push('realtime');
    } catch {
      unavailable.push('realtime');
    }
    if (unavailable.length) return reply.code(503).send({ ok: false, unavailable });
    return { ok: true, mode: 'live' };
  });

  app.post('/api/v1/public/pilot-leads', async (req) => {
    const b = req.body as Record<string, string>;
    const id = createId('lead');
    await db.insert(pilotLead).values({
      id,
      company: b.company ?? '',
      workEmail: b.workEmail ?? b.email ?? '',
      role: b.role,
      useCase: b.useCase,
      monthlyVolumeBand: b.monthlyVolumeBand,
      languages: b.languages,
      currentSystems: b.currentSystems,
    });
    return { id };
  });
}
