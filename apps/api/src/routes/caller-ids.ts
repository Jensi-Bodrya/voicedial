import { type FastifyReply, type FastifyRequest } from 'fastify';
import { eq, and } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import { phoneNumber } from '@voice/database';
import { normalizeToE164, isValidE164 } from '@voice/domain';
import { allowsFakeProviders } from '../config.js';
import { telephonyProviderForDestination } from '../providers/factory.js';
import type { RouteContext } from '../create-app.js';
import { type Auth, mustAuth } from './shared.js';

export function registerCallerIdsRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { config, db } = ctx;
  app.get('/api/v1/phone-numbers', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    return {
      numbers: await db
        .select()
        .from(phoneNumber)
        .where(eq(phoneNumber.organisationId, auth.organisationId)),
    };
  });

  // Ops-only: attach an already-owned number to a workspace. Customers pick from available numbers instead.
  async function saveCallerId(req: FastifyRequest, reply: FastifyReply) {
    const b = req.body as {
      organisationId?: string;
      e164?: string;
      label?: string;
      provider?: string;
    };
    const auth = { organisationId: String(b.organisationId ?? '') };
    if (!auth.organisationId) return reply.code(400).send({ error: 'organisation_required' });
    const e164 = normalizeToE164(String(b.e164 ?? ''));
    if (!e164 || !isValidE164(e164)) return reply.code(400).send({ error: 'invalid_e164' });
    const provider = b.provider ?? telephonyProviderForDestination(config, e164);
    if (
      !['plivo', 'exotel', 'telnyx', 'fake'].includes(provider) ||
      (provider === 'fake' && !allowsFakeProviders(config))
    )
      return reply.code(400).send({ error: 'invalid_provider' });
    if (
      (['plivo', 'exotel'].includes(provider) && !e164.startsWith('+91')) ||
      (provider === 'telnyx' && e164.startsWith('+91'))
    )
      return reply.code(400).send({ error: 'caller_id_country_mismatch' });
    const existing = await db
      .select()
      .from(phoneNumber)
      .where(
        and(
          eq(phoneNumber.organisationId, auth.organisationId),
          eq(phoneNumber.provider, provider),
          ...(provider === 'plivo' ? [eq(phoneNumber.e164, e164)] : []),
        ),
      );
    const id = existing[0]?.id ?? createId('num');
    if (existing[0]) {
      await db
        .update(phoneNumber)
        .set({
          e164,
          provider,
          complianceStatus: 'approved',
          capabilitiesJson: {
            agentstream: provider === 'exotel',
            mediaStreaming: ['plivo', 'telnyx'].includes(provider),
          },
        })
        .where(eq(phoneNumber.id, existing[0].id));
      return { id: existing[0].id, e164 };
    }
    await db.insert(phoneNumber).values({
      id,
      organisationId: auth.organisationId,
      provider,
      e164,
      direction: 'outbound',
      complianceStatus: 'approved',
      capabilitiesJson: {
        agentstream: provider === 'exotel',
        mediaStreaming: ['plivo', 'telnyx'].includes(provider),
      },
    });
    return { id, e164 };
  }
  app.post('/api/v1/internal/caller-ids', saveCallerId);
  for (const path of ['/api/v1/phone-numbers', '/api/v1/caller-ids'])
    app.post(path, async (req, reply) => {
      mustAuth(req as FastifyRequest & { auth?: Auth });
      return reply.code(410).send({
        error:
          'Calling numbers are provided by VoiceDial. Choose one from the available numbers in Numbers & credits.',
      });
    });
}
