import './providers/http.js';
import FastifyCtor, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import { eq, and, sql } from 'drizzle-orm';
import { createId, hasPermission, type Role } from '@voice/contracts';
import {
  user,
  session,
  membership,
  auditLog,
  agent,
  knowledgeEntry,
  contact,
  suppressionEntry,
  callAttempt,
  eventOutbox,
  providerSession,
  callTraceEvent,
  callDialogueState,
  loadCallGoal,
} from '@voice/database';
import { type GoalSchema } from '@voice/contracts';
import type { Config } from './config.js';
import { createClerkAuth } from './clerk-auth.js';
import { registerPlatformFinanceRoutes } from './platform-finance.js';
import { registerWorkspaceGuideRoutes } from './workspace-guide.js';
import { OrderedWriter, TtlCache, cachedLoader } from './call-context.js';
import { effectiveSpeech, speechSetupError } from './speech.js';
import { createTelephony } from './providers/factory.js';
import { registerTelnyxWebhook } from './telnyx-webhook.js';
import { background } from './background.js';
import { campaignStartBlockers, publicApiBase, tickCampaign } from './campaign-dialer.js';
import { apiLoggerOptions } from './logger.js';
import { registerPlivoWebhooks } from './plivo-webhook.js';
import { registerNumberRoutes } from './number-routes.js';
import { registerBillingRoutes } from './billing.js';
import { emitOpikTrace } from './opik.js';
import {
  createLiveKitPlaygroundOffer,
  dispatchLiveKitPlaygroundAgent,
  parsePlaygroundVoicePath,
} from './livekit-playground.js';
import { PLAYGROUND_TTS_PACE, type PlaygroundVoice } from './playground.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerPlaygroundRoutes } from './routes/playground.js';
import { registerWorkspaceRoutes } from './routes/workspace.js';
import { registerOnboardingRoutes } from './routes/onboarding.js';
import { registerAgentsRoutes } from './routes/agents.js';
import { registerContactsRoutes } from './routes/contacts.js';
import { registerCallerIdsRoutes } from './routes/caller-ids.js';
import { registerCampaignsRoutes } from './routes/campaigns.js';
import { registerCallsRoutes } from './routes/calls.js';
import { registerReviewRoutes } from './routes/review.js';
import { registerAnalyticsRoutes } from './routes/analytics.js';
import { registerIntegrationsRoutes } from './routes/integrations.js';
import { registerExotelWebhookRoutes } from './routes/exotel-webhook.js';
import { registerRuntimeInternalRoutes } from './routes/runtime-internal.js';
import { type Auth, type Db, mustAuth, COOKIE, browserRealtimeUrl } from './routes/shared.js';

