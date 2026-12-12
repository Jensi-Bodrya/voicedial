import { and, eq, inArray, isNull } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import { eventOutbox, webhookSubscription, webhookDelivery, type Db } from '@voice/database';
import { signWebhook } from '@voice/domain';

export async function publishOutbox(db: Db) {
  // Keep the empty check outside the transaction: an idle tick still costs one query.
  const candidates = await db
    .select({ id: eventOutbox.eventId })
    .from(eventOutbox)
    .where(isNull(eventOutbox.publishedAt))
    .limit(200);
  if (!candidates.length) return;

  await db.transaction(async (tx) => {
    // Multiple workers must not enqueue the same event. Release the locks on commit or rollback.
    const pending = await tx
      .select()
      .from(eventOutbox)
      .where(
        and(
          inArray(
            eventOutbox.eventId,
            candidates.map((e) => e.id),
          ),
          isNull(eventOutbox.publishedAt),
        ),
      )
      .for('update', { skipLocked: true });
    if (!pending.length) return;
    const subs = await tx
      .select()
      .from(webhookSubscription)
      .where(
        and(
          eq(webhookSubscription.enabled, true),
          inArray(webhookSubscription.organisationId, [
            ...new Set(pending.map((e) => e.organisationId)),
          ]),
        ),
      );
    const deliveries: Array<typeof webhookDelivery.$inferInsert> = [];
    for (const event of pending) {
      for (const sub of subs) {
        if (sub.organisationId !== event.organisationId) continue;
        const types = sub.eventTypesJson ?? [];
        if (types.length && !types.includes(event.eventType)) continue;
        const body = JSON.stringify({
          event_id: event.eventId,
          event_type: event.eventType,
          schema_version: 1,
          payload: event.payloadJson,
        });
        signWebhook(sub.secretRef, String(Date.now()), body);
        deliveries.push({
          id: createId('whd'),
          subscriptionId: sub.id,
          organisationId: event.organisationId,
          eventId: event.eventId,
          attempt: 1,
          status: 'pending',
          nextAttemptAt: new Date(Date.now() + 30_000),
        });
      }
    }
    // Bound the parameter count even when an event matches many subscriptions.
    for (let i = 0; i < deliveries.length; i += 500) {
      await tx.insert(webhookDelivery).values(deliveries.slice(i, i + 500));
    }
    // Deliveries and publication commit together, so a failed batch remains retryable.
    await tx
      .update(eventOutbox)
      .set({ publishedAt: new Date() })
      .where(
        inArray(
          eventOutbox.eventId,
          pending.map((e) => e.eventId),
        ),
      );
  });
}
