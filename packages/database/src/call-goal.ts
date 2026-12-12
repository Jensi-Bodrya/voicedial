import { eq } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { agentVersion, providerSession } from './schema.js';

type AnyPgDb = PgDatabase<PgQueryResultHKT, any, any>;

/**
 * The goal schema a call actually runs: the published agent version, else the draft goal the
 * playground/sandbox session was started with. Returns undefined when neither exists so each
 * caller keeps its own fallback. `variables` are the per-call values (contact name, CSV columns)
 * stored on the session when the call was created.
 */
export async function loadCallGoal(
  db: AnyPgDb,
  call: { id: string; agentVersionId: string | null },
): Promise<{
  goal: Record<string, unknown> | undefined;
  agentId: string | undefined;
  variables: Record<string, unknown>;
  version?: typeof agentVersion.$inferSelect;
}> {
  const [session] = await db.select().from(providerSession).where(eq(providerSession.callId, call.id));
  const raw = (session?.rawConfigJson ?? {}) as {
    goal?: Record<string, unknown>;
    agentId?: string;
    variables?: Record<string, unknown>;
  };
  const variables = raw.variables ?? {};
  if (call.agentVersionId) {
    const [version] = await db.select().from(agentVersion).where(eq(agentVersion.id, call.agentVersionId));
    if (version) return { goal: version.goalSchemaJson, agentId: version.agentId, variables, version };
  }
  return { goal: raw.goal, agentId: raw.agentId, variables };
}
