import { AgentBusiness, AgentSpeech, AgentSpec, GoalSchema } from '@voice/contracts';

export function agentDraftErrors(value: unknown): string[] {
  const draft = (value ?? {}) as {
    identity?: string;
    business?: unknown;
    spec?: unknown;
    goal?: unknown;
    speech?: unknown;
    disclosure?: { required?: boolean; disableable?: boolean; mode?: string };
  };
  const errors: string[] = [];
  if (draft.spec !== undefined) {
    // v2 drafts: the spec carries the persona name and every brief detail.
    const spec = AgentSpec.safeParse(draft.spec);
    if (!spec.success) errors.push(...spec.error.issues.map((issue) => issue.message));
  } else {
    if (typeof draft.identity !== 'string' || !draft.identity.trim())
      errors.push('Enter the agent’s spoken name.');
    const business = AgentBusiness.safeParse(draft.business);
    if (!business.success) errors.push(...business.error.issues.map((issue) => issue.message));
    if (!draft.disclosure?.required || draft.disclosure.disableable !== false)
      errors.push('AI disclosure must stay on.');
  }
  if (!GoalSchema.safeParse(draft.goal).success)
    errors.push('Configure valid questions and result fields.');
  const speech = AgentSpeech.safeParse(draft.speech ?? {});
  if (!speech.success) errors.push(...speech.error.issues.map((issue) => issue.message));
  return [...new Set(errors)];
}
