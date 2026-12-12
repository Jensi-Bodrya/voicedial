import { createClerkClient } from '@clerk/backend';
import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { createId, type Role } from '@voice/contracts';
import {
  creditAccount,
  creditLedger,
  membership,
  onboardingState,
  organisation,
  user,
  type Db,
} from '@voice/database';
import { CREDIT_UNITS } from './call-credits.js';
import { countryForTimezone } from './billing.js';
import type { Config } from './config.js';
import { TtlCache } from './call-context.js';

export function createClerkAuth(config: Config, db: Db) {
  if (!config.CLERK_SECRET_KEY) return null;
  const client = createClerkClient({
    secretKey: config.CLERK_SECRET_KEY,
    publishableKey: config.CLERK_PUBLISHABLE_KEY || config.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
    ...(config.CLERK_JWT_KEY ? { jwtKey: config.CLERK_JWT_KEY } : {}),
  });
  const authorizedParties = [config.APP_BASE_URL, ...(process.env.CORS_ORIGINS ?? '').split(',')]
    .map((value) => value.trim())
    .filter(Boolean);

  async function verifiedEmail(clerkUserId: string) {
    const profile = await client.users.getUser(clerkUserId);
    const primary = profile.emailAddresses.find(
      (email) => email.id === profile.primaryEmailAddressId,
    );
    const email =
      primary?.verification?.status === 'verified'
        ? primary.emailAddress.trim().toLowerCase()
        : null;
    return { profile, email };
  }

  const linkedUsers = new TtlCache<typeof user.$inferSelect>(5 * 60_000);

  async function authenticate(req: FastifyRequest) {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(',') : value);
    }
    const state = await client.authenticateRequest(
      new Request(new URL(req.url, config.APP_BASE_URL), { headers }),
      { authorizedParties },
    );
    if (!state.isAuthenticated) return null;
    const { userId: clerkUserId } = state.toAuth();
    if (!clerkUserId) return null;
    // The Clerk id → local user link never changes once made, so a warm instance skips that query.
    // Memberships are read fresh every time, so a removed member loses access at once.
    let local = linkedUsers.get(clerkUserId);
    if (!local) [local] = await db.select().from(user).where(eq(user.clerkUserId, clerkUserId));
    if (!local) {
      const { profile, email } = await verifiedEmail(clerkUserId);
      if (!email) return null;
      local = await db.transaction(async (tx) => {
        // Concurrent first requests must reuse one identity and one workspace.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${email}))`);
        const [existing] = await tx.select().from(user).where(eq(user.email, email));
        if (existing) {
          if (existing.clerkUserId && existing.clerkUserId !== clerkUserId) return undefined;
          const [linked] = await tx
            .update(user)
            .set({ clerkUserId })
            .where(eq(user.id, existing.id))
            .returning();
          return linked;
        }
        const name =
          [profile.firstName, profile.lastName].filter(Boolean).join(' ') || email.split('@')[0]!;
        const userId = createId('usr');
        const orgId = createId('org');
        const [created] = await tx
          .insert(user)
          .values({
            id: userId,
            email,
            name,
            clerkUserId,
            // Clerk-only accounts cannot authenticate via the legacy password endpoint.
            passwordHash: `clerk:${randomBytes(32).toString('hex')}`,
          })
          .returning();
        await tx.insert(organisation).values({
          id: orgId,
          name: `${name}'s workspace`,
          country: countryForTimezone(req.headers['x-timezone']),
        });
        await tx.insert(membership).values({ organisationId: orgId, userId, role: 'OWNER' });
        await tx
          .insert(onboardingState)
          .values({ organisationId: orgId, currentStep: 'organisation', answersJson: {} });
        if (config.SIGNUP_TRIAL_CREDITS > 0) {
          const units = config.SIGNUP_TRIAL_CREDITS * CREDIT_UNITS;
          await tx.insert(creditAccount).values({ organisationId: orgId, balanceUnits: units });
          await tx.insert(creditLedger).values({
            id: createId('cl'),
            organisationId: orgId,
            amountUnits: units,
            reference: `grant:trial:${orgId}`,
          });
        }
        return created;
      });
    }
    if (!local) return null;
    linkedUsers.set(clerkUserId, local);
    const memberships = await db
      .select()
      .from(membership)
      .where(and(eq(membership.userId, local.id), eq(membership.status, 'active')));
    const requestedOrg = req.headers['x-organisation-id'];
    const selected = requestedOrg
      ? memberships.find((row) => row.organisationId === requestedOrg)
      : memberships[0];
    if (!selected) return null;
    return {
      userId: local.id,
      email: local.email,
      name: local.name,
      organisationId: selected.organisationId,
      role: selected.role as Role,
      clerkUserId,
    };
  }

  return { authenticate, verifiedEmail };
}
