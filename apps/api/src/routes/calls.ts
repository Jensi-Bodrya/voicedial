import {
  reserveCallCredits,
  settleCallCredits,
  confirmedStartRejection,
  startFailureLogMessage,
  startFailureReason,
} from '../call-credits.js';
import { type FastifyRequest } from 'fastify';
import { eq, and, desc, getTableColumns, inArray, ne, sql } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import {
  encryptString,
  hmacPhone,
  agent,
  agentVersion,
  contact,
  suppressionEntry,
  callAttempt,
  callTurn,
  recording,
  feedbackResult,
  feedbackFieldResult,
  extractionEvidence,
  qualityScore,
  usageLedgerEntry,
  providerSession,
  callTraceEvent,
} from '@voice/database';
import {
  normalizeToE164,
  isPlaceholderCallee,
  isAllowlistedCallee,
  isValidE164,
  contactTimeZones,
} from '@voice/domain';
import { type GoalSchema } from '@voice/contracts';
import { testCallVariables } from '../call-variables.js';
import { effectiveSpeech, speechSetupError } from '../speech.js';
import { createTelephony, telephonyProviderForDestination } from '../providers/factory.js';
import {
  prepareGreeting,
  resolveFromNumber,
  telephonyStatusCallbackUrl,
} from '../campaign-dialer.js';
import type { RouteContext } from '../create-app.js';
import { PLAYABLE_PROVIDERS, findRecording, playbackUrl, recordingRef } from '../recordings.js';
import { type Auth, keysetBefore, mustAuth, readPage, toPage, tsText } from './shared.js';

