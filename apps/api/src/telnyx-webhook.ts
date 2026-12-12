import { settleCallCredits } from './call-credits.js';
import { afterCallEnded } from './campaign-dialer.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import {
  callAttempt,
  providerSession,
  providerWebhookReceipt,
  type createDb,
} from '@voice/database';
import { mapProviderStatus } from '@voice/domain';
import type { Config } from './config.js';
import { saveRecording, telnyxRecordingKey } from './recordings.js';
import { TelnyxEvent, telnyxEventStatus, verifyTelnyxWebhook } from './providers/telnyx.js';

const isTerminalCallState = (state: string) =>
  ['COMPLETED', 'FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED'].includes(state);

export function registerTelnyxWebhook(
  app: FastifyInstance,
  config: Config,
  db: ReturnType<typeof createDb>['db'],
  rawBodies: WeakMap<FastifyRequest, string>,
) {
  app.post('/api/v1/webhooks/telnyx', async (req, reply) => {
    if (!config.TELNYX_PUBLIC_KEY)
      return reply.code(503).send({ error: 'telnyx_public_key_missing' });
    const raw = rawBodies.get(req) ?? '';
    const signature = req.headers['telnyx-signature-ed25519'];
    const timestamp = req.headers['telnyx-timestamp'];
    if (
      typeof signature !== 'string' ||
      typeof timestamp !== 'string' ||
      !verifyTelnyxWebhook(config.TELNYX_PUBLIC_KEY, raw, signature, timestamp)
    ) {
      return reply.code(401).send({ error: 'invalid_telnyx_signature' });
    }
    const parsed = TelnyxEvent.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_telnyx_event' });
    const event = parsed.data.data;
    const providerCallId = event.payload.call_control_id;
    let [sess] = await db
      .select()
      .from(providerSession)
      .where(
        and(
          eq(providerSession.provider, 'telnyx'),
          eq(providerSession.providerCallId, providerCallId),
        ),
      );
    if (!sess && event.payload.client_state) {
      try {
        const state = JSON.parse(
          Buffer.from(event.payload.client_state, 'base64').toString('utf8'),
        );
        if (typeof state.connectionToken === 'string') {
          [sess] = await db
            .select()
            .from(providerSession)
            .where(
              and(
                eq(providerSession.provider, 'telnyx'),
                eq(providerSession.connectionToken, state.connectionToken),
              ),
            );
        }
      } catch {
        /* Unrelated calls are acknowledged without creating a session. */
      }
    }
    if (!sess) return { ok: true, ignored: true };

    let ended = false;
    await db.transaction(async (tx) => {
      // Lock the call before deduplication so simultaneous deliveries serialize.
      const [call] = await tx
        .select()
        .from(callAttempt)
        .where(eq(callAttempt.id, sess.callId))
        .for('update');
      if (!call || call.provider !== 'telnyx') return;
      const received = await tx
        .insert(providerWebhookReceipt)
        .values({
          id: `telnyx:${event.id}`,
          provider: 'telnyx',
          providerEventId: event.id,
          providerCallId,
          bodyHash: createHash('sha256').update(raw).digest('hex'),
          status: 'processed',
          processedAt: new Date(),
        })
        .onConflictDoNothing()
        .returning({ id: providerWebhookReceipt.id });
      if (!received.length) return;
      const status = telnyxEventStatus(event);
      const mapped = status ? mapProviderStatus(status) : null;
      // Telnyx may deliver events out of order. Never regress an answered or terminal call.
      const rank: Record<string, number> = {
        RESERVED: 0,
        REQUESTED: 1,
        INITIATED: 2,
        RINGING: 3,
        ANSWERED: 4,
        IN_PROGRESS: 5,
        ENDING: 6,
      };
      if (
        mapped &&
        !isTerminalCallState(call.state) &&
        (isTerminalCallState(mapped) || (rank[mapped] ?? 0) >= (rank[call.state] ?? 0))
      ) {
        await tx
          .update(callAttempt)
          .set({
            state: mapped,
            providerCallId,
            ...(isTerminalCallState(mapped) ? { endedAt: new Date(event.occurred_at) } : {}),
          })
          .where(eq(callAttempt.id, call.id));
        ended = isTerminalCallState(mapped);
      }
      if (['call.answered', 'call.hangup'].includes(event.event_type)) {
        // Reload under the call lock: the session selected before it may be stale.
        const [current] = await tx
          .select()
          .from(providerSession)
          .where(eq(providerSession.id, sess.id));
        const billing = { ...current?.rawConfigJson };
        if (event.event_type === 'call.answered') billing.billingAnsweredAt = event.occurred_at;
        else {
          billing.billingEndedAt = event.occurred_at;
          billing.billingHangupCause = event.payload.hangup_cause;
        }
        await tx
          .update(providerSession)
          .set({ rawConfigJson: billing })
          .where(eq(providerSession.id, sess.id));
        const answered =
          typeof billing.billingAnsweredAt === 'string'
            ? Date.parse(billing.billingAnsweredAt)
            : NaN;
        const ended =
          typeof billing.billingEndedAt === 'string' ? Date.parse(billing.billingEndedAt) : NaN;
        let duration: number | undefined;
        if (Number.isFinite(answered) && Number.isFinite(ended) && ended >= answered)
          duration = Math.ceil((ended - answered) / 1000);
        else if (
          Number.isFinite(ended) &&
          ['user_busy', 'no_answer', 'timeout', 'no_user_response', 'originator_cancel'].includes(
            String(billing.billingHangupCause),
          )
        )
          duration = 0;
        if (duration !== undefined) {
          await settleCallCredits(tx, call.id, duration);
          await tx
            .update(callAttempt)
            .set({ durationSeconds: duration })
            .where(eq(callAttempt.id, call.id));
        }
      }
      if (event.event_type === 'call.hangup') {
        await tx
          .update(providerSession)
          .set({ reconciliationState: 'closed' })
          .where(eq(providerSession.id, sess.id));
      }
      if (event.event_type === 'call.recording.saved') {
        await tx
          .update(providerSession)
          .set({
            rawConfigJson: {
              ...(await tx.select().from(providerSession).where(eq(providerSession.id, sess.id)))[0]
                ?.rawConfigJson,
              recording: event.payload,
            },
          })
          .where(eq(providerSession.id, sess.id));
        const key = telnyxRecordingKey(event.payload);
        if (key) {
          const started = Date.parse(String(event.payload.recording_started_at ?? ''));
          const ended = Date.parse(String(event.payload.recording_ended_at ?? ''));
          await saveRecording(tx, {
            callId: call.id,
            organisationId: call.organisationId,
            provider: 'telnyx',
            objectKey: key,
            durationMs:
              Number.isFinite(started) && Number.isFinite(ended) && ended > started
                ? ended - started
                : null,
          });
        }
      }
    });
    if (ended) afterCallEnded(db, config, sess.callId);
    return { ok: true };
  });
}
