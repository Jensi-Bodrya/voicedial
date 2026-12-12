import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createId } from '@voice/contracts';
import {
  createDb,
  eventOutbox,
  webhookSubscription,
  webhookDelivery,
  type Db,
} from '@voice/database';
import { signWebhook } from '@voice/domain';
import { publishOutbox } from './outbox.js';

// Frozen pre-optimization implementation for behavior and query-count comparison.
async function legacyPublishOutbox(db: ReturnType<typeof createDb>['db']) {
  const pending = await db
    .select()
    .from(eventOutbox)
    .where(isNull(eventOutbox.publishedAt))
    .limit(200);
  if (!pending.length) return;
  const subs = await db.select().from(webhookSubscription);
  for (const event of pending) {
    for (const sub of subs.filter((s) => s.organisationId === event.organisationId && s.enabled)) {
      const types = sub.eventTypesJson ?? [];
      if (types.length && !types.includes(event.eventType)) continue;
      const body = JSON.stringify({
        event_id: event.eventId,
        event_type: event.eventType,
        schema_version: 1,
        payload: event.payloadJson,
      });
      const ts = String(Date.now());
      signWebhook(sub.secretRef, ts, body);
      await db.insert(webhookDelivery).values({
        id: createId('whd'),
        subscriptionId: sub.id,
        organisationId: event.organisationId,
        eventId: event.eventId,
        attempt: 1,
        status: 'pending',
        nextAttemptAt: new Date(Date.now() + 30_000),
      });
    }
    await db
      .update(eventOutbox)
      .set({ publishedAt: new Date() })
      .where(eq(eventOutbox.eventId, event.eventId));
  }
}

const client = new PGlite();
const statements: string[] = [];
const local = drizzle(client, {
  logger: {
    logQuery(query) {
      statements.push(query);
    },
  },
});
const db = local as unknown as Db;
beforeAll(async () => {
  const dir = resolve(import.meta.dirname, '../../../packages/database/drizzle');
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    await client.exec(readFileSync(resolve(dir, name), 'utf8'));
  }
}, 60_000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await client.exec('TRUNCATE event_outbox, webhook_subscription, webhook_delivery');
  statements.length = 0;
});
async function seed(events = 200, subscriptions = 1) {
  await local.insert(eventOutbox).values(
    Array.from({ length: events }, (_, i) => ({
      eventId: `e${i}`,
      organisationId: 'org_a',
      eventType: i % 2 ? 'call.ended' : 'call.started',
    })),
  );
  await local.insert(webhookSubscription).values([
    ...Array.from({ length: subscriptions }, (_, i) => ({
      id: `s${i}`,
      organisationId: 'org_a',
      endpoint: 'https://example.com/hook',
      secretRef: 'test',
      eventTypesJson: [],
    })),
    {
      id: 'ended',
      organisationId: 'org_a',
      endpoint: 'https://example.com/hook',
      secretRef: 'test',
      eventTypesJson: ['call.ended'],
    },
    {
      id: 'disabled',
      organisationId: 'org_a',
      endpoint: 'https://example.com/hook',
      secretRef: 'test',
      eventTypesJson: [],
      enabled: false,
    },
    {
      id: 'other',
      organisationId: 'org_b',
      endpoint: 'https://example.com/hook',
      secretRef: 'test',
      eventTypesJson: [],
    },
  ]);
}
async function snapshot() {
  const rows = await local.select().from(webhookDelivery);
  return rows
    .map(({ subscriptionId, organisationId, eventId, attempt, status }) => ({
      subscriptionId,
      organisationId,
      eventId,
      attempt,
      status,
    }))
    .sort((a, b) =>
      `${a.eventId}:${a.subscriptionId}`.localeCompare(`${b.eventId}:${b.subscriptionId}`),
    );
}
describe('batched outbox publication', () => {
  it('preserves delivery routing and measures fewer SQL statements against the old implementation', async () => {
    await seed();
    statements.length = 0;
    await legacyPublishOutbox(db);
    const before = statements.length;
    const expected = await snapshot();
    await client.exec('TRUNCATE webhook_delivery; UPDATE event_outbox SET published_at = NULL');
    statements.length = 0;
    await publishOutbox(db);
    // PGlite performs transaction control outside the Drizzle query logger.
    const after = statements.length + 2; // BEGIN and COMMIT.
    expect(await snapshot()).toEqual(expected);
    expect(expected).toHaveLength(300);
    expect(before).toBe(502);
    expect(after).toBe(7); // Includes BEGIN and COMMIT.
    console.log(
      `Outbox benchmark: ${before} -> ${after} SQL statements (${((1 - after / before) * 100).toFixed(2)}% reduction), identical ${expected.length} deliveries`,
    );
    expect((await local.select().from(eventOutbox)).every((e) => e.publishedAt)).toBe(true);
    const queued = await local.select().from(webhookDelivery);
    expect(
      queued.every(
        (d) => d.nextAttemptAt && Math.abs(d.nextAttemptAt.getTime() - Date.now() - 30_000) < 5000,
      ),
    ).toBe(true);
    await publishOutbox(db);
    expect(await snapshot()).toEqual(expected);
  });
  it('keeps idle checks at one SQL statement', async () => {
    await publishOutbox(db);
    expect(statements).toHaveLength(1);
  });
  it('does not duplicate deliveries when two publishers race for the same batch', async () => {
    await seed(2);
    await Promise.all([publishOutbox(db), publishOutbox(db)]);
    expect(await snapshot()).toHaveLength(3);
  });
  it('rolls back publication and deliveries on a failed write, then retries without losing events', async () => {
    await seed(2);
    await client.exec(
      "ALTER TABLE webhook_delivery ADD CONSTRAINT reject_batch CHECK (event_id <> 'e1')",
    );
    try {
      await expect(publishOutbox(db)).rejects.toThrow();
      expect(await snapshot()).toEqual([]);
      expect((await local.select().from(eventOutbox)).every((e) => e.publishedAt === null)).toBe(
        true,
      );
    } finally {
      await client.exec('ALTER TABLE webhook_delivery DROP CONSTRAINT reject_batch');
    }
    await publishOutbox(db);
    expect(await snapshot()).toHaveLength(3);
  });
  it('bounds each batch to 200 events and inserts larger delivery sets in chunks', async () => {
    await seed(201, 4);
    statements.length = 0;
    await publishOutbox(db);
    expect(
      await local.select().from(eventOutbox).where(isNull(eventOutbox.publishedAt)),
    ).toHaveLength(1);
    expect(statements.filter((q) => q.startsWith('insert into "webhook_delivery"'))).toHaveLength(
      2,
    );
    await publishOutbox(db);
    expect(
      await local.select().from(eventOutbox).where(isNull(eventOutbox.publishedAt)),
    ).toHaveLength(0);
    expect(await snapshot()).toHaveLength(904);
  });
  it('publishes events even when no subscription matches', async () => {
    await seed(2);
    await local.delete(webhookSubscription);
    await publishOutbox(db);
    expect(await snapshot()).toHaveLength(0);
    expect((await local.select().from(eventOutbox)).every((e) => e.publishedAt)).toBe(true);
  });
});
