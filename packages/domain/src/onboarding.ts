import type { OnboardingStep } from '@voice/contracts';

const ORDER: OnboardingStep[] = [
  'organisation',
  'role',
  'use_case',
  'purpose',
  'languages',
  'telephony',
  'first_agent',
  'sandbox',
  'checklist',
  'complete',
];

export function nextOnboardingStep(current: OnboardingStep): OnboardingStep {
  const i = ORDER.indexOf(current);
  return ORDER[Math.min(i + 1, ORDER.length - 1)]!;
}

export function onboardingBlockers(answers: Record<string, unknown>): string[] {
  const blockers: string[] = [];
  if (!answers.businessName) blockers.push('business_name');
  if (!answers.role) blockers.push('role');
  if (!answers.templateKey) blockers.push('template');
  if (answers.purpose === 'cold_promotion') blockers.push('unsupported_cold_promotion');
  if (!answers.languages || (answers.languages as string[]).length === 0) blockers.push('languages');
  return blockers;
}
