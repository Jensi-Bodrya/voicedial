import { AgentSpec, AgentSpeech, businessFromSpec } from '@voice/contracts';
import { goalFromSpec } from '@voice/domain';

/** The agent's speech language is the call's starting language; keep the spec in step with it. */
function alignStartLanguage(raw: unknown, language: string): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const spec = raw as { languages?: { allowed?: unknown } };
  const allowed = Array.isArray(spec.languages?.allowed) ? (spec.languages.allowed as string[]) : [];
  return { ...spec, languages: { start: language, allowed: Array.from(new Set([language, ...allowed])) } };
}

export type SpecDraftResult =
  | { ok: true; spec: AgentSpec; draft: Record<string, unknown> }
  | { ok: false; errors: string[] };

/**
 * Everything a v2 draft stores, derived from the spec: the goal the runtime runs, plus the
 * v1 brief and identity that campaign gates and call pages still read.
 */
export function buildSpecDraft(rawSpec: unknown, rawSpeech: unknown): SpecDraftResult {
  const speech = AgentSpeech.safeParse(rawSpeech ?? {});
  if (!speech.success) return { ok: false, errors: speech.error.issues.map((issue) => issue.message) };
  const parsed = AgentSpec.safeParse(alignStartLanguage(rawSpec, speech.data.language));
  if (!parsed.success) {
    return { ok: false, errors: [...new Set(parsed.error.issues.map((issue) => issue.message))] };
  }
  const spec = parsed.data;
  return {
    ok: true,
    spec,
    draft: {
      speech: speech.data,
      identity: spec.persona.name,
      spec,
      business: businessFromSpec(spec),
      goal: goalFromSpec(spec, speech.data),
      maxDurationSeconds: 300,
      languages: spec.languages.allowed,
      disclosure: spec.disclosure,
    },
  };
}
