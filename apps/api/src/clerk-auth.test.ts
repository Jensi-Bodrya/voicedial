import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDb, membership, organisation, user } from '@voice/database';
import { buildApp } from './create-app.js';
import { tryCreateTestApp, type TestApp } from './test-app.js';

const mocked = vi.hoisted(() => ({ profiles: new Map<string, unknown>() }));
vi.mock('@clerk/backend', () => ({
  createClerkClient: () => ({
    authenticateRequest: async (request: Request) => {
      const id = request.headers.get('authorization')?.replace('Bearer ', '');
      return {
        isAuthenticated: Boolean(id && mocked.profiles.has(id)),
        toAuth: () => ({ userId: id }),
      };
    },
    users: { getUser: async (id: string) => mocked.profiles.get(id) },
  }),
}));

let base: TestApp | undefined;
let app: Awaited<ReturnType<typeof buildApp>>;
let database: ReturnType<typeof createDb>;
const prefix = randomUUID();
function profile(id: string, email: string, verified = true) {
  mocked.profiles.set(id, {
    firstName: 'Owner',
    primaryEmailAddressId: 'primary',
    emailAddresses: [
      {
        id: 'primary',
        emailAddress: email,
        verification: { status: verified ? 'verified' : `unverified-${prefix}` },
      },
    ],
  });
}
beforeAll(async () => {
  base = await tryCreateTestApp();
  if (!base) return;
  database = createDb(base.config.DATABASE_URL);
  app = await buildApp(
    {
      ...base.config,
      CLERK_SECRET_KEY: 'test-clerk-key',
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'test-publishable',
    },
    database.db,
  );
}, 60_000);
afterAll(async () => {
  await app?.close();
  await database?.client.end({ timeout: 5 });
  await base?.close();
});

describe('Clerk API authorization', () => {
  it('rejects forged identities and the legacy password path when Clerk is enabled', async ({
    skip,
  }) => {
    if (!base) skip();
    const denied = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { authorization: 'Bearer forged', 'x-user-id': 'owner' },
    });
    expect(denied.statusCode).toBe(401);
    const legacy = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@example.com', password: 'password' },
    });
    expect(legacy.statusCode).toBe(409);
  });

  it('does not provision users whose email is unverified', async ({ skip }) => {
    if (!base) skip();
    profile(`unverified-${prefix}`, `unverified-${prefix}@example.com`, false);
    const denied = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { authorization: `Bearer unverified-${prefix}` },
    });
    expect(denied.statusCode).toBe(401);
  });

  it('provisions exactly one workspace for concurrent first requests and denies another tenant', async ({
    skip,
  }) => {
    if (!base) skip();
    profile(`new-user-${prefix}`, `new-${prefix}@example.com`);
    const request = {
      method: 'GET' as const,
      url: '/api/v1/me',
      headers: { authorization: `Bearer new-user-${prefix}` },
    };
    const responses = await Promise.all([app.inject(request), app.inject(request)]);
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(responses[0]!.json().organisationId).toBe(responses[1]!.json().organisationId);
    const users = await database.db
      .select()
      .from(user)
      .where(eq(user.clerkUserId, `new-user-${prefix}`));
    expect(users).toHaveLength(1);
    const memberships = await database.db
      .select()
      .from(membership)
      .where(eq(membership.userId, users[0]!.id));
    expect(memberships).toHaveLength(1);
    const denied = await app.inject({
      ...request,
      headers: { ...request.headers, 'x-organisation-id': 'another-tenant' },
    });
    expect(denied.statusCode).toBe(401);
  });

  it('links verified existing email accounts without changing their role or workspace', async ({
    skip,
  }) => {
    if (!base) skip();
    const id = `existing-${prefix}`;
    const email = `existing-${prefix}@example.com`;
    await database.db
      .insert(user)
      .values({ id, email, name: 'Existing', passwordHash: 'legacy-hash' });
    await database.db.insert(organisation).values({ id, name: 'Existing workspace' });
    await database.db.insert(membership).values({ userId: id, organisationId: id, role: 'VIEWER' });
    profile(`existing-user-${prefix}`, email);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { authorization: `Bearer existing-user-${prefix}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ userId: id, organisationId: id, role: 'VIEWER' });
  });
});
