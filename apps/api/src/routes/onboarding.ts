import { type FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { organisation, onboardingState, agent, phoneNumber, campaign } from '@voice/database';
import {
  agentDraftErrors,
  visibleTemplates,
  nextOnboardingStep,
  onboardingBlockers,
} from '@voice/domain';
import { assertCountryChange, BillingError, WORKSPACE_COUNTRIES } from '../billing.js';
import type { RouteContext } from '../create-app.js';
import { type Auth, mustAuth } from './shared.js';

export function registerOnboardingRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { config, db, guard } = ctx;
  app.get('/api/v1/onboarding', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const [row] = await db
      .select()
      .from(onboardingState)
      .where(eq(onboardingState.organisationId, auth.organisationId));
    return row ?? { currentStep: 'organisation', answersJson: {} };
  });

  app.patch('/api/v1/onboarding', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const b = req.body as { answers?: Record<string, unknown>; completeStep?: boolean };
    const [row] = await db
      .select()
      .from(onboardingState)
      .where(eq(onboardingState.organisationId, auth.organisationId));
    const answers = { ...(row?.answersJson ?? {}), ...(b.answers ?? {}) };
    let step = (row?.currentStep ?? 'organisation') as Parameters<typeof nextOnboardingStep>[0];
    if (b.completeStep) {
      const fail = (error: string) => reply.code(400).send({ error });
      if (
        step === 'organisation' &&
        (typeof answers.businessName !== 'string' || answers.businessName.trim().length < 2)
      )
        return fail('Enter your business name.');
      if (step === 'role' && (typeof answers.role !== 'string' || !answers.role.trim()))
        return fail('Enter your role.');
      if (
        step === 'use_case' &&
        !visibleTemplates(config.flags).some((template) => template.key === answers.templateKey)
      )
        return fail('Choose an available call type.');
      if (step === 'purpose' && !['service', 'transactional'].includes(String(answers.purpose)))
        return fail('Choose a supported call purpose.');
      if (
        step === 'languages' &&
        (!Array.isArray(answers.languages) ||
          !answers.languages.length ||
          answers.languages.some(
            (language) => !['en-IN', 'hi-IN', 'hinglish-IN'].includes(language),
          ))
      )
        return fail('Choose a supported language.');
      if (step === 'telephony') {
        const numbers = await db
          .select()
          .from(phoneNumber)
          .where(eq(phoneNumber.organisationId, auth.organisationId));
        if (!numbers.some((number) => number.complianceStatus === 'approved'))
          return fail('Save an approved caller ID in Settings first.');
      }
      if (step === 'first_agent' || step === 'sandbox') {
        const agents = await db
          .select()
          .from(agent)
          .where(eq(agent.organisationId, auth.organisationId));
        if (
          !agents.some(
            (item) =>
              !agentDraftErrors(item.currentDraftJson).length &&
              (step !== 'sandbox' || ['TESTED', 'PUBLISHED'].includes(item.status)),
          )
        )
          return fail(
            step === 'sandbox'
              ? 'Run a rehearsal from your agent page first.'
              : 'Create an agent with a complete business brief first.',
          );
      }
      if (step === 'checklist') {
        const campaigns = await db
          .select()
          .from(campaign)
          .where(eq(campaign.organisationId, auth.organisationId));
        if (!campaigns.some((item) => ['RUNNING', 'COMPLETED'].includes(item.status)))
          return fail('Start a campaign first.');
      }
      if (step === 'organisation')
        await db
          .update(organisation)
          .set({ name: String(answers.businessName).trim(), updatedAt: new Date() })
          .where(eq(organisation.id, auth.organisationId));
    }
    if (b.completeStep) step = nextOnboardingStep(step);
    await db
      .insert(onboardingState)
      .values({
        organisationId: auth.organisationId,
        currentStep: step,
        selectedTemplate: (answers.templateKey as string) ?? null,
        answersJson: answers,
        completedAt: step === 'complete' ? new Date() : null,
      })
      .onConflictDoUpdate({
        target: onboardingState.organisationId,
        set: {
          currentStep: step,
          selectedTemplate: (answers.templateKey as string) ?? null,
          answersJson: answers,
          completedAt: step === 'complete' ? new Date() : null,
        },
      });
    return { currentStep: step, answersJson: answers, blockers: onboardingBlockers(answers) };
  });

  app.patch('/api/v1/organisations/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'manageOrg');
    const { id } = req.params as { id: string };
    if (id !== auth.organisationId) return reply.code(404).send({ error: 'not_found' });
    const b = req.body as { name?: string; timezone?: string; industry?: string; country?: string };
    if (b.country !== undefined) {
      if (!(WORKSPACE_COUNTRIES as readonly string[]).includes(b.country))
        return reply.code(400).send({ error: 'Choose India, United States or Canada.' });
      const [current] = await db.select().from(organisation).where(eq(organisation.id, id));
      try {
        await assertCountryChange(db, id, current?.country ?? 'IN', b.country);
      } catch (error) {
        if (!(error instanceof BillingError)) throw error;
        return reply.code(error.statusCode).send({ error: error.message });
      }
    }
    await db
      .update(organisation)
      .set({
        name: b.name ?? undefined,
        timezone: b.timezone ?? undefined,
        industry: b.industry ?? undefined,
        country: b.country ?? undefined,
        updatedAt: new Date(),
      })
      .where(eq(organisation.id, id));
    const [org] = await db.select().from(organisation).where(eq(organisation.id, id));
    return org;
  });
}
