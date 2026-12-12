import { type FastifyRequest } from 'fastify';
import { eq, and } from 'drizzle-orm';
import { organisation, session, onboardingState, agent, knowledgeEntry } from '@voice/database';
import { visibleTemplates, SIMULATION_SCENARIOS } from '@voice/domain';
import { type GoalSchema } from '@voice/contracts';
import { isGuided } from '../guided-turn.js';
import { testCallVariables } from '../call-variables.js';
import { runSimulations } from '../simulator.js';
import {
  GenerateRequest,
  generateAgentSpec,
  previewSpec,
  templateCatalogue,
  upgradeLegacyDraft,
} from '../agent-builder.js';
import { probeLiveProviders } from '../provider-probe.js';
import { isLiveLlm } from '../providers/llm.js';
import type { RouteContext } from '../create-app.js';
import { type Auth, COOKIE, mustAuth } from './shared.js';

export function registerWorkspaceRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { config, db, guard, isPlatformAdmin } = ctx;
  app.post('/api/v1/provider-status/probe', async (req) => {
    mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageOrg');
    return probeLiveProviders(config);
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const sid = req.cookies[COOKIE];
    if (sid) await db.delete(session).where(eq(session.id, sid));
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/v1/me', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const auth = mustAuth(req);
    const [[org], [onb], platformAdmin] = await Promise.all([
      db.select().from(organisation).where(eq(organisation.id, auth.organisationId)),
      db
        .select()
        .from(onboardingState)
        .where(eq(onboardingState.organisationId, auth.organisationId)),
      isPlatformAdmin(auth).catch(() => false),
    ]);
    return {
      userId: auth.userId,
      email: auth.email,
      name: auth.name,
      organisationId: auth.organisationId,
      role: auth.role,
      organisation: org,
      onboarding: onb,
      platformAdmin,
    };
  });

  app.get('/api/v1/templates', async (req) => {
    mustAuth(req);
    return { templates: visibleTemplates(config.flags) };
  });

  app.get('/api/v1/agent-templates', async (req) => {
    mustAuth(req);
    return { templates: templateCatalogue() };
  });

  app.post('/api/v1/agents/generate', async (req, reply) => {
    mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'editAgents');
    const parsed = GenerateRequest.safeParse(req.body ?? {});
    if (!parsed.success) {
      const errors = parsed.error.issues.map((issue) => issue.message);
      return reply.code(400).send({ error: errors.join(' '), details: errors });
    }
    const result = await generateAgentSpec(config, parsed.data);
    return { ...result, lint: previewSpec(result.spec).lint };
  });

  app.post('/api/v1/agent-specs/preview', async (req, reply) => {
    mustAuth(req as FastifyRequest & { auth?: Auth });
    const body = (req.body ?? {}) as { spec?: unknown; variables?: Record<string, unknown> };
    if (!body.spec || typeof body.spec !== 'object')
      return reply.code(400).send({ error: 'spec_required' });
    return previewSpec(body.spec, testCallVariables(body.variables));
  });

  app.post('/api/v1/agents/:id/simulations', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'editAgents');
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { scenarioIds?: unknown; runs?: unknown };
    const [row] = await db
      .select()
      .from(agent)
      .where(and(eq(agent.id, id), eq(agent.organisationId, auth.organisationId)));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const goal = (row.currentDraftJson as { goal?: GoalSchema }).goal;
    if (!goal || !isGuided(goal)) {
      return reply
        .code(400)
        .send({ error: 'Switch this agent to the new editor to run simulated calls.' });
    }
    if (!isLiveLlm(config))
      return reply.code(503).send({ error: 'Simulated calls need a live language model.' });
    const knowledge = (
      await db
        .select()
        .from(knowledgeEntry)
        .where(
          and(
            eq(knowledgeEntry.agentId, id),
            eq(knowledgeEntry.organisationId, auth.organisationId),
          ),
        )
    )
      .filter((entry) => entry.status === 'approved')
      .map((entry) => ({
        title: entry.title,
        questionPatterns: entry.questionPatternsJson ?? [],
        approvedAnswer: entry.approvedAnswer,
        status: 'approved' as const,
      }));
    reply.hijack();
    reply.raw.statusCode = 200;
    reply.raw.setHeader('content-type', 'application/x-ndjson');
    reply.raw.setHeader('cache-control', 'no-store');
    reply.raw.setHeader('x-accel-buffering', 'no');
    const aborted = new AbortController();
    reply.raw.on('close', () => aborted.abort());
    const write = (event: Record<string, unknown>) => {
      if (!aborted.signal.aborted) reply.raw.write(`${JSON.stringify(event)}\n`);
    };
    try {
      const results = await runSimulations({
        config,
        schema: goal,
        knowledge,
        scenarioIds: Array.isArray(body.scenarioIds) ? body.scenarioIds.map(String) : undefined,
        runs: Number(body.runs ?? 1),
        signal: aborted.signal,
        onResult: (result) => write({ event: 'result', result }),
      });
      write({
        event: 'done',
        passed: results.filter((r) => r.passed).length,
        total: results.length,
      });
    } catch (error) {
      write({
        event: 'error',
        message: error instanceof Error ? error.message : 'simulation_failed',
      });
    } finally {
      reply.raw.end();
    }
  });

  app.get('/api/v1/simulation-scenarios', async (req) => {
    mustAuth(req as FastifyRequest & { auth?: Auth });
    return {
      scenarios: SIMULATION_SCENARIOS.map(({ id, title, expect }) => ({ id, title, expect })),
    };
  });

  app.post('/api/v1/agents/:id/upgrade-spec', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'editAgents');
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(agent)
      .where(and(eq(agent.id, id), eq(agent.organisationId, auth.organisationId)));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const spec = upgradeLegacyDraft(
      row.currentDraftJson as Parameters<typeof upgradeLegacyDraft>[0],
    );
    if (!spec)
      return reply
        .code(400)
        .send({ error: 'This agent already uses the new editor or has no saved brief.' });
    return { spec, lint: previewSpec(spec).lint };
  });
}
