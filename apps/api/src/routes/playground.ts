import { type FastifyRequest } from 'fastify';
import { eq, and, ne } from 'drizzle-orm';
import { agent, knowledgeEntry, phoneNumber, callAttempt, providerSession } from '@voice/database';
import { type GoalSchema } from '@voice/contracts';
import { allowsFakeProviders, liveProviderGaps } from '../config.js';
import { simulateSandboxConversation } from '../sandbox.js';
import { effectiveSpeech, speechOptions } from '../speech.js';
import { proxyVoicePreview } from '../voice-preview.js';
import { configuredFromNumber, publicApiBase } from '../campaign-dialer.js';
import { customerServiceStatus, customerServiceProbes } from '../customer-services.js';
import { plivoWebhookUrls } from '../providers/plivo.js';
import { probeLiveProviders } from '../provider-probe.js';
import {
  livekitPlaygroundConfigured,
  parsePlaygroundVoicePath,
  playgroundVoicePaths,
} from '../livekit-playground.js';
import {
  PLAYGROUND_AGENT_ID,
  PLAYGROUND_ORG_ID,
  ensurePlaygroundOpenAgent,
  isPlaygroundLanguage,
  mergePlaygroundAgents,
  parsePlaygroundVoice,
  playgroundVoiceCatalog,
  toPlaygroundAgent,
} from '../playground.js';
import type { RouteContext } from '../create-app.js';
import { ARCHIVED, type Auth, mustAuth } from './shared.js';

