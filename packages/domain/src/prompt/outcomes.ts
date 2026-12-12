import type { SuccessRule } from '@voice/contracts';

/** The field id the worker stores a v2 agent's goal result under. */
export const GOAL_ACHIEVED_FIELD = '_goal_achieved';

function same(a: unknown, b: unknown): boolean {
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

/**
 * Score a finished call against the agent's success rule. Returns undefined when the rule's
 * outcome was never captured, so "not reached" is distinguishable from "failed".
 */
export function evaluateSuccess(
  rule: SuccessRule | undefined,
  values: Record<string, unknown>,
): boolean | undefined {
  if (!rule) return undefined;
  const value = values[rule.outcome];
  const captured = value !== undefined && value !== null && value !== '';
  if (rule.op === 'is_set') return captured;
  if (!captured) return undefined;
  if (rule.op === 'equals') return same(value, rule.value);
  if (rule.op === 'not_equals') return !same(value, rule.value);
  const allowed = Array.isArray(rule.value) ? rule.value : [rule.value];
  return allowed.some((item) => same(value, item));
}
