import { reserveCallCredits, settleCallCredits, InsufficientCallCredits } from './call-credits.js';
import { afterCallEnded } from './campaign-dialer.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, desc, eq, or } from 'drizzle-orm';
import { AgentSpeech, createId } from '@voice/contracts';
import {
  agent,
  agentVersion,
  callAttempt,
  callTraceEvent,
  phoneNumber,
  providerSession,
  providerWebhookReceipt,
  type createDb,
} from '@voice/database';
import { mapProviderStatus, normalizeToE164 } from '@voice/domain';
import type { Config } from './config.js';
import { saveRecording } from './recordings.js';
import {
  PLIVO_FALLBACK_XML,
  PLIVO_HANGUP_XML,
  PLIVO_WEBHOOK_PATH,
  PlivoTelephony,
  plivoAnswerXml,
  plivoCallStatus,
  verifyPlivoWebhook,
} from './providers/plivo.js';

type Db = ReturnType<typeof createDb>['db'];
type Session = typeof providerSession.$inferSelect;
const terminal = (state: string) =>
  ['COMPLETED', 'FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED'].includes(state);
const rank: Record<string, number> = {
  RESERVED: 0,
  REQUESTED: 1,
  INITIATED: 2,
  RINGING: 3,
  ANSWERED: 4,
  IN_PROGRESS: 5,
  ENDING: 6,
};

