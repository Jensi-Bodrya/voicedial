import { type FastifyRequest } from 'fastify';
import { eq, and, desc, inArray, ne, getTableColumns } from 'drizzle-orm';
import { AgentBusiness, AgentSpeech, createId } from '@voice/contracts';
import {
  agent,
  agentVersion,
  languageProfile,
  languageProfileVersion,
  knowledgeEntry,
  campaign,
  callAttempt,
  providerSession,
} from '@voice/database';
import {
  agentDraftErrors,
  visibleTemplates,
  getTemplate,
  campaignContentHash,
} from '@voice/domain';
import { TemplateKey, type GoalSchema } from '@voice/contracts';
import { simulateSandboxConversation } from '../sandbox.js';
import { testCallVariables } from '../call-variables.js';
import { buildSpecDraft } from '../agent-spec-draft.js';
import { effectiveSpeech, speechSetupError } from '../speech.js';
import { parsePlaygroundVoicePath } from '../livekit-playground.js';
import { isPlaygroundLanguage, parsePlaygroundVoice } from '../playground.js';
import type { RouteContext } from '../create-app.js';
import { ARCHIVED, type Auth, FINISHED_CAMPAIGN, mustAuth } from './shared.js';

export function registerAgentsRoutes(app: RouteContext['app'], ctx: RouteContext) {
  const { audit, config, db, guard, startBrowserVoiceSession } = ctx;
  app.get('/api/v1/agents', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    // The list never shows the draft body, so leave the heavy JSON out.
    const { currentDraftJson: _draft, ...listColumns } = getTableColumns(agent);
    const [rows, latest] = await Promise.all([
      db
        .select(listColumns)
        .from(agent)
        .where(and(eq(agent.organisationId, auth.organisationId), ne(agent.status, ARCHIVED))),
      db
        .selectDistinctOn([agentVersion.agentId], {
          agentId: agentVersion.agentId,
          id: agentVersion.id,
        })
        .from(agentVersion)
        .where(eq(agentVersion.organisationId, auth.organisationId))
        .orderBy(agentVersion.agentId, desc(agentVersion.versionNo)),
    ]);
    const latestByAgent = new Map(latest.map((v) => [v.agentId, v.id]));
    return {
      agents: rows.map((row) => ({
        ...row,
        publishedVersionId: latestByAgent.get(row.id) ?? null,
      })),
    };
  });

  async function insertLanguageProfiles(agentId: string, organisationId: string) {
    await db.insert(languageProfile).values(
      (['en-IN', 'hi-IN', 'hinglish-IN', 'gu-IN'] as const).map((key) => ({
        id: createId('lpr'),
        agentId,
        organisationId,
        profileKey: key,
        draftConfigJson: {
          status: key === 'gu-IN' ? 'beta' : 'GA',
          stt: { provider: 'sarvam', model: 'saaras:v3-realtime' },
          tts: { provider: 'sarvam', model: 'bulbul:v3' },
          disclosureText:
            key === 'hi-IN'
              ? 'नमस्ते, मैं एक एआई सहायक हूँ। यह कॉल रिकॉर्ड हो सकती है। आप कभी भी रोकने के लिए कह सकते हैं।'
              : 'Hello, this is an AI assistant. This call may be recorded. You can ask me to stop at any time.',
        },
      })),
    );
  }

  app.post('/api/v1/agents', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'editAgents');
    const b = req.body as {
      name?: string;
      identity?: unknown;
      templateKey?: string;
      business?: unknown;
      speech?: unknown;
      spec?: unknown;
    };
    if (b.spec !== undefined) {
      if (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 160) {
        return reply.code(400).send({ error: 'Enter an agent name between 1 and 160 characters.' });
      }
      const built = buildSpecDraft(b.spec, b.speech);
      if (!built.ok)
        return reply.code(400).send({ error: built.errors.join(' '), details: built.errors });
      const id = createId('agt');
      await db.insert(agent).values({
        id,
        organisationId: auth.organisationId,
        name: b.name.trim(),
        templateKey: 'open_conversation',
        status: 'DRAFT',
        currentDraftJson: built.draft,
      });
      await insertLanguageProfiles(id, auth.organisationId);
      await audit(auth.organisationId, auth.userId, 'agent.create', 'agent', id);
      return { id };
    }
    const speech = AgentSpeech.safeParse(b.speech ?? {});
    if (!speech.success)
      return reply
        .code(400)
        .send({
          error: 'Choose a valid speech profile, language, voice, and speed.',
          details: speech.error.flatten(),
        });
    const business = AgentBusiness.safeParse(b.business);
    if (
      typeof b.name !== 'string' ||
      !b.name.trim() ||
      b.name.trim().length > 160 ||
      !business.success
    ) {
      return reply.code(400).send({
        error: 'Complete the agent name and business brief before creating an agent.',
        details: business.success ? [] : business.error.flatten(),
      });
    }
    const parsedKey = TemplateKey.safeParse(b.templateKey);
    if (!parsedKey.success) {
      return reply.code(400).send({ error: 'unsupported_template' });
    }
    const tmpl = getTemplate(parsedKey.data);
    if (!visibleTemplates(config.flags).some((template) => template.key === tmpl.key)) {
      return reply.code(400).send({ error: 'This agent type is not available.' });
    }
    if (tmpl.key !== 'open_conversation' && business.data.useCase !== tmpl.key) {
      return reply
        .code(400)
        .send({ error: 'The business brief must match the selected agent type.' });
    }
    if (b.identity !== undefined && (typeof b.identity !== 'string' || !b.identity.trim())) {
      return reply.code(400).send({ error: 'Enter the agent’s spoken name.' });
    }
    const id = createId('agt');
    const draft = {
      speech: speech.data,
      identity: typeof b.identity === 'string' ? b.identity : b.name.trim(),
      business: business.data,
      goal: {
        ...tmpl.defaultGoal,
        agent_context: business.data,
        speech: speech.data,
        ...(tmpl.key === 'open_conversation'
          ? {
              fields: business.data.successCriteria
                .split('\n')
                .map((label) => label.trim())
                .filter(Boolean)
                .slice(0, 12)
                .map((label, index) => ({
                  id: `result_${index + 1}`,
                  label,
                  type: 'free_text',
                  required: false,
                  confirmation: 'never',
                  max_attempts: 1,
                })),
            }
          : {}),
      },
      maxDurationSeconds: tmpl.defaultGoal.max_duration_seconds,
      languages: ['en-IN', 'hi-IN', 'hinglish-IN'],
      disclosure: { required: true, disableable: false },
    };
    await db.insert(agent).values({
      id,
      organisationId: auth.organisationId,
      name: b.name.trim(),
      templateKey: tmpl.key,
      status: 'DRAFT',
      currentDraftJson: draft,
    });
    await insertLanguageProfiles(id, auth.organisationId);
    await audit(auth.organisationId, auth.userId, 'agent.create', 'agent', id);
    return { id };
  });

  app.get('/api/v1/agents/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(agent)
      .where(
        and(
          eq(agent.id, id),
          eq(agent.organisationId, auth.organisationId),
          ne(agent.status, ARCHIVED),
        ),
      );
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const [profiles, versions, knowledge] = await Promise.all([
      db.select().from(languageProfile).where(eq(languageProfile.agentId, id)),
      db.select().from(agentVersion).where(eq(agentVersion.agentId, id)),
      db.select().from(knowledgeEntry).where(eq(knowledgeEntry.agentId, id)),
    ]);
    return { agent: row, profiles, versions, knowledge };
  });

  app.delete('/api/v1/agents/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'editAgents');
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(agent)
      .where(
        and(
          eq(agent.id, id),
          eq(agent.organisationId, auth.organisationId),
          ne(agent.status, ARCHIVED),
        ),
      );
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const versions = await db.select().from(agentVersion).where(eq(agentVersion.agentId, id));
    const uses = versions.length
      ? await db
          .select()
          .from(campaign)
          .where(
            and(
              eq(campaign.organisationId, auth.organisationId),
              inArray(
                campaign.agentVersionId,
                versions.map((v) => v.id),
              ),
            ),
          )
      : [];
    const open = uses.find((c) => !FINISHED_CAMPAIGN.includes(c.status));
    if (open)
      return reply
        .code(409)
        .send({
          error: `Campaign "${open.name}" uses this agent. Delete or cancel that campaign first.`,
        });
    // Past calls point at this agent's versions, so it is hidden rather than erased.
    await db.update(agent).set({ status: ARCHIVED, updatedAt: new Date() }).where(eq(agent.id, id));
    await audit(auth.organisationId, auth.userId, 'agent.delete', 'agent', id);
    return { id };
  });

  app.patch('/api/v1/agents/:id/draft', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'editAgents');
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(agent)
      .where(and(eq(agent.id, id), eq(agent.organisationId, auth.organisationId)));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const patch = req.body as Record<string, unknown>;
    if (
      patch.name !== undefined &&
      (typeof patch.name !== 'string' || !patch.name.trim() || patch.name.trim().length > 160)
    )
      return reply.code(400).send({ error: 'Enter an agent name between 1 and 160 characters.' });
    const { name: nextName, ...draftPatch } = patch;
    let draft = { ...(row.currentDraftJson as object), ...draftPatch } as Record<string, unknown>;
    if (draft.spec !== undefined) {
      const built = buildSpecDraft(draft.spec, draft.speech);
      if (!built.ok)
        return reply.code(400).send({ error: built.errors.join(' '), details: built.errors });
      draft = { ...draft, ...built.draft };
      await db
        .update(agent)
        .set({
          name: typeof nextName === 'string' ? nextName.trim() : row.name,
          currentDraftJson: draft,
          updatedAt: new Date(),
          status: 'DRAFT',
        })
        .where(eq(agent.id, id));
      return { id, draft };
    }
    const errors = agentDraftErrors(draft);
    if (errors.length) return reply.code(400).send({ error: errors.join(' '), details: errors });
    draft.business = AgentBusiness.parse(draft.business);
    draft.speech = AgentSpeech.parse(draft.speech ?? {});
    draft.goal = { ...(draft.goal as object), agent_context: draft.business, speech: draft.speech };
    if (row.templateKey === 'open_conversation') {
      const business = AgentBusiness.parse(draft.business);
      (draft.goal as Record<string, unknown>).fields = business.successCriteria
        .split('\n')
        .map((label) => label.trim())
        .filter(Boolean)
        .slice(0, 12)
        .map((label, index) => ({
          id: `result_${index + 1}`,
          label,
          type: 'free_text',
          required: false,
          confirmation: 'never',
          max_attempts: 1,
        }));
    }
    await db
      .update(agent)
      .set({
        name: typeof nextName === 'string' ? nextName.trim() : row.name,
        currentDraftJson: draft,
        updatedAt: new Date(),
        status: 'DRAFT',
      })
      .where(eq(agent.id, id));
    return { id, draft };
  });

  app.post('/api/v1/agents/:id/validate', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(agent)
      .where(and(eq(agent.id, id), eq(agent.organisationId, auth.organisationId)));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const errors = agentDraftErrors(row.currentDraftJson);
    if (!errors.length) {
      const speechError = await speechSetupError(
        config,
        (row.currentDraftJson as { speech?: unknown }).speech,
      );
      if (speechError) errors.push(speechError);
    }
    return { ok: errors.length === 0, errors };
  });

  app.post('/api/v1/agents/:id/publish', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'publishAgents');
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(agent)
      .where(and(eq(agent.id, id), eq(agent.organisationId, auth.organisationId)));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const errors = agentDraftErrors(row.currentDraftJson);
    if (errors.length) return reply.code(400).send({ error: errors.join(' '), details: errors });
    const speechError = await speechSetupError(
      config,
      (row.currentDraftJson as { speech?: unknown }).speech,
    );
    if (speechError) return reply.code(400).send({ error: speechError });
    const versions = await db.select().from(agentVersion).where(eq(agentVersion.agentId, id));
    const versionNo = versions.length + 1;
    const versionId = createId('agv');
    const draft = row.currentDraftJson as {
      identity: string;
      business: import('@voice/contracts').AgentBusiness;
      goal: GoalSchema;
    };
    const publishedGoal = {
      ...draft.goal,
      agent_context: draft.business,
      speech: effectiveSpeech(config, (row.currentDraftJson as { speech?: unknown }).speech),
    };
    const knowledge = await db
      .select()
      .from(knowledgeEntry)
      .where(
        and(eq(knowledgeEntry.agentId, id), eq(knowledgeEntry.organisationId, auth.organisationId)),
      );
    const approvedKnowledge = knowledge
      .filter((item) => item.status === 'approved')
      .map((item) => ({
        title: item.title,
        questionPatterns: item.questionPatternsJson ?? [],
        approvedAnswer: item.approvedAnswer,
        status: 'approved' as const,
      }));
    const contentHash = campaignContentHash({
      campaignId: id,
      agentVersionId: versionId,
      contactListId: '',
      phoneNumberId: '',
      schedule: {},
      retryPolicy: {},
      budget: {},
      purpose: {},
      disclosureText: 'required',
      audienceHash: JSON.stringify({ ...draft, goal: publishedGoal, approvedKnowledge }),
    });
    await db.insert(agentVersion).values({
      id: versionId,
      agentId: id,
      organisationId: auth.organisationId,
      versionNo,
      contentHash,
      goalSchemaJson: publishedGoal,
      policyJson: {
        disclosureRequired: publishedGoal.agent_spec
          ? publishedGoal.agent_spec.disclosure.mode === 'upfront'
          : true,
        ...(publishedGoal.agent_spec ? { disclosure: publishedGoal.agent_spec.disclosure } : {}),
        identity: draft.identity,
        business: draft.business,
        approvedKnowledge,
      },
      publishedBy: auth.userId,
    });
    const profiles = await db.select().from(languageProfile).where(eq(languageProfile.agentId, id));
    if (profiles.length) {
      await db.insert(languageProfileVersion).values(
        profiles.map((p) => ({
        id: createId('lpv'),
        languageProfileId: p.id,
        organisationId: auth.organisationId,
        versionNo,
        locale: p.profileKey,
        status: p.profileKey === 'gu-IN' ? 'beta' : 'GA',
        sttRouteJson: (p.draftConfigJson as { stt?: Record<string, unknown> }).stt ?? {},
        ttsRouteJson: (p.draftConfigJson as { tts?: Record<string, unknown> }).tts ?? {},
        promptExamplesJson: [],
        disclosureText:
          (p.draftConfigJson as { disclosureText?: string }).disclosureText ??
          'Hello, this is an AI assistant. This call may be recorded.',
        normalizationJson: {},
        contentHash: `${p.profileKey}:${versionNo}`,
        })),
      );
    }
    await db
      .update(agent)
      .set({ status: 'PUBLISHED', updatedAt: new Date() })
      .where(eq(agent.id, id));
    await audit(auth.organisationId, auth.userId, 'agent.publish', 'agent', id);
    return { versionId, versionNo, contentHash };
  });

  app.post('/api/v1/agents/:id/test-sessions', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(agent)
      .where(and(eq(agent.id, id), eq(agent.organisationId, auth.organisationId)));
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const body = req.body as { turns?: string[]; languageProfile?: string };
    const knowledge = await db.select().from(knowledgeEntry).where(eq(knowledgeEntry.agentId, id));
    const result = await simulateSandboxConversation({
      schema: (row.currentDraftJson as { goal: GoalSchema }).goal,
      callerTurns: body.turns ?? [
        'Yes I have a minute',
        'Four',
        'Yes',
        'No it was not resolved',
        'Packaging was damaged',
      ],
      languageProfileId: body.languageProfile ?? 'en-IN',
      knowledge: knowledge
        .filter((k) => k.status === 'approved' && k.organisationId === row.organisationId)
        .map((k) => ({
          title: k.title,
          questionPatterns: k.questionPatternsJson ?? [],
          approvedAnswer: k.approvedAnswer,
          status: 'approved' as const,
        })),
      config,
    });
    if (row.status === 'DRAFT') {
      await db.update(agent).set({ status: 'TESTED' }).where(eq(agent.id, id));
    }
    return result;
  });

  app.post('/api/v1/agents/:id/browser-sessions', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(agent)
      .where(and(eq(agent.id, id), eq(agent.organisationId, auth.organisationId)));
    if (!row) return reply.code(404).send({ error: 'not_found' });

    const body = req.body as {
      languageProfile?: string;
      voicePath?: string;
      voice?: string;
      variables?: Record<string, unknown>;
    };
    const language = body.languageProfile ?? 'en-IN';
    if (!isPlaygroundLanguage(language)) {
      return reply.code(400).send({ error: 'unsupported_language_profile' });
    }
    return startBrowserVoiceSession(req, reply, {
      agentRow: row,
      language,
      voicePath: parsePlaygroundVoicePath(body.voicePath),
      voice: parsePlaygroundVoice(body.voice),
      identity: `browser-${auth.userId}`,
      actorUserId: auth.userId,
      variables: testCallVariables(body.variables),
    });
  });

  app.delete('/api/v1/browser-sessions/:id', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    const [call] = await db
      .select()
      .from(callAttempt)
      .where(and(eq(callAttempt.id, id), eq(callAttempt.organisationId, auth.organisationId)));
    if (!call || call.direction !== 'BROWSER_TEST')
      return reply.code(404).send({ error: 'not_found' });
    await db
      .update(callAttempt)
      .set({ state: 'COMPLETED', endedAt: call.endedAt ?? new Date(), outcome: 'COMPLETED' })
      .where(eq(callAttempt.id, id));
    await db
      .update(providerSession)
      .set({ reconciliationState: 'closed' })
      .where(eq(providerSession.callId, id));
    return { ok: true };
  });

  app.get('/api/v1/agents/:id/knowledge', async (req) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    const { id } = req.params as { id: string };
    return {
      entries: await db
        .select()
        .from(knowledgeEntry)
        .where(
          and(
            eq(knowledgeEntry.agentId, id),
            eq(knowledgeEntry.organisationId, auth.organisationId),
          ),
        ),
    };
  });

  app.post('/api/v1/agents/:id/knowledge', async (req, reply) => {
    const auth = mustAuth(req as FastifyRequest & { auth?: Auth });
    guard(req, 'editAgents');
    const { id } = req.params as { id: string };
    const [ownedAgent] = await db
      .select()
      .from(agent)
      .where(and(eq(agent.id, id), eq(agent.organisationId, auth.organisationId)));
    if (!ownedAgent) return reply.code(404).send({ error: 'not_found' });
    const b = req.body as { title: string; questionPatterns: string[]; approvedAnswer: string };
    if (
      typeof b.title !== 'string' ||
      !b.title.trim() ||
      typeof b.approvedAnswer !== 'string' ||
      !b.approvedAnswer.trim() ||
      !Array.isArray(b.questionPatterns) ||
      !b.questionPatterns.every((pattern) => typeof pattern === 'string')
    )
      return reply
        .code(400)
        .send({ error: 'Enter a title, question patterns and an approved answer.' });
    const kid = createId('kno');
    await db.insert(knowledgeEntry).values({
      id: kid,
      organisationId: auth.organisationId,
      agentId: id,
      title: b.title,
      questionPatternsJson: b.questionPatterns,
      approvedAnswer: b.approvedAnswer,
      status: 'approved',
    });
    return { id: kid };
  });
}
