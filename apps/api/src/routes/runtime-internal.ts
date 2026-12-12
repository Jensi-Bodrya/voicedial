import { eq } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import {
  agentVersion,
  callAttempt,
  callTurn,
  usageLedgerEntry,
  providerSession,
} from '@voice/database';
import {
  DEFAULT_UNIT_PRICES,
  lineCost,
  createInitialDialogueState,
  contactFacts,
  contactOpening,
  decideTurn,
  isOpenConversation,
  pendingDisclosure,
  matchKnowledge,
} from '@voice/domain';
import { type GoalSchema } from '@voice/contracts';
import { decideGuidedTurn, isGuided } from '../guided-turn.js';
import { createTelephony } from '../providers/factory.js';
import { background } from '../background.js';
import { afterCallEnded } from '../campaign-dialer.js';
import { analyzeCall } from '@voice/analysis';
import {
  isLiveLlm,
  proposeConversationTurn,
  proposeConversationTurnStream,
  proposeTurn,
} from '../providers/llm.js';
import type { RouteContext } from '../create-app.js';

// The controller's word is final on these: no model call, and its decision is the reply.
const CONTROLLER_ONLY: readonly string[] = ['OPT_OUT', 'END_CALL', 'WAIT'];

export function registerRuntimeInternalRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const {
    config,
    db,
    persistState,
    recordTrace,
    runtimeContext,
    runtimeContexts,
    stateWriter,
    traceLater,
    primeRuntimeContext,
  } = ctx;
  app.post('/api/v1/internal/runtime/sessions/bind', async (req, reply) => {
    const b = req.body as {
      callId: string;
      providerCallId: string;
      streamId?: string;
      organisationId: string;
      provider?: string;
      runtimeVersion?: string;
    };
    const id = createId('pss');
    await db.insert(providerSession).values({
      id,
      callId: b.callId,
      organisationId: b.organisationId,
      provider: b.provider ?? config.TELEPHONY_PROVIDER,
      providerCallId: b.providerCallId,
      streamId: b.streamId,
      connectionToken: createId('tok'),
      runtimeVersion: b.runtimeVersion ?? 'pipecat-cascaded-v1',
    });
    return { sessionId: id };
  });

  app.get('/api/v1/internal/runtime/sessions/by-token/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    const [sess] = await db
      .select()
      .from(providerSession)
      .where(eq(providerSession.connectionToken, token));
    if (!sess) return reply.code(404).send({ error: 'not_found' });
    if (
      (sess.provider === 'browser' || sess.provider === 'livekit') &&
      (sess.reconciliationState === 'closed' || Date.now() - sess.createdAt.getTime() > 300_000)
    ) {
      return reply.code(410).send({ error: 'session_expired' });
    }
    const [call] = await db.select().from(callAttempt).where(eq(callAttempt.id, sess.callId));
    const [version] = call?.agentVersionId
      ? await db.select().from(agentVersion).where(eq(agentVersion.id, call.agentVersionId))
      : [];
    const draftGoal = (sess.rawConfigJson as { goal?: GoalSchema } | null)?.goal;
    // Warm the per-call context so the greeting turn skips its database round trips.
    if (call) primeRuntimeContext(call);
    return {
      session: sess,
      call,
      goal: version?.goalSchemaJson ?? draftGoal ?? null,
      disclosure: true,
    };
  });

  app.post('/api/v1/internal/runtime/decide', async (req, reply) => {
    const b = req.body as {
      callId: string;
      callerText?: string | null;
      languageProfileId?: string;
      state?: Parameters<typeof decideTurn>[0]['state'];
      systemEvent?: 'silence' | 'unclear' | 'resume';
      detectedLanguage?: string | null;
      detectedConfidence?: number | null;
    };
    const loadStarted = Date.now();
    const runtime = await runtimeContext(b.callId).catch(() => null);
    if (!runtime) return reply.code(404).send({ error: 'not_found' });
    const { call, schema, knowledge, variables } = runtime;
    const dbMs = Date.now() - loadStarted;
    let state =
      b.state ??
      createInitialDialogueState({
        callId: call.id,
        agentVersionId: call.agentVersionId ?? 'draft',
        languageProfileVersionId: b.languageProfileId ?? 'en-IN',
        schema,
      });
    if (isGuided(schema)) {
      const llmStarted = Date.now();
      const guided = await decideGuidedTurn({
        config,
        schema,
        state,
        callerText: b.callerText,
        knowledge,
        variables,
        systemEvent: b.systemEvent,
        detected: { language: b.detectedLanguage, confidence: b.detectedConfidence },
      });
      traceLater(
        call.organisationId,
        call.id,
        'llm',
        guided.proposed ? 'guided_turn' : 'guided_controller',
        {
          provider: config.LLM_PROVIDER,
          model: config.LLM_MODEL,
          dbMs,
          usedLlm: Boolean(guided.proposed),
          latencyMs: Date.now() - llmStarted,
          callerText: b.callerText ?? null,
          systemEvent: b.systemEvent ?? null,
          language: guided.result.state.languageProfileVersionId,
          action: guided.result.decision.action,
          speechText: guided.result.decision.speech_text,
        },
      );
      await persistState(call, guided.result.state);
      return {
        state: guided.result.state,
        decision: guided.result.decision,
        llm: Boolean(guided.proposed),
        ...(guided.languageChanged ? { language: guided.languageChanged } : {}),
      };
    }
    const knowledgeHit = b.callerText ? matchKnowledge(knowledge, b.callerText) : null;
    let proposed: import('../providers/llm.js').LlmProposal | undefined;
    const llmStarted = Date.now();
    // The opening to a known person is fixed, so it needs no model call.
    const opening = contactOpening(schema, state, variables);
    if (!opening && isLiveLlm(config) && (isOpenConversation(schema) || b.callerText)) {
      proposed = isOpenConversation(schema)
        ? ((await proposeConversationTurn({
            config,
            callerText: b.callerText,
            languageProfileId: state.languageProfileVersionId,
            recentTurns: state.recentTurns,
            agentContext: schema.agent_context,
            contact: contactFacts(variables),
            disclosureAhead: Boolean(state.disclosurePending),
            knowledge,
          })) ?? undefined)
        : ((await proposeTurn({
            config,
            schema,
            callerText: b.callerText ?? '',
            languageProfileId: state.languageProfileVersionId,
            fieldSummary: JSON.stringify(state.fieldStates),
            knowledge,
          })) ?? undefined);
    }
    const result = decideTurn({
      schema,
      state,
      callerText: b.callerText ?? undefined,
      proposed: proposed ?? undefined,
      knowledgeHit,
      systemEvent: b.systemEvent,
      greeting: opening,
    });
    traceLater(
      call.organisationId,
      call.id,
      'llm',
      proposed ? 'propose_turn' : b.callerText ? 'controller_only' : 'greeting',
      {
        provider: config.LLM_PROVIDER,
        model: config.LLM_MODEL,
        dbMs,
        usedLlm: Boolean(proposed),
        latencyMs: Date.now() - llmStarted,
        callerText: b.callerText ?? null,
        action: result.decision.action,
        speechText: result.decision.speech_text,
        fieldUpdates: proposed?.proposed_field_updates ?? [],
      },
    );
    await persistState(call, result.state);
    return { state: result.state, decision: result.decision, llm: Boolean(proposed) };
  });

  app.post('/api/v1/internal/runtime/decide-stream', async (req, reply) => {
    const b = req.body as {
      callId: string;
      callerText?: string | null;
      languageProfileId?: string;
      state?: Parameters<typeof decideTurn>[0]['state'];
      detectedLanguage?: string | null;
      detectedConfidence?: number | null;
      // Turns the runtime starts itself (silence nudge, unclear speech, resume) stream too.
      systemEvent?: 'silence' | 'unclear' | 'resume';
    };
    const callerText = b.callerText ?? undefined;
    const loadStarted = Date.now();
    const runtime = await runtimeContext(b.callId).catch(() => null);
    if (!runtime) return reply.code(404).send({ error: 'not_found' });
    const { call, schema, knowledge, variables } = runtime;
    const dbMs = Date.now() - loadStarted;
    const state =
      b.state ??
      createInitialDialogueState({
        callId: call.id,
        agentVersionId: call.agentVersionId ?? 'draft',
        languageProfileVersionId: b.languageProfileId ?? 'en-IN',
        schema,
      });
    const knowledgeHit = b.callerText ? matchKnowledge(knowledge, b.callerText) : null;
    const preflight = decideTurn({
      schema,
      state,
      callerText,
      knowledgeHit,
      systemEvent: b.systemEvent,
    });

    reply.hijack();
    reply.raw.statusCode = 200;
    reply.raw.setHeader('content-type', 'application/x-ndjson');
    reply.raw.setHeader('cache-control', 'no-store');
    reply.raw.setHeader('x-accel-buffering', 'no');
    const streamAbort = new AbortController();
    const onStreamClose = () => {
      if (!reply.raw.writableFinished) streamAbort.abort();
    };
    reply.raw.on('close', onStreamClose);
    const write = (event: Record<string, unknown>) => {
      streamAbort.signal.throwIfAborted();
      reply.raw.write(`${JSON.stringify(event)}\n`);
    };
    const llmStarted = Date.now();
    if (isGuided(schema)) {
      let firstDeltaMs: number | undefined;
      try {
        const guided = await decideGuidedTurn({
          config,
          schema,
          state,
          callerText,
          knowledge,
          variables,
          systemEvent: b.systemEvent,
          detected: { language: b.detectedLanguage, confidence: b.detectedConfidence },
          onLanguageChange: (language) => write({ event: 'language', language }),
          onSpeechDelta: (text) => {
            firstDeltaMs ??= Date.now() - llmStarted;
            write({ event: 'speech_delta', text });
          },
          signal: streamAbort.signal,
        });
        if (
          !guided.streamed &&
          guided.proposed === undefined &&
          isLiveLlm(config) &&
          guided.result.decision.action !== 'OPT_OUT' &&
          guided.result.decision.action !== 'END_CALL' &&
          guided.result.decision.action !== 'WAIT'
        ) {
          write({ event: 'reset', reason: 'llm_stream_failed' });
        }
        streamAbort.signal.throwIfAborted();
        traceLater(
          call.organisationId,
          call.id,
          'llm',
          guided.proposed ? 'guided_turn_stream' : 'guided_controller',
          {
            provider: config.LLM_PROVIDER,
            model: config.LLM_MODEL,
            dbMs,
            usedLlm: Boolean(guided.proposed),
            streaming: guided.streamed,
            llmFirstDeltaMs: firstDeltaMs ?? null,
            latencyMs: Date.now() - llmStarted,
            callerText,
            language: guided.result.state.languageProfileVersionId,
            action: guided.result.decision.action,
            speechText: guided.result.decision.speech_text,
          },
        );
        streamAbort.signal.throwIfAborted();
        // The runtime acts on `final` at once; the state write follows it.
        write({
          event: 'final',
          result: {
            state: guided.result.state,
            decision: guided.result.decision,
            llm: Boolean(guided.proposed),
          },
        });
        await persistState(call, guided.result.state);
      } catch (error) {
        if (!streamAbort.signal.aborted)
          write({
            event: 'error',
            message: error instanceof Error ? error.message : 'streaming_decision_failed',
          });
      } finally {
        reply.raw.off('close', onStreamClose);
        reply.raw.end();
      }
      return;
    }
    try {
      let proposed: import('../providers/llm.js').LlmProposal | undefined;
      const opening = contactOpening(schema, state, variables);
      if (
        !opening &&
        isOpenConversation(schema) &&
        isLiveLlm(config) &&
        !CONTROLLER_ONLY.includes(preflight.decision.action)
      ) {
        const disclosure = pendingDisclosure(schema, state);
        if (disclosure) write({ event: 'speech_delta', text: `${disclosure} ` });
        proposed =
          (await proposeConversationTurnStream(
            {
              config,
              callerText,
              languageProfileId: state.languageProfileVersionId,
              recentTurns: state.recentTurns,
              agentContext: schema.agent_context,
              contact: contactFacts(variables),
              disclosureAhead: Boolean(disclosure),
              knowledge,
            },
            (text) => write({ event: 'speech_delta', text }),
            streamAbort.signal,
          )) ?? undefined;
        if (!proposed) write({ event: 'reset', reason: 'llm_stream_failed' });
      } else if (
        !opening &&
        callerText &&
        isLiveLlm(config) &&
        !CONTROLLER_ONLY.includes(preflight.decision.action)
      ) {
        // Legacy goal types: the same proposal as /decide, sent whole in `final`.
        proposed =
          (await proposeTurn({
            config,
            schema,
            callerText,
            languageProfileId: state.languageProfileVersionId,
            fieldSummary: JSON.stringify(state.fieldStates),
            knowledge,
          })) ?? undefined;
      }
      streamAbort.signal.throwIfAborted();
      const result = CONTROLLER_ONLY.includes(preflight.decision.action)
        ? preflight
        : decideTurn({
            schema,
            state,
            callerText,
            proposed,
            knowledgeHit,
            systemEvent: b.systemEvent,
            greeting: opening,
          });
      traceLater(
        call.organisationId,
        call.id,
        'llm',
        proposed ? 'propose_turn_stream' : 'controller_only',
        {
          provider: config.LLM_PROVIDER,
          model: config.LLM_MODEL,
          dbMs,
          usedLlm: Boolean(proposed),
          streaming: true,
          latencyMs: Date.now() - llmStarted,
          callerText: callerText ?? null,
          systemEvent: b.systemEvent ?? null,
          action: result.decision.action,
          speechText: result.decision.speech_text,
        },
      );
      streamAbort.signal.throwIfAborted();
      write({
        event: 'final',
        result: {
          state: result.state,
          decision: result.decision,
          llm: Boolean(proposed),
        },
      });
      await persistState(call, result.state);
    } catch (error) {
      if (!streamAbort.signal.aborted)
        write({
          event: 'error',
          message: error instanceof Error ? error.message : 'streaming_decision_failed',
        });
    } finally {
      reply.raw.off('close', onStreamClose);
      reply.raw.end();
    }
  });

  app.post('/api/v1/internal/runtime/events/batch', async (req, reply) => {
    const b = req.body as {
      organisationId: string;
      callId: string;
      turns: Array<Record<string, unknown>>;
    };
    // One multi-row insert per batch instead of one round trip per turn.
    const turnRows = (b.turns ?? []).map((t) => ({
      id: createId('trn'),
      callId: b.callId,
      organisationId: b.organisationId,
      sequenceNo: Number(t.sequenceNo ?? 0),
      speaker: String(t.speaker ?? 'caller'),
      verbatimText: t.verbatimText as string,
      normalizedText: t.normalizedText as string,
      translatedText: t.translatedText as string,
      language: t.language as string,
      confidence: t.confidence as number,
      startMs: t.startMs as number,
      endMs: t.endMs as number,
      interrupted: Boolean(t.interrupted),
      latencyJson: (t.latency as Record<string, unknown>) ?? {},
    }));
    if (turnRows.length) await db.insert(callTurn).values(turnRows).onConflictDoNothing();
    return { ok: true };
  });

  app.post('/api/v1/internal/runtime/traces', async (req, reply) => {
    const b = req.body as {
      organisationId?: string;
      callId: string;
      source: string;
      event: string;
      detail?: Record<string, unknown>;
    };
    let orgId = b.organisationId;
    if (!orgId) {
      const [call] = await db.select().from(callAttempt).where(eq(callAttempt.id, b.callId));
      orgId = call?.organisationId;
    }
    if (!orgId) return reply.code(404).send({ error: 'not_found' });
    await recordTrace(orgId, b.callId, b.source, b.event, b.detail ?? {});
    return { ok: true };
  });

  app.post('/api/v1/internal/runtime/sessions/:id/ended', async (req, reply) => {
    const { id } = req.params as { id: string };
    await stateWriter.flush(id);
    runtimeContexts.delete(id);
    const [call] = await db.select().from(callAttempt).where(eq(callAttempt.id, id));
    if (
      call?.provider &&
      ['telnyx', 'plivo'].includes(call.provider) &&
      call.providerCallId &&
      !['COMPLETED', 'FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED'].includes(call.state)
    ) {
      await createTelephony(config, call.provider).hangup(call.providerCallId, 'runtime_ended');
    }
    if (call && !['FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED'].includes(call.state)) {
      await db
        .update(callAttempt)
        .set({
          state: 'COMPLETED',
          endedAt: new Date(),
          outcome:
            call.outcome === 'OPT_OUT' || call.outcome === 'VOICEMAIL' ? call.outcome : 'COMPLETED',
        })
        .where(eq(callAttempt.id, id));
    }
    await db
      .update(providerSession)
      .set({ reconciliationState: 'closed' })
      .where(eq(providerSession.callId, id));
    if (call) {
      await recordTrace(call.organisationId, id, 'runtime', 'call_ended', { outcome: 'COMPLETED' });
      afterCallEnded(db, config, id);
      // The transcript is complete only now that the runtime has flushed its last turns.
      if (call.direction !== 'BROWSER_TEST') background(() => analyzeCall(db, id), 'call_analysis');
    }
    return { ok: true };
  });

  app.get('/api/v1/internal/runtime/sessions/:providerCallId/config', async (req, reply) => {
    const { providerCallId } = req.params as { providerCallId: string };
    const [sess] = await db
      .select()
      .from(providerSession)
      .where(eq(providerSession.providerCallId, providerCallId));
    if (!sess) return reply.code(404).send({ error: 'not_found' });
    const [call] = await db.select().from(callAttempt).where(eq(callAttempt.id, sess.callId));
    return { session: sess, call };
  });

  app.post('/api/v1/internal/usage/batch', async (req, reply) => {
    const b = req.body as {
      organisationId: string;
      callId: string;
      lines: Array<{
        category: keyof typeof DEFAULT_UNIT_PRICES;
        quantity: number;
        provider: string;
      }>;
    };
    const usageRows = (b.lines ?? []).map((line) => {
      const price = DEFAULT_UNIT_PRICES[line.category];
      const unitPrice =
        line.provider === 'azure' && line.category === 'tts_characters'
          ? config.AZURE_TTS_UNIT_PRICE_INR
          : (line.provider === 'whisper' && line.category === 'stt_seconds') ||
              (line.provider === 'edge' && line.category === 'tts_characters')
            ? 0
            : price.unitPrice;
      const cost = lineCost({
        category: line.category,
        quantity: line.quantity,
        unitPrice,
        currency: price.currency,
      });
      return {
        id: createId('usg'),
        organisationId: b.organisationId,
        callId: b.callId,
        provider: line.provider,
        category: line.category,
        quantity: line.quantity,
        unit: line.category,
        price: unitPrice,
        cost,
        currency: price.currency,
      };
    });
    if (usageRows.length) await db.insert(usageLedgerEntry).values(usageRows);
    return { ok: true };
  });

  app.get('/api/v1/internal/simulate-call', async (req, reply) => {
    return { ok: true };
  });
}