export function registerCallsRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { audit, config, db, guard, recordTrace } = ctx;
  app.get('/api/v1/calls', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const page = readPage(req.query, reply);
    if (!page) return reply;
    const rows = await db
      .select({ ...getTableColumns(callAttempt), cursorTs: tsText(callAttempt.createdAt) })
      .from(callAttempt)
      .where(
        and(
          eq(callAttempt.organisationId, auth.organisationId),
          ne(callAttempt.direction, 'BROWSER_TEST'),
          keysetBefore(callAttempt.createdAt, callAttempt.id, page.cursor),
        ),
      )
      .orderBy(desc(callAttempt.createdAt), desc(callAttempt.id))
      .limit(page.limit + 1);
    const { items, nextCursor } = toPage(rows, page.limit, (r) => r.cursorTs);
    return { calls: items.map(({ cursorTs: _c, ...call }) => call), nextCursor };
  });

  app.post('/api/v1/calls/test', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageCampaigns');
    const b = req.body as {
      toE164?: string;
      agentId?: string;
      fromNumberId?: string;
      languageProfile?: string;
      variables?: Record<string, unknown>;
    };
    const toE164 = normalizeToE164(String(b.toE164 ?? ''));
    if (!toE164 || !isValidE164(toE164)) return reply.code(400).send({ error: 'invalid_e164' });
    if (isPlaceholderCallee(toE164)) {
      return reply.code(400).send({ error: 'placeholder_number_blocked' });
    }
    if (!isAllowlistedCallee(toE164, config.TEST_CALLEE_ALLOWLIST)) {
      return reply.code(400).send({ error: 'number_not_allowlisted' });
    }
    const provider = telephonyProviderForDestination(config, toE164);
    const telephony = createTelephony(config, provider);
    const from = await resolveFromNumber(db, config, auth.organisationId, b.fromNumberId, provider);
    if (!from) {
      return reply.code(400).send({
        error: 'missing_caller_id',
        hint: 'Save your caller ID in Settings before placing a call.',
      });
    }

    let versionId: string | undefined;
    if (b.agentId) {
      const [ag] = await db
        .select()
        .from(agent)
        .where(and(eq(agent.id, b.agentId), eq(agent.organisationId, auth.organisationId)));
      if (!ag) return reply.code(404).send({ error: 'agent_not_found' });
      const versions = await db
        .select()
        .from(agentVersion)
        .where(eq(agentVersion.agentId, ag.id))
        .orderBy(desc(agentVersion.versionNo));
      versionId = versions[0]?.id;
    } else {
      const versions = await db
        .select()
        .from(agentVersion)
        .where(eq(agentVersion.organisationId, auth.organisationId))
        .orderBy(desc(agentVersion.publishedAt));
      versionId = versions[0]?.id;
    }
    if (!versionId) return reply.code(400).send({ error: 'no_published_agent' });
    const [selectedVersion] = await db
      .select()
      .from(agentVersion)
      .where(
        and(eq(agentVersion.id, versionId), eq(agentVersion.organisationId, auth.organisationId)),
      );
    const selectedSpeech = effectiveSpeech(
      config,
      (selectedVersion?.goalSchemaJson as GoalSchema | undefined)?.speech,
    );
    const speechError = await speechSetupError(config, selectedSpeech);
    if (speechError) return reply.code(503).send({ error: speechError });

    const phoneHash = hmacPhone(toE164, config.PHONE_HMAC_KEY);
    const suppressed = await db
      .select()
      .from(suppressionEntry)
      .where(
        and(
          eq(suppressionEntry.organisationId, auth.organisationId),
          eq(suppressionEntry.phoneHash, phoneHash),
        ),
      );
    if (suppressed.length)
      return reply.code(400).send({ error: 'This contact has opted out of calls.' });
    const existingContacts = await db
      .select()
      .from(contact)
      .where(
        and(eq(contact.organisationId, auth.organisationId), eq(contact.phoneHash, phoneHash)),
      );
    const contactId = existingContacts[0]?.id ?? createId('ctc');
    if (!existingContacts[0])
      await db
        .insert(contact)
        .values({
          id: contactId,
          organisationId: auth.organisationId,
          phoneHash,
          phoneE164Encrypted: encryptString(toE164, config.ENCRYPTION_MASTER_KEY),
        });
    const callId = createId('call');
    const token = createId('tok');
    const idem = `test:${auth.organisationId}:${callId}`;
    const maxDurationSeconds = await db.transaction(async (tx) => {
      await tx.insert(callAttempt).values({
        id: callId,
        organisationId: auth.organisationId,
        contactId,
        attemptNo: 1,
        idempotencyKey: idem,
        state: 'RESERVED',
        provider,
        agentVersionId: versionId,
      });
      await tx.insert(providerSession).values({
        id: createId('pss'),
        callId,
        organisationId: auth.organisationId,
        provider,
        providerCallId: `pending:${callId}`,
        connectionToken: token,
        runtimeVersion: 'pipecat-cascaded-v1',
        rawConfigJson: {
          languageProfile:
            selectedSpeech.stack !== 'workspace'
              ? selectedSpeech.language
              : (b.languageProfile ?? 'en-IN'),
          telephonyProvider: provider,
          variables: {
            ...testCallVariables(b.variables),
            time_zone: contactTimeZones(toE164)[0] ?? '',
          },
        },
      });
      return provider === 'fake'
        ? Math.min(180, config.MAX_CALL_DURATION_SECONDS)
        : reserveCallCredits(
            tx,
            auth.organisationId,
            callId,
            Math.min(180, config.MAX_CALL_DURATION_SECONDS),
          );
    });
    await prepareGreeting(config, provider, token);
    try {
      const started = await telephony.startOutboundCall({
        toE164,
        fromNumberId: from,
        campaignContactId: 'test',
        attemptNumber: 1,
        idempotencyKey: idem,
        statusCallbackUrl: telephonyStatusCallbackUrl(config, provider),
        mediaFlowId: token,
        maxDurationSeconds,
        record: true,
      });
      await db
        .update(providerSession)
        .set({
          providerCallId: sql`case when ${providerSession.providerCallId} like 'pending:%' then ${started.providerCallId} else ${providerSession.providerCallId} end`,
        })
        .where(eq(providerSession.connectionToken, token));
      await db
        .update(callAttempt)
        .set({
          state: sql`case when ${callAttempt.state} = 'RESERVED' then 'REQUESTED' else ${callAttempt.state} end`,
          providerCallId: sql`coalesce(${callAttempt.providerCallId}, ${started.providerCallId})`,
          startedAt: new Date(),
        })
        .where(eq(callAttempt.id, callId));
      await audit(auth.organisationId, auth.userId, 'call.test', 'call_attempt', callId);
      await recordTrace(auth.organisationId, callId, provider, 'call_started', {
        providerCallId: started.providerCallId,
        status: started.status,
        mediaToken: token,
      });
      return {
        callId,
        providerCallId: started.providerCallId,
        status: started.status,
        toE164,
        fromE164: from,
        mediaToken: token,
      };
    } catch (err) {
      req.log.error({ callId }, startFailureLogMessage(provider, err));
      if (confirmedStartRejection(err))
        await db.transaction((tx) => settleCallCredits(tx, callId, 0));
      await db
        .update(providerSession)
        .set({ reconciliationState: 'closed' })
        .where(eq(providerSession.connectionToken, token));
      await db
        .update(callAttempt)
        .set({
          state: 'FAILED',
          failureReason: (err as Error).message.slice(0, 300),
          endedAt: new Date(),
        })
        .where(eq(callAttempt.id, callId));
      const providerReason = startFailureReason(err);
      return reply.code(502).send({
        error: providerReason
          ? `The call could not be started: ${providerReason}. Please check your calling setup and try again.`
          : 'The call could not be started. Please check your calling setup and try again.',
      });
    }
  });

  app.get('/api/v1/calls/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(callAttempt)
      .where(and(eq(callAttempt.id, id), eq(callAttempt.organisationId, auth.organisationId)));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    // Independent reads go out together: each one is a round trip to a distant database.
    const [turns, [fb], [rec], [session], [quality], usage, traces, [version]] = await Promise.all([
      db.select().from(callTurn).where(eq(callTurn.callId, id)).orderBy(callTurn.sequenceNo),
      db.select().from(feedbackResult).where(eq(feedbackResult.callId, id)),
      db.select().from(recording).where(eq(recording.callId, id)),
      db
        .select()
        .from(providerSession)
        .where(
          and(
            eq(providerSession.callId, id),
            eq(providerSession.organisationId, auth.organisationId),
          ),
        ),
      db.select().from(qualityScore).where(eq(qualityScore.callId, id)),
      db.select().from(usageLedgerEntry).where(eq(usageLedgerEntry.callId, id)),
      db
        .select()
        .from(callTraceEvent)
        .where(
          and(
            eq(callTraceEvent.callId, id),
            eq(callTraceEvent.organisationId, auth.organisationId),
          ),
        )
        .orderBy(callTraceEvent.createdAt),
      row.agentVersionId
        ? db
            .select()
            .from(agentVersion)
            .where(
              and(
                eq(agentVersion.id, row.agentVersionId),
                eq(agentVersion.organisationId, auth.organisationId),
              ),
            )
        : Promise.resolve([] as (typeof agentVersion.$inferSelect)[]),
    ]);
    const audio = recordingRef(rec, session);
    const fields = fb
      ? await db
          .select()
          .from(feedbackFieldResult)
          .where(eq(feedbackFieldResult.feedbackResultId, fb.id))
      : [];
    const evidence = fields.length
      ? await db
          .select()
          .from(extractionEvidence)
          .where(
            and(
              eq(extractionEvidence.organisationId, auth.organisationId),
              inArray(
                extractionEvidence.fieldResultId,
                fields.map((f) => f.id),
              ),
            ),
          )
      : [];
    return {
      call: row,
      turns,
      feedback: fb,
      fields,
      evidence: evidence.filter((e) => fields.some((f) => f.id === e.fieldResultId)),
      recording: audio ? { provider: audio.provider, durationMs: audio.durationMs ?? null } : null,
      recordingPlaybackAvailable: Boolean(audio && PLAYABLE_PROVIDERS.includes(audio.provider)),
      agentVersion: version
        ? {
            id: version.id,
            versionNo: version.versionNo,
            business: (version.goalSchemaJson as GoalSchema).agent_context,
          }
        : null,
      quality,
      usage,
      traces,
    };
  });

  app.get('/api/v1/calls/:id/transcript', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    return {
      turns: await db
        .select()
        .from(callTurn)
        .where(and(eq(callTurn.callId, id), eq(callTurn.organisationId, auth.organisationId)))
        .orderBy(callTurn.sequenceNo),
    };
  });

  app.get('/api/v1/calls/:id/recording-url', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const ref = await findRecording(db, auth.organisationId, id);
    if (!ref) return reply.code(404).send({ error: 'No recording was saved for this call.' });
    let url: string | null;
    try {
      url = await playbackUrl(config, ref);
    } catch (error) {
      req.log.warn({ err: error, callId: id }, 'recording_playback_lookup_failed');
      return reply.code(502).send({ error: 'The recording could not be fetched. Try again shortly.' });
    }
    if (!url) return reply.code(404).send({ error: 'No recording was saved for this call.' });
    // Provider links can be short-lived and are private to this workspace.
    reply.header('Cache-Control', 'no-store');
    return { url };
  });
}
