import { z } from 'zod';

export const TemplateKey = z.enum([
  'customer_feedback',
  'service_follow_up',
  'open_conversation',
  'candidate_screening',
  'ai_receptionist',
]);
export type TemplateKey = z.infer<typeof TemplateKey>;

export const LanguageProfileKey = z.enum(['en-US', 'en-CA', 'en-IN', 'hi-IN', 'hinglish-IN', 'gu-IN']);
export type LanguageProfileKey = z.infer<typeof LanguageProfileKey>;

export const LanguageProfileStatus = z.enum(['experimental', 'beta', 'GA']);
export type LanguageProfileStatus = z.infer<typeof LanguageProfileStatus>;

export const AgentStatus = z.enum(['DRAFT', 'TESTED', 'PUBLISHED', 'RETIRED']);
export type AgentStatus = z.infer<typeof AgentStatus>;

export const OnboardingStep = z.enum([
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
]);
export type OnboardingStep = z.infer<typeof OnboardingStep>;
