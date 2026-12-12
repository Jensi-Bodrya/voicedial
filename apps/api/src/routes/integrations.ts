import { type FastifyRequest } from 'fastify';
import { eq, and } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import {
  callbackRequest,
  exportJob,
  webhookSubscription,
  webhookDelivery,
  pilotObservation,
} from '@voice/database';
import { signWebhook } from '@voice/domain';
import type { RouteContext } from '../create-app.js';
import { type Auth, mustAuth } from './shared.js';

export function registerIntegrationsRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { db, guard } = ctx;
  app.post('/api/v1/exports', async (req, reply) => {
    mustAuth(req);
    return reply
      .code(501)
      .send({
        error:
          'CSV export generation is not implemented. Call records are available in the console.',
      });
  });

  app.get('/api/v1/exports/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(exportJob)
      .where(and(eq(exportJob.id, id), eq(exportJob.organisationId, auth.organisationId)));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return row;
  });

  app.post('/api/v1/webhook-subscriptions', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageIntegrations');
    const b = req.body as { endpoint: string; eventTypes: string[] };
    const id = createId('whs');
    await db.insert(webhookSubscription).values({
      id,
      organisationId: auth.organisationId,
      endpoint: b.endpoint,
      secretRef: createId('whsec'),
      eventTypesJson: b.eventTypes,
      enabled: true,
    });
    return { id };
  });

  app.get('/api/v1/webhook-subscriptions', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    return {
      subscriptions: await db
        .select()
        .from(webhookSubscription)
        .where(eq(webhookSubscription.organisationId, auth.organisationId)),
    };
  });

  app.post('/api/v1/webhook-subscriptions/:id/test', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [sub] = await db
      .select()
      .from(webhookSubscription)
      .where(
        and(
          eq(webhookSubscription.id, id),
          eq(webhookSubscription.organisationId, auth.organisationId),
        ),
      );
    if (!sub) return reply.code(404).send({ error: 'not_found' });
    const body = JSON.stringify({ event_type: 'campaign.started', test: true });
    const ts = String(Date.now());
    const sig = signWebhook(sub?.secretRef ?? 'test', ts, body);
    return { signature: sig, timestamp: ts, payload: JSON.parse(body), delivered: false };
  });

  app.get('/api/v1/webhook-deliveries', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    return {
      deliveries: await db
        .select()
        .from(webhookDelivery)
        .where(eq(webhookDelivery.organisationId, auth.organisationId)),
    };
  });

  app.get('/api/v1/callback-requests', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    return {
      requests: await db
        .select()
        .from(callbackRequest)
        .where(eq(callbackRequest.organisationId, auth.organisationId)),
    };
  });

  app.patch('/api/v1/callback-requests/:id', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const b = req.body as { status?: string; notes?: string };
    await db
      .update(callbackRequest)
      .set({ status: b.status ?? 'open', resolutionNotes: b.notes })
      .where(
        and(eq(callbackRequest.id, id), eq(callbackRequest.organisationId, auth.organisationId)),
      );
    return { ok: true };
  });

  app.get('/api/v1/pilot-observations', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    return {
      observations: await db
        .select()
        .from(pilotObservation)
        .where(eq(pilotObservation.organisationId, auth.organisationId)),
    };
  });
}