/** The Fastify app plus every helper the route modules share (auth, audit, traces, runtime context). */
export async function buildContext(config: Config, db: Db) {
  const app = FastifyCtor(apiLoggerOptions(config.APP_ENV !== 'test'));
  const rawBodies = new WeakMap<FastifyRequest, string>();
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const text =
      typeof body === 'string' ? body : Buffer.isBuffer(body) ? body.toString('utf8') : '';
    rawBodies.set(req, text);
    if (!text.trim()) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(text) as unknown);
    } catch (error) {
      done(error as Error, undefined);
    }
  });
  const extraOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  await app.register(cors, {
    origin: [
      config.APP_BASE_URL,
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      ...extraOrigins,
    ],
    credentials: true,
  });
  await app.register(cookie);
  await app.register(formbody);

  for (const provider of config.TELEPHONY_PROVIDER === 'auto'
    ? ['plivo', 'telnyx']
    : [config.TELEPHONY_PROVIDER]) {
    createTelephony(config, provider);
  }
  registerTelnyxWebhook(app, config, db, rawBodies);
  registerPlivoWebhooks(app, config, db, publicApiBase(config));

  async function audit(
    orgId: string,
    actor: string | null,
    action: string,
    targetType: string,
    targetId?: string,
  ) {
    await db.insert(auditLog).values({
      id: createId('aud'),
      organisationId: orgId,
      actorUserId: actor,
      action,
      targetType,
      targetId,
      ip: null,
    });
  }

  async function outbox(
    orgId: string,
    type: string,
    payload: Record<string, unknown>,
    refs: Record<string, string> = {},
  ) {
    await db.insert(eventOutbox).values({
      eventId: createId('evt'),
      organisationId: orgId,
      eventType: type,
      payloadJson: payload,
      aggregateRefsJson: refs,
      sequenceNo: 0,
      traceId: 'untraced',
    });
  }

  /** A trace written after the response, kept alive on Vercel by waitUntil. */
  function traceLater(...args: Parameters<typeof recordTrace>) {
    background(() => recordTrace(...args), 'record_trace');
  }

  async function recordTrace(
    orgId: string,
    callId: string,
    source: string,
    event: string,
    detail: Record<string, unknown> = {},
  ) {
    try {
      await db.insert(callTraceEvent).values({
        id: createId('trc'),
        organisationId: orgId,
        callId,
        source,
        event,
        detailJson: detail,
      });
      console.log(JSON.stringify({ msg: 'call_trace', callId, source, event, detail }));
      // Opik can take seconds; keep it off the response path but alive after Vercel responds.
      background(() => emitOpikTrace({ source, event, callId, detail }), 'opik_trace');
    } catch (err) {
      console.error('call_trace_failed', (err as Error).message);
    }
  }

  async function loadRuntimeGoal(call: {
    id: string;
    agentVersionId: string | null;
    organisationId: string;
  }) {
    const { goal, agentId, variables, version } = await loadCallGoal(db, call);
    const schema = (goal as GoalSchema | undefined) ?? {
      schema_version: 1 as const,
      goal_type: 'customer_feedback',
      completion_rule: 'all_required_or_explicitly_skipped' as const,
      max_turns: 18,
      max_duration_seconds: 300,
      fields: [],
    };
    const snapshot = version?.policyJson?.approvedKnowledge as
      import('@voice/domain').KnowledgeEntry[] | undefined;
    if (Array.isArray(snapshot)) return { schema, knowledge: snapshot, variables };
    const knowledgeRows = agentId
      ? await db
          .select()
          .from(knowledgeEntry)
          .where(
            and(
              eq(knowledgeEntry.agentId, agentId),
              eq(knowledgeEntry.organisationId, call.organisationId),
            ),
          )
      : [];
    const knowledge = knowledgeRows
      .filter((row) => row.status === 'approved')
      .map((row) => ({
        title: row.title,
        questionPatterns: row.questionPatternsJson ?? [],
        approvedAnswer: row.approvedAnswer,
        status: 'approved' as const,
      }));
    return { schema, knowledge, variables };
  }

  // Everything a live turn needs, loaded once per call (see call-context.ts).
  const runtimeContexts = new TtlCache<Promise<RuntimeContext>>(15 * 60_000);
  const runtimeContext = cachedLoader(runtimeContexts, async (callId: string) => {
    const [call] = await db.select().from(callAttempt).where(eq(callAttempt.id, callId));
    if (!call) throw new Error('not_found');
    return { call, ...(await loadRuntimeGoal(call)) };
  });
  /** Warm the cache from a call row already in hand, skipping the call re-read. */
  function primeRuntimeContext(call: typeof callAttempt.$inferSelect) {
    if (runtimeContexts.get(call.id)) return;
    const pending = loadRuntimeGoal(call).then((goal) => ({ call, ...goal }));
    pending.catch(() => runtimeContexts.delete(call.id));
    runtimeContexts.set(call.id, pending);
  }
  type RuntimeContext = { call: typeof callAttempt.$inferSelect } & Awaited<
    ReturnType<typeof loadRuntimeGoal>
  >;
  const stateWriter = new OrderedWriter();

  /**
   * Dialogue state is written off the reply path: the runtime already carries the state between
   * turns. Opt-outs wait for their suppression write, and tests wait so reads are deterministic.
   */
  function persistState(
    call: { id: string; organisationId: string; contactId?: string | null },
    state: unknown,
  ) {
    const write = stateWriter.enqueue(call.id, () => saveDialogueState(call, state));
    const optedOut = (state as { policyState?: string } | null)?.policyState === 'OPTED_OUT';
    if (optedOut || config.APP_ENV === 'test') return write;
    // Vercel freezes a function once it responds; waitUntil lets the state write finish.
    background(() => write, 'persist_state');
    return Promise.resolve();
  }

  // Post-call extraction reads this to honour what the caller confirmed live.
  async function saveDialogueState(
    call: { id: string; organisationId: string; contactId?: string | null },
    state: unknown,
  ) {
    try {
      await db
        .insert(callDialogueState)
        .values({
          callId: call.id,
          organisationId: call.organisationId,
          stateJson: state as Record<string, unknown>,
        })
        .onConflictDoUpdate({
          target: callDialogueState.callId,
          set: { stateJson: state as Record<string, unknown>, updatedAt: new Date() },
        });
      if ((state as { endReason?: string }).endReason === 'voicemail') {
        // An opt-out heard earlier on the call still wins.
        await db
          .update(callAttempt)
          .set({ outcome: 'VOICEMAIL' })
          .where(
            and(
              eq(callAttempt.id, call.id),
              sql`${callAttempt.outcome} is distinct from 'OPT_OUT'`,
            ),
          );
      }
      if ((state as { policyState?: string }).policyState === 'OPTED_OUT') {
        await db.update(callAttempt).set({ outcome: 'OPT_OUT' }).where(eq(callAttempt.id, call.id));
        const [person] = call.contactId
          ? await db
              .select()
              .from(contact)
              .where(
                and(
                  eq(contact.id, call.contactId),
                  eq(contact.organisationId, call.organisationId),
                ),
              )
          : [];
        if (person) {
          const inserted = await db
            .insert(suppressionEntry)
            .values({
              id: createId('sup'),
              organisationId: call.organisationId,
              phoneHash: person.phoneHash,
              scope: 'global',
              reason: 'caller_opt_out',
              sourceCallId: call.id,
            })
            .onConflictDoNothing()
            .returning({ id: suppressionEntry.id });
          if (inserted.length)
            await outbox(call.organisationId, 'contact.opted_out', {
              callId: call.id,
              contactId: person.id,
            });
        }
      }
    } catch (err) {
      console.error('dialogue_state_save_failed', (err as Error).message);
      throw err;
    }
  }

  app.decorateRequest('auth', null);
  const clerkAuth = createClerkAuth(config, db);

  function reqAuth(req: FastifyRequest): Auth | undefined {
    return (req as FastifyRequest & { auth?: Auth }).auth;
  }

  async function attachSessionAuth(
    req: FastifyRequest,
  ): Promise<'ok' | 'unauthenticated' | 'no_organisation'> {
    if (clerkAuth) {
      const identity = await clerkAuth.authenticate(req);
      if (!identity) return 'unauthenticated';
      (req as FastifyRequest & { auth?: Auth }).auth = identity;
      return 'ok';
    }
    const sid = req.cookies[COOKIE];
    if (!sid) return 'unauthenticated';
    const rows = await db
      .select()
      .from(session)
      .innerJoin(user, eq(session.userId, user.id))
      .where(eq(session.id, sid));
    const row = rows[0];
    if (!row || row.session.expiresAt < new Date()) return 'unauthenticated';
    const memberships = await db
      .select()
      .from(membership)
      .where(eq(membership.userId, row.user.id));
    const orgHeader =
      (req.headers['x-organisation-id'] as string | undefined) ?? memberships[0]?.organisationId;
    const mem = memberships.find((m) => m.organisationId === orgHeader) ?? memberships[0];
    if (!mem) return 'no_organisation';
    (req as FastifyRequest & { auth?: Auth }).auth = {
      userId: row.user.id,
      email: row.user.email,
      name: row.user.name,
      organisationId: mem.organisationId,
      role: mem.role as Role,
    };
    return 'ok';
  }

  // Service-to-service routes all share one token. The cron tick checks CRON_SECRET itself.
  app.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0] ?? req.url;
    if (!url.startsWith('/api/v1/internal/') || url === '/api/v1/internal/campaigns/tick') return;
    if (req.headers['x-internal-token'] !== config.INTERNAL_SERVICE_TOKEN) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });

  app.addHook('preHandler', async (req, reply) => {
    const url = req.url.split('?')[0] ?? req.url;
    if (
      url.startsWith('/api/v1/public') ||
      url.startsWith('/api/v1/auth/login') ||
      url.startsWith('/api/v1/auth/register') ||
      url.startsWith('/health') ||
      url.startsWith('/ready') ||
      url.startsWith('/api/v1/webhooks') ||
      url.startsWith('/api/v1/internal')
    ) {
      return;
    }
    if (url.startsWith('/api/v1/playground')) {
      await attachSessionAuth(req);
      return;
    }
    const result = await attachSessionAuth(req);
    if (result === 'unauthenticated') return reply.code(401).send({ error: 'unauthenticated' });
    if (result === 'no_organisation') return reply.code(403).send({ error: 'no_organisation' });
  });

  function guard(req: FastifyRequest, permission: Parameters<typeof hasPermission>[1]) {
    const auth = reqAuth(req);
    if (!auth || !hasPermission(auth.role, permission)) {
      const err = new Error('forbidden');
      (err as Error & { statusCode?: number }).statusCode = 403;
      throw err;
    }
  }

  async function isPlatformAdmin(auth: Auth) {
    if (
      !clerkAuth ||
      !auth.clerkUserId ||
      !config.PLATFORM_ADMIN_EMAIL ||
      auth.email !== config.PLATFORM_ADMIN_EMAIL
    )
      return false;
    return (await clerkAuth.verifiedEmail(auth.clerkUserId)).email === config.PLATFORM_ADMIN_EMAIL;
  }

  registerPlatformFinanceRoutes(app, db, async (req) => {
    const auth = mustAuth(req);
    if (!(await isPlatformAdmin(auth))) {
      throw Object.assign(new Error('Platform administrator access is required.'), {
        statusCode: 403,
      });
    }
    return auth.userId;
  });

  registerWorkspaceGuideRoutes(app, config, db, (req) => mustAuth(req));

  registerNumberRoutes(app, config, db, (req) => {
    guard(req, 'manageOrg');
    return mustAuth(req);
  });
  registerBillingRoutes(app, config, db, rawBodies, (req) => {
    guard(req, 'manageOrg');
    return mustAuth(req);
  });

  async function startBrowserVoiceSession(
    req: FastifyRequest,
    reply: FastifyReply,
    input: {
      agentRow: typeof agent.$inferSelect;
      language: string;
      voicePath: ReturnType<typeof parsePlaygroundVoicePath>;
      voice: PlaygroundVoice;
      identity: string;
      actorUserId: string | null;
      variables?: Record<string, string>;
    },
  ) {
    const {
      agentRow,
      language: requestedLanguage,
      voicePath,
      voice,
      identity,
      actorUserId,
    } = input;
    const savedDraft = agentRow.currentDraftJson as { goal?: GoalSchema; speech?: unknown };
    const speech = effectiveSpeech(config, savedDraft.speech);
    const speechError = await speechSetupError(config, speech);
    if (speechError) return reply.code(503).send({ error: speechError });
    if (speech.stack !== 'workspace' && voicePath === 'livekit')
      return reply
        .code(400)
        .send({
          error:
            'This voice uses the Standard voice connection. Choose Standard voice to test this agent.',
        });
    if (speech.stack === 'workspace' && ['en-US', 'en-CA'].includes(requestedLanguage))
      return reply
        .code(400)
        .send({ error: 'Select a US or Canadian voice in the agent speech configuration first.' });
    const language = speech.stack !== 'workspace' ? speech.language : requestedLanguage;
    const orgId = agentRow.organisationId;
    const callId = createId('call');
    const token = createId('tok');
    const goal = savedDraft.goal ? { ...savedDraft.goal, speech } : undefined;
    const sessionConfig = {
      languageProfile: language,
      agentId: agentRow.id,
      goal,
      voicePath,
      speech,
      ttsProvider:
        speech.stack === 'azure' ? 'azure' : speech.stack === 'whisper_edge' ? 'edge' : 'sarvam',
      ttsSpeaker: speech.stack !== 'workspace' ? speech.voice : voice,
      ttsPace: speech.stack !== 'workspace' ? speech.pace : PLAYGROUND_TTS_PACE,
      variables: input.variables ?? {},
    };

    if (voicePath === 'livekit') {
      const metadata = { ...sessionConfig, mode: 'playground', callId, connectionToken: token };
      const offer = createLiveKitPlaygroundOffer(config, {
        callId,
        identity,
        metadata,
      });
      if (!offer) return reply.code(503).send({ error: 'livekit_unavailable' });
      await db.insert(callAttempt).values({
        id: callId,
        organisationId: orgId,
        attemptNo: 1,
        idempotencyKey: `browser:${orgId}:${callId}`,
        direction: 'BROWSER_TEST',
        state: 'IN_PROGRESS',
        provider: 'livekit',
        agentVersionId: null,
        startedAt: new Date(),
      });
      await db.insert(providerSession).values({
        id: createId('pss'),
        callId,
        organisationId: orgId,
        provider: 'livekit',
        providerCallId: offer.roomName,
        connectionToken: token,
        runtimeVersion: 'browser-livekit-sarvam-v1',
        rawConfigJson: { ...sessionConfig, roomName: offer.roomName },
      });
      try {
        await dispatchLiveKitPlaygroundAgent(config, offer, metadata);
      } catch (error) {
        req.log.warn({ err: error, callId }, 'livekit playground dispatch failed');
        await db
          .update(callAttempt)
          .set({
            state: 'FAILED',
            failureReason: (error as Error).message.slice(0, 300),
            endedAt: new Date(),
          })
          .where(eq(callAttempt.id, callId));
        await recordTrace(orgId, callId, 'livekit', 'dispatch_failed', {
          error: (error as Error).message.slice(0, 180),
          roomName: offer.roomName,
          agentName: offer.agentName,
        });
        return reply.code(503).send({ error: 'livekit_dispatch_failed' });
      }
      await recordTrace(orgId, callId, 'livekit', 'agent_dispatched', {
        roomName: offer.roomName,
        agentName: offer.agentName,
      });
      await audit(orgId, actorUserId, 'agent.browser_test', 'call_attempt', callId);
      return {
        sessionId: callId,
        voicePath,
        ttsProvider: 'sarvam',
        ttsSpeaker: voice,
        ttsPace: PLAYGROUND_TTS_PACE,
        livekitUrl: offer.url,
        livekitToken: offer.token,
        roomName: offer.roomName,
        expiresInSeconds: 300,
      };
    }

    const websocketUrl = browserRealtimeUrl(config, token);
    if (!websocketUrl) {
      return reply.code(503).send({ error: 'browser_voice_unavailable' });
    }

    await db.insert(callAttempt).values({
      id: callId,
      organisationId: orgId,
      attemptNo: 1,
      idempotencyKey: `browser:${orgId}:${callId}`,
      direction: 'BROWSER_TEST',
      state: 'IN_PROGRESS',
      provider: 'browser',
      agentVersionId: null,
      startedAt: new Date(),
    });
    await db.insert(providerSession).values({
      id: createId('pss'),
      callId,
      organisationId: orgId,
      provider: 'browser',
      providerCallId: `browser:${callId}`,
      connectionToken: token,
      runtimeVersion: 'browser-cascaded-v1',
      rawConfigJson: sessionConfig,
    });
    await audit(orgId, actorUserId, 'agent.browser_test', 'call_attempt', callId);
    return {
      sessionId: callId,
      voicePath,
      ttsProvider: sessionConfig.ttsProvider,
      ttsSpeaker: sessionConfig.ttsSpeaker,
      ttsPace: sessionConfig.ttsPace,
      languageProfile: language,
      speech,
      websocketUrl,
      expiresInSeconds: 300,
    };
  }
  return {
    app,
    config,
    db,
    startBrowserVoiceSession,
    attachSessionAuth,
    audit,
    clerkAuth,
    extraOrigins,
    guard,
    isPlatformAdmin,
    loadRuntimeGoal,
    outbox,
    persistState,
    rawBodies,
    recordTrace,
    reqAuth,
    runtimeContext,
    runtimeContexts,
    primeRuntimeContext,
    saveDialogueState,
    stateWriter,
    traceLater,
  };
}

export type RouteContext = Awaited<ReturnType<typeof buildContext>>;

export async function buildApp(config: Config, db: Db) {
  const ctx = await buildContext(config, db);
  registerSystemRoutes(ctx.app, ctx);
  registerAuthRoutes(ctx.app, ctx);
  registerPlaygroundRoutes(ctx.app, ctx);
  registerWorkspaceRoutes(ctx.app, ctx);
  registerOnboardingRoutes(ctx.app, ctx);
  registerAgentsRoutes(ctx.app, ctx);
  registerContactsRoutes(ctx.app, ctx);
  registerCallerIdsRoutes(ctx.app, ctx);
  registerCampaignsRoutes(ctx.app, ctx);
  registerCallsRoutes(ctx.app, ctx);
  registerReviewRoutes(ctx.app, ctx);
  registerAnalyticsRoutes(ctx.app, ctx);
  registerIntegrationsRoutes(ctx.app, ctx);
  registerExotelWebhookRoutes(ctx.app, ctx);
  registerRuntimeInternalRoutes(ctx.app, ctx);
  return ctx.app;
}

export { tickCampaign, campaignStartBlockers };
