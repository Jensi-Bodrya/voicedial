import { eq } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import { hashPassword, verifyPassword, newSessionId } from '@voice/auth';
import { organisation, user, session, membership, onboardingState } from '@voice/database';
import { countryForTimezone } from '../billing.js';
import type { RouteContext } from '../create-app.js';
import { COOKIE } from './shared.js';

export function registerAuthRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { clerkAuth, config, db } = ctx;
  app.post('/api/v1/auth/register', async (req, reply) => {
    if (clerkAuth) return reply.code(409).send({ error: 'use_clerk_sign_in' });
    const b = req.body as {
      email: string;
      password: string;
      name: string;
      organisationName: string;
    };
    if (!b?.email || !b.password || !b.name) return reply.code(400).send({ error: 'invalid' });
    const userId = createId('usr');
    const orgId = createId('org');
    await db.insert(user).values({
      id: userId,
      email: b.email.toLowerCase(),
      name: b.name,
      passwordHash: hashPassword(b.password),
    });
    await db.insert(organisation).values({
      id: orgId,
      name: b.organisationName || `${b.name}'s org`,
      country: countryForTimezone(req.headers['x-timezone']),
    });
    await db.insert(membership).values({ organisationId: orgId, userId, role: 'OWNER' });
    await db
      .insert(onboardingState)
      .values({ organisationId: orgId, currentStep: 'organisation', answersJson: {} });
    const sid = newSessionId();
    await db.insert(session).values({
      id: sid,
      userId,
      expiresAt: new Date(Date.now() + 7 * 86400_000),
    });
    reply.setCookie(COOKIE, sid, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: config.APP_ENV !== 'local',
    });
    return { userId, organisationId: orgId };
  });

  app.post('/api/v1/auth/login', async (req, reply) => {
    if (clerkAuth) return reply.code(409).send({ error: 'use_clerk_sign_in' });
    const b = req.body as { email: string; password: string };
    const [u] = await db.select().from(user).where(eq(user.email, b.email.toLowerCase()));
    if (!u || !verifyPassword(b.password, u.passwordHash)) {
      return reply.code(401).send({ error: 'invalid_credentials' });
    }
    const sid = newSessionId();
    await db
      .insert(session)
      .values({ id: sid, userId: u.id, expiresAt: new Date(Date.now() + 7 * 86400_000) });
    reply.setCookie(COOKIE, sid, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: config.APP_ENV !== 'local',
    });
    const [mem] = await db.select().from(membership).where(eq(membership.userId, u.id));
    return { userId: u.id, organisationId: mem?.organisationId, role: mem?.role };
  });
}
