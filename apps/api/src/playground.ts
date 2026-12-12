import { eq } from 'drizzle-orm';
import { agent, organisation, type Db } from '@voice/database';
import { getTemplate } from '@voice/domain';
import { AgentSpeech } from '@voice/contracts';
import type { Config } from './config.js';
import { playgroundVoicePaths } from './livekit-playground.js';

export const PLAYGROUND_ORG_ID = 'org_playground0001';
export const PLAYGROUND_AGENT_ID = 'agt_playgroundopen1';

export const PLAYGROUND_VOICES = [
  { id: 'rehan', label: 'Rehan' },
  { id: 'simran', label: 'Simran' },
] as const;

export type PlaygroundVoice = (typeof PLAYGROUND_VOICES)[number]['id'];

export const DEFAULT_PLAYGROUND_VOICE: PlaygroundVoice = 'rehan';
export const PLAYGROUND_TTS_PACE = 1.15;
export const PLAYGROUND_LANGUAGES = new Set(['en-US', 'en-CA', 'hinglish-IN', 'hi-IN', 'en-IN', 'gu-IN']);

export type PlaygroundAgent = {
  id: string;
  name: string;
  status: string;
  templateKey: string | null;
  speech?: AgentSpeech;
};

export function parsePlaygroundVoice(value: unknown): PlaygroundVoice {
  return value === 'simran' ? 'simran' : 'rehan';
}

export function isPlaygroundLanguage(value: string): boolean {
  return PLAYGROUND_LANGUAGES.has(value);
}

export function playgroundVoiceCatalog(config: Config) {
  const paths = playgroundVoicePaths(config);
  return {
    defaultPath: paths.defaultPath,
    defaultVoice: DEFAULT_PLAYGROUND_VOICE,
    pace: PLAYGROUND_TTS_PACE,
    voices: PLAYGROUND_VOICES.map((voice) => ({ id: voice.id, label: voice.label })),
    paths: paths.paths,
  };
}

export function toPlaygroundAgent(row: {
  id: string;
  name: string;
  status: string;
  templateKey: string | null;
  currentDraftJson?: Record<string, unknown>;
  speech?: AgentSpeech;
}): PlaygroundAgent {
  const speech = AgentSpeech.safeParse(row.currentDraftJson?.speech ?? row.speech ?? {});
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    templateKey: row.templateKey,
    ...(speech.success && speech.data.stack !== 'workspace' ? { speech: speech.data } : {}),
  };
}

export async function ensurePlaygroundOpenAgent(db: Db): Promise<PlaygroundAgent> {
  await db
    .insert(organisation)
    .values({
      id: PLAYGROUND_ORG_ID,
      name: 'VoiceDial Playground',
      industry: 'playground',
      timezone: 'Asia/Kolkata',
      country: 'IN',
    })
    .onConflictDoNothing();

  const tmpl = getTemplate('open_conversation');
  await db
    .insert(agent)
    .values({
      id: PLAYGROUND_AGENT_ID,
      organisationId: PLAYGROUND_ORG_ID,
      name: 'Open conversation',
      templateKey: tmpl.key,
      status: 'TESTED',
      currentDraftJson: {
        identity: 'VoiceDial voice',
        goal: tmpl.defaultGoal,
        maxDurationSeconds: tmpl.defaultGoal.max_duration_seconds,
        languages: ['en-IN', 'hi-IN', 'hinglish-IN'],
        disclosure: { required: true, disableable: false },
      },
    })
    .onConflictDoNothing();

  const [row] = await db.select().from(agent).where(eq(agent.id, PLAYGROUND_AGENT_ID));
  if (!row) throw new Error('playground_agent_missing');
  return toPlaygroundAgent(row);
}

export function mergePlaygroundAgents(
  publicAgent: PlaygroundAgent,
  organisationAgents: PlaygroundAgent[],
): PlaygroundAgent[] {
  if (organisationAgents.some((item) => item.templateKey === 'open_conversation')) {
    return organisationAgents.map(toPlaygroundAgent);
  }
  return [publicAgent, ...organisationAgents.map(toPlaygroundAgent)];
}
