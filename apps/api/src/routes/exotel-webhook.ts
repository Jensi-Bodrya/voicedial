import { settleCallCredits } from '../call-credits.js';
import { createHash } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { TERMINAL_CALL_STATES } from '@voice/contracts';
import { callAttempt, callCreditHold, providerWebhookReceipt } from '@voice/database';
import { mapProviderStatus } from '@voice/domain';
import { createTelephony } from '../providers/factory.js';
import { afterCallEnded } from '../campaign-dialer.js';
import { parseExotelStatusCallback } from '../providers/exotel.js';
import type { RouteContext } from '../create-app.js';

export function registerExotelWebhookRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { config, db } = ctx;
  async function handleTelephonyStatus(provider: 'exotel', body: unknown) {
    const parsed: { providerCallId?: string; requestId?: string; status?: string } =
      parseExotelStatusCallback(body);
    // Exotel retries deliveries; a hash of the body recognises one it has already processed.
    const fields = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const hash = createHash('sha256')
      .update(
        JSON.stringify(
          Object.keys(fields)
            .sort()
            .map((key) => [key, fields[key]]),
        ),
      )
      .digest('hex');
    const receiptId = `exotel:${hash}`;
    const received = await db
      .insert(providerWebhookReceipt)
      .values({
        id: receiptId,
        provider,
        providerEventId: hash,
        providerCallId: parsed.providerCallId,
        bodyHash: hash,
        status: 'received',
      })
      .onConflictDoNothing()
      .returning({ id: providerWebhookReceipt.id });
    if (!received.length) {
      // A delivery that failed half-way stays 'received' and is processed again.
      const [seen] = await db
        .select({ status: providerWebhookReceipt.status })
        .from(providerWebhookReceipt)
        .where(eq(providerWebhookReceipt.id, receiptId));
      if (seen?.status === 'processed') return { ok: true };
    }

    const lookupIds = [
      ...new Set(
        [parsed.providerCallId, parsed.requestId].filter((id): id is string => Boolean(id)),
      ),
    ];
    const matches = lookupIds.length
      ? await db.select().from(callAttempt).where(inArray(callAttempt.providerCallId, lookupIds))
      : [];
    // Prefer the call id over the request id, as the sequential lookup did.
    const call = lookupIds
      .map((id) => matches.find((row) => row.providerCallId === id))
      .find(Boolean);

    if (
      call?.provider === 'exotel' &&
      parsed.status &&
      ['completed', 'failed', 'busy', 'no-answer', 'canceled', 'cancelled'].includes(parsed.status)
    ) {
      const [hold] = await db
        .select()
        .from(callCreditHold)
        .where(eq(callCreditHold.callId, call.id));
      const snapshot =
        hold && !hold.settledAt
          ? await createTelephony(config, 'exotel').getCall(call.providerCallId!)
          : undefined;
      if (
        snapshot &&
        ['completed', 'failed', 'busy', 'no-answer', 'canceled', 'cancelled'].includes(
          snapshot.status,
        ) &&
        Number.isSafeInteger(snapshot.durationSeconds) &&
        snapshot.durationSeconds! >= 0
      ) {
        await db.transaction((tx) => settleCallCredits(tx, call!.id, snapshot.durationSeconds!));
      }
    }
    if (call && parsed.status) {
      const mapped = mapProviderStatus(parsed.status);
      if (call && call.state !== 'COMPLETED' && mapped) {
        await db
          .update(callAttempt)
          .set({
            state: mapped,
            ...(TERMINAL_CALL_STATES.includes(mapped) ? { endedAt: new Date() } : {}),
          })
          .where(eq(callAttempt.id, call.id));
        if (TERMINAL_CALL_STATES.includes(mapped)) afterCallEnded(db, config, call.id);
      }
    }
    await db
      .update(providerWebhookReceipt)
      .set({ status: 'processed', processedAt: new Date() })
      .where(eq(providerWebhookReceipt.id, receiptId));
    return { ok: true };
  }

  app.post('/api/v1/internal/plan/calls/:id/reconcile', async (req, reply) => {
    const { id } = req.params as { id: string };
    const [call] = await db.select().from(callAttempt).where(eq(callAttempt.id, id));
    if (
      !call ||
      !call.providerCallId ||
      !['plivo', 'telnyx', 'exotel'].includes(call.provider ?? '')
    )
      return reply.code(409).send({ error: 'Final call details are not available yet.' });
    const snapshot = await createTelephony(
      config,
      call.provider as 'plivo' | 'telnyx' | 'exotel',
    ).getCall(call.providerCallId);
    if (
      !['completed', 'failed', 'busy', 'no-answer', 'canceled', 'cancelled'].includes(
        snapshot.status,
      ) ||
      !Number.isSafeInteger(snapshot.durationSeconds) ||
      snapshot.durationSeconds! < 0
    )
      return reply.code(202).send({ pending: true });
    await db.transaction((tx) => settleCallCredits(tx, id, snapshot.durationSeconds!));
    return { ok: true };
  });
  app.post('/api/v1/webhooks/telephony/status', async (req) => {
    return handleTelephonyStatus('exotel', req.body);
  });

  app.post('/api/v1/webhooks/exotel/status', async (req) => {
    return handleTelephonyStatus('exotel', req.body);
  });
}