export function registerPlivoWebhooks(app: FastifyInstance, config: Config, db: Db, base: string) {
  async function findSession(
    params: Record<string, string>,
    token?: string,
  ): Promise<Session | undefined> {
    const [session] = await db
      .select()
      .from(providerSession)
      .where(
        and(
          eq(providerSession.provider, 'plivo'),
          token
            ? eq(providerSession.connectionToken, token)
            : or(
                eq(providerSession.providerCallId, params.CallUUID!),
                ...(params.ALegRequestUUID
                  ? [eq(providerSession.providerCallId, `request:${params.ALegRequestUUID}`)]
                  : []),
              ),
        ),
      );
    return session;
  }

  async function inboundSession(params: Record<string, string>): Promise<Session | undefined> {
    if (params.Direction !== 'inbound' || !config.PLIVO_INBOUND_AGENT_ID) return;
    const to = normalizeToE164(params.To || '');
    if (!to?.startsWith('+91')) return;
    return db.transaction(async (tx) => {
      // Serialize retries on the owned phone number before creating the call.
      const numbers = await tx
        .select()
        .from(phoneNumber)
        .where(and(eq(phoneNumber.provider, 'plivo'), eq(phoneNumber.e164, to)))
        .for('update');
      if (numbers.length !== 1) return;
      const number = numbers[0]!;
      const [existing] = await tx
        .select()
        .from(providerSession)
        .where(
          and(
            eq(providerSession.provider, 'plivo'),
            eq(providerSession.providerCallId, params.CallUUID!),
          ),
        );
      if (existing) return existing;
      const [selected] = await tx
        .select()
        .from(agent)
        .where(
          and(
            eq(agent.id, config.PLIVO_INBOUND_AGENT_ID),
            eq(agent.organisationId, number.organisationId),
          ),
        );
      if (!selected) return;
      const [version] = await tx
        .select()
        .from(agentVersion)
        .where(
          and(
            eq(agentVersion.agentId, selected.id),
            eq(agentVersion.organisationId, number.organisationId),
          ),
        )
        .orderBy(desc(agentVersion.versionNo))
        .limit(1);
      if (!version) return;
      const callId = createId('call');
      await tx.insert(callAttempt).values({
        id: callId,
        organisationId: number.organisationId,
        provider: 'plivo',
        providerCallId: params.CallUUID,
        direction: 'INBOUND',
        state: 'ANSWERED',
        idempotencyKey: `plivo:inbound:${params.CallUUID}`,
        agentVersionId: version.id,
        startedAt: new Date(),
        answeredAt: new Date(),
      });
      const maxDurationSeconds = await reserveCallCredits(
        tx,
        number.organisationId,
        callId,
        config.MAX_CALL_DURATION_SECONDS,
      );
      const [session] = await tx
        .insert(providerSession)
        .values({
          id: createId('pss'),
          callId,
          organisationId: number.organisationId,
          provider: 'plivo',
          providerCallId: params.CallUUID!,
          connectionToken: createId('tok'),
          runtimeVersion: 'pipecat-cascaded-v1',
          rawConfigJson: {
            telephonyProvider: 'plivo',
            maxDurationSeconds,
            languageProfile: AgentSpeech.parse(version.goalSchemaJson?.speech ?? {}).language,
          },
        })
        .returning();
      return session;
    });
  }

  async function persist(session: Session, params: Record<string, string>, event: string) {
    return db.transaction(async (tx) => {
      const [call] = await tx
        .select()
        .from(callAttempt)
        .where(eq(callAttempt.id, session.callId))
        .for('update');
      if (!call || call.provider !== 'plivo') return false;
      const canonical = Object.keys(params)
        .sort()
        .map((key) => [key, params[key]]);
      const hash = createHash('sha256')
        .update(JSON.stringify([event, canonical]))
        .digest('hex');
      const received = await tx
        .insert(providerWebhookReceipt)
        .values({
          id: `plivo:${hash}`,
          provider: 'plivo',
          providerEventId: hash,
          providerCallId: params.CallUUID,
          bodyHash: hash,
          status: 'processed',
          processedAt: new Date(),
        })
        .onConflictDoNothing()
        .returning({ id: providerWebhookReceipt.id });
      if (!received.length) return false;
      const [current] = await tx
        .select()
        .from(providerSession)
        .where(eq(providerSession.id, session.id));
      if (!current) return false;
      // A token may bind a pending request once; it may never move an established call.
      if (
        !current.providerCallId.startsWith('pending:') &&
        !current.providerCallId.startsWith('request:') &&
        current.providerCallId !== params.CallUUID
      )
        throw new Error('plivo_call_id_mismatch');
      const status =
        event === 'answer'
          ? 'answered'
          : event === 'fallback' || (event === 'stream-status' && params.Event === 'failed')
            ? 'failed'
            : event === 'status'
              ? 'ringing'
              : event === 'hangup'
                ? plivoCallStatus({ ...params, CallStatus: params.CallStatus || 'completed' })
                : null;
      const mapped = status ? mapProviderStatus(status) : null;
      const updates: Partial<typeof callAttempt.$inferInsert> = { providerCallId: params.CallUUID };
      if (
        mapped &&
        !terminal(call.state) &&
        (terminal(mapped) || (rank[mapped] ?? 0) >= (rank[call.state] ?? 0))
      ) {
        updates.state = mapped;
        if (mapped === 'ANSWERED') updates.answeredAt = call.answeredAt ?? new Date();
        if (terminal(mapped)) {
          updates.endedAt = new Date();
          const duration = Number(params.Duration ?? params.BillDuration);
          if (Number.isFinite(duration) && duration >= 0)
            updates.durationSeconds = Math.floor(duration);
          if (mapped === 'FAILED')
            updates.failureReason = (params.HangupCauseName || params.StatusReason || event).slice(
              0,
              200,
            );
        }
      }
      if (event === 'hangup' && params.Duration !== undefined && /^\d+$/.test(params.Duration)) {
        const duration = Number(params.Duration);
        if (Number.isSafeInteger(duration)) {
          await settleCallCredits(tx, call.id, duration);
          updates.durationSeconds = duration;
        }
      }
      await tx.update(callAttempt).set(updates).where(eq(callAttempt.id, call.id));
      await tx
        .update(providerSession)
        .set({
          providerCallId: params.CallUUID,
          ...(mapped && terminal(mapped) ? { reconciliationState: 'closed' } : {}),
          ...(params.StreamID ? { streamId: params.StreamID } : {}),
          ...(event === 'recording'
            ? {
                rawConfigJson: {
                  ...current.rawConfigJson,
                  recording: {
                    url: params.RecordUrl || params.RecordingUrl,
                    id: params.RecordingID,
                    duration: params.RecordingDuration,
                  },
                },
              }
            : {}),
        })
        .where(eq(providerSession.id, session.id));
      const recordUrl = params.RecordUrl || params.RecordingUrl;
      if (event === 'recording' && recordUrl) {
        const ms = Number(params.RecordingDurationMs);
        const seconds = Number(params.RecordingDuration);
        await saveRecording(tx, {
          callId: call.id,
          organisationId: call.organisationId,
          provider: 'plivo',
          objectKey: recordUrl,
          durationMs:
            Number.isFinite(ms) && ms > 0
              ? Math.round(ms)
              : Number.isFinite(seconds) && seconds > 0
                ? Math.round(seconds * 1000)
                : null,
        });
      }
      return Boolean(updates.state && terminal(updates.state));
    });
  }

  /** Put what the phone network did on the call's own page; a dropped call is otherwise a mystery. */
  async function trace(session: Session, event: string, detail: Record<string, unknown>) {
    try {
      await db.insert(callTraceEvent).values({
        id: createId('trc'),
        organisationId: session.organisationId,
        callId: session.callId,
        source: 'plivo',
        event,
        detailJson: detail,
      });
    } catch {
      // Tracing never blocks call handling.
    }
  }

  async function markMediaStarted(session: Session) {
    const [current] = await db.select().from(providerSession).where(eq(providerSession.id, session.id));
    if (!current || current.rawConfigJson?.mediaStarted) return;
    await db
      .update(providerSession)
      .set({ rawConfigJson: { ...current.rawConfigJson, mediaStarted: true } })
      .where(eq(providerSession.id, session.id));
  }

  for (const event of ['answer', 'status', 'hangup', 'fallback', 'stream-status', 'recording']) {
    app.post(`${PLIVO_WEBHOOK_PATH}/${event}`, async (req: FastifyRequest, reply) => {
      if (!config.PLIVO_AUTH_TOKEN)
        return reply.code(503).send({ error: 'plivo_auth_token_missing' });
      const body = req.body;
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        Object.values(body).some((value) => !['string', 'number', 'boolean'].includes(typeof value))
      )
        return reply.code(400).send({ error: 'invalid_plivo_event' });
      const params = Object.fromEntries(
        Object.entries(body).map(([key, value]) => [key, String(value)]),
      );
      const nonce = req.headers['x-plivo-signature-v3-nonce'];
      const signature = req.headers['x-plivo-signature-v3'];
      const mainSignature = req.headers['x-plivo-signature-ma-v3'];
      const url = `${base.replace(/\/$/, '')}${req.url}`;
      if (
        typeof nonce !== 'string' ||
        ![signature, mainSignature].some(
          (value) =>
            typeof value === 'string' &&
            verifyPlivoWebhook(config.PLIVO_AUTH_TOKEN, url, nonce, value, params),
        )
      )
        return reply.code(401).send({ error: 'invalid_plivo_signature' });
      if (!params.CallUUID) return reply.code(400).send({ error: 'plivo_call_uuid_missing' });
      const token = (req.query as { token?: string }).token;
      if (token !== undefined && typeof token !== 'string')
        return reply.code(400).send({ error: 'invalid_session_token' });
      let session = await findSession(params, token);
      if (!session && event === 'answer' && !token) {
        try {
          session = await inboundSession(params);
        } catch (error) {
          if (!(error instanceof InsufficientCallCredits)) throw error;
          return reply.type('application/xml').send(PLIVO_FALLBACK_XML);
        }
      }
      const attempt = (req.query as { attempt?: string }).attempt;
      if (session?.connectionToken && event === 'answer' && attempt === '2') {
        // The stream's XML redirected here because it ended. If audio flowed, the call is over;
        // if it never connected, the voice server was waking up, so try once more.
        if (session.reconciliationState === 'closed' || session.rawConfigJson?.mediaStarted) {
          return reply.type('application/xml').send(PLIVO_HANGUP_XML);
        }
        await trace(session, 'stream_retry', {});
        return reply.type('application/xml').send(
          plivoAnswerXml(
            {
              ...config,
              MAX_CALL_DURATION_SECONDS: Number(
                session.rawConfigJson?.maxDurationSeconds ?? config.MAX_CALL_DURATION_SECONDS,
              ),
            },
            session.connectionToken,
            base,
          ),
        );
      }
      if (!session || (session.reconciliationState === 'closed' && event === 'answer')) {
        return ['answer', 'fallback'].includes(event)
          ? reply.type('application/xml').send(PLIVO_FALLBACK_XML)
          : { ok: true, ignored: true };
      }
      if (event === 'stream-status') {
        await trace(session, `stream_${params.Event || 'event'}`, {
          attempt: attempt ?? null,
          reason: params.StatusReason ?? null,
          streamId: params.StreamID ?? null,
        });
        if (params.Event === 'started') await markMediaStarted(session);
      }
      // Render before marking the call answered so an invalid WSS origin fails cleanly.
      const xml =
        event === 'answer' && session.connectionToken
          ? plivoAnswerXml(
              {
                ...config,
                MAX_CALL_DURATION_SECONDS: Number(
                  session.rawConfigJson?.maxDurationSeconds ?? config.MAX_CALL_DURATION_SECONDS,
                ),
              },
              session.connectionToken,
              base,
              Boolean(token) && (req.query as { record?: string }).record === 'true',
              // Only calls we placed carry the token the retry needs.
              Boolean(token),
            )
          : null;
      const ended = await persist(session, params, event);
      if (ended) afterCallEnded(db, config, session.callId);
      // A first stream that fails to connect is retried by its XML; hanging up here would cut the
      // call before the retry. A failed retry, or a stream with no retry, still ends the call.
      if (event === 'stream-status' && params.Event === 'failed' && attempt !== '1')
        await new PlivoTelephony(config).hangup(params.CallUUID);
      if (event === 'answer') return reply.type('application/xml').send(xml || PLIVO_FALLBACK_XML);
      if (event === 'fallback') return reply.type('application/xml').send(PLIVO_FALLBACK_XML);
      return { ok: true };
    });
  }
}