export function registerPlaygroundRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { audit, config, db, guard, recordTrace, reqAuth, startBrowserVoiceSession } = ctx;
  app.get('/api/v1/service-status', async (req) => {
    mustAuth(req);
    guard(req, 'manageOrg');
    return customerServiceStatus(config);
  });
  app.post('/api/v1/service-status/probe', async (req) => {
    mustAuth(req);
    guard(req, 'manageOrg');
    return customerServiceProbes(await probeLiveProviders(config));
  });
  app.get('/api/v1/caller-ids', async (req) => {
    const auth = mustAuth(req);
    const numbers = await db
      .select()
      .from(phoneNumber)
      .where(eq(phoneNumber.organisationId, auth.organisationId));
    return {
      numbers: numbers.map((number) => ({
        id: number.id,
        e164: number.e164,
        provider: number.provider,
        lane: number.e164.startsWith('+91') ? 'IN' : 'US_CA',
        region: number.e164.startsWith('+91') ? 'india' : 'us_canada',
        complianceStatus: number.complianceStatus,
      })),
    };
  });
  app.get('/api/v1/provider-status', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageOrg');
    return {
      env: config.APP_ENV,
      fake_allowed: allowsFakeProviders(config),
      gaps: liveProviderGaps(config),
      providers: {
        telephony: config.TELEPHONY_PROVIDER,
        llm: config.LLM_PROVIDER,
        llmModel: config.LLM_MODEL,
        speech: config.SPEECH_PROVIDER,
        tts: config.TTS_PROVIDER,
      },
      fromNumberConfigured: Boolean(configuredFromNumber(config)),
      telnyxWebhookUrl: `${publicApiBase(config)}/api/v1/webhooks/telnyx`,
      telnyxMediaConfigured: Boolean(config.TELNYX_MEDIA_WSS_URL),
      plivoUrls: plivoWebhookUrls(publicApiBase(config)),
      plivoMediaConfigured: Boolean(config.PLIVO_MEDIA_WSS_URL || config.REALTIME_PUBLIC_WSS_URL),
      realtimePublicWss: Boolean(config.REALTIME_PUBLIC_WSS_URL),
      livekitPlayground: livekitPlaygroundConfigured(config),
      organisationId: auth.organisationId,
    };
  });

  app.get('/api/v1/playground/voice-paths', async () => playgroundVoicePaths(config));

  app.get('/api/v1/speech-options', async (req) => {
    mustAuth(req);
    return speechOptions(config);
  });
  app.post('/api/v1/voice-preview', async (req, reply) => {
    const auth = mustAuth(req);
    const result = await proxyVoicePreview(config, auth.organisationId, req.body);
    return reply.code(result.status).headers(result.headers).send(result.body);
  });

  app.get('/api/v1/playground/catalog', async (req) => {
    const publicAgent = await ensurePlaygroundOpenAgent(db);
    const auth = reqAuth(req);
    const organisationAgents = auth
      ? (
          await db
            .select()
            .from(agent)
            .where(and(eq(agent.organisationId, auth.organisationId), ne(agent.status, ARCHIVED)))
        ).map(toPlaygroundAgent)
      : [];
    const agents = (
      auth ? mergePlaygroundAgents(publicAgent, organisationAgents) : [publicAgent]
    ).map((row) => ({ ...row, speech: effectiveSpeech(config, row.speech) }));
    return {
      ...playgroundVoiceCatalog(config),
      agents,
    };
  });

  async function resolvePlaygroundAgent(req: FastifyRequest, agentId: string) {
    await ensurePlaygroundOpenAgent(db);
    if (agentId === PLAYGROUND_AGENT_ID) {
      const [row] = await db.select().from(agent).where(eq(agent.id, PLAYGROUND_AGENT_ID));
      return row ?? null;
    }
    const auth = reqAuth(req);
    if (!auth) return null;
    const [row] = await db
      .select()
      .from(agent)
      .where(and(eq(agent.id, agentId), eq(agent.organisationId, auth.organisationId)));
    return row ?? null;
  }

  app.post('/api/v1/playground/sessions', async (req, reply) => {
    const body = req.body as {
      agentId?: string;
      languageProfile?: string;
      voicePath?: string;
      voice?: string;
    };
    const row = await resolvePlaygroundAgent(req, body.agentId ?? PLAYGROUND_AGENT_ID);
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const language = body.languageProfile ?? 'en-IN';
    if (!isPlaygroundLanguage(language)) {
      return reply.code(400).send({ error: 'unsupported_language_profile' });
    }
    const auth = reqAuth(req);
    return startBrowserVoiceSession(req, reply, {
      agentRow: row,
      language,
      voicePath: parsePlaygroundVoicePath(body.voicePath),
      voice: parsePlaygroundVoice(body.voice),
      identity: auth ? `browser-${auth.userId}` : 'browser-playground',
      actorUserId: auth?.userId ?? null,
    });
  });

  app.delete('/api/v1/playground/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const [call] = await db.select().from(callAttempt).where(eq(callAttempt.id, id));
    if (!call || call.direction !== 'BROWSER_TEST')
      return reply.code(404).send({ error: 'not_found' });
    const auth = reqAuth(req);
    const allowed =
      call.organisationId === PLAYGROUND_ORG_ID ||
      (auth != null && call.organisationId === auth.organisationId);
    if (!allowed) return reply.code(404).send({ error: 'not_found' });
    await db
      .update(callAttempt)
      .set({ state: 'COMPLETED', endedAt: call.endedAt ?? new Date(), outcome: 'COMPLETED' })
      .where(eq(callAttempt.id, id));
    await db
      .update(providerSession)
      .set({ reconciliationState: 'closed' })
      .where(eq(providerSession.callId, id));
    return { ok: true };
  });

  app.post('/api/v1/playground/rehearsals', async (req, reply) => {
    const body = req.body as { agentId?: string; turns?: string[]; languageProfile?: string };
    const row = await resolvePlaygroundAgent(req, body.agentId ?? PLAYGROUND_AGENT_ID);
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const language = body.languageProfile ?? 'en-IN';
    if (!isPlaygroundLanguage(language)) {
      return reply.code(400).send({ error: 'unsupported_language_profile' });
    }
    const knowledge = await db
      .select()
      .from(knowledgeEntry)
      .where(eq(knowledgeEntry.agentId, row.id));
    return simulateSandboxConversation({
      schema: (row.currentDraftJson as { goal: GoalSchema }).goal,
      callerTurns: body.turns ?? [
        'Yes I have a minute',
        'Four',
        'Yes',
        'No it was not resolved',
        'Packaging was damaged',
      ],
      languageProfileId: language,
      knowledge: knowledge
        .filter((k) => k.status === 'approved' && k.organisationId === row.organisationId)
        .map((k) => ({
          title: k.title,
          questionPatterns: k.questionPatternsJson ?? [],
          approvedAnswer: k.approvedAnswer,
          status: 'approved' as const,
        })),
      config,
    });
  });
}
