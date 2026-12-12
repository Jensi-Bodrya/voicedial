import { z } from 'zod';
import { AgentBusiness } from './agent-setup.js';
import { LanguageProfileKey } from './templates.js';

/** Business use cases a spec can describe; each maps onto an AgentBusiness use case for campaign gating. */
export const SpecUseCase = z.enum([
  'customer_feedback',
  'service_follow_up',
  'lead_qualification',
  'sales_outreach',
  'appointment_reminder',
  'cod_confirmation',
  'payment_reminder',
  'receptionist',
  'custom',
]);
export type SpecUseCase = z.infer<typeof SpecUseCase>;

export const OutcomeType = z.enum(['enum', 'boolean', 'number', 'text', 'date']);
export type OutcomeType = z.infer<typeof OutcomeType>;

const varKey = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{0,39}$/, 'Variable names use lowercase letters, digits and underscores.');

export const SpecOutcome = z.object({
  id: varKey,
  label: z.string().trim().min(2).max(160),
  type: OutcomeType,
  options: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
  required: z.boolean().default(false),
  /** Read the value back to the caller before treating it as captured. */
  confirm: z.boolean().default(false),
});
export type SpecOutcome = z.infer<typeof SpecOutcome>;

export const SpecVariable = z.object({
  key: varKey,
  label: z.string().trim().min(1).max(80),
  default: z.string().trim().max(200).optional(),
  required: z.boolean().default(false),
});
export type SpecVariable = z.infer<typeof SpecVariable>;

export const SuccessRule = z.object({
  outcome: varKey,
  op: z.enum(['equals', 'not_equals', 'in', 'is_set']),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
});
export type SuccessRule = z.infer<typeof SuccessRule>;

export const AgentSpec = z
  .object({
    spec_version: z.literal(2),
    use_case: SpecUseCase,
    business_name: z.string().trim().min(2, 'Enter the business name.').max(160),
    persona: z.object({
      name: z.string().trim().min(2, 'Give the agent a spoken name.').max(40),
      gender: z.enum(['female', 'male']),
      role: z.string().trim().min(3, 'Describe the agent’s role.').max(120),
      personality: z.string().trim().max(600).default(''),
    }),
    tone: z.string().trim().max(400).default(''),
    direction: z.enum(['outbound', 'inbound']),
    context: z.string().trim().min(10, 'Describe who the agent is talking to and why.').max(2000),
    goal: z.string().trim().min(10, 'Describe the one goal of the call.').max(600),
    done_when: z.string().trim().min(5, 'Say when the call is done.').max(400),
    steps: z.array(z.string().trim().min(5).max(400)).min(1, 'Add at least one step.').max(12),
    facts: z.string().trim().max(6000).default(''),
    unhappy_paths: z
      .object({
        busy: z.string().trim().max(400).default(''),
        not_interested: z.string().trim().max(400).default(''),
        wrong_person: z.string().trim().max(400).default(''),
        unknown_question: z.string().trim().max(400).default(''),
        custom: z.array(z.string().trim().min(5).max(400)).max(8).default([]),
      })
      .default({}),
    guardrails: z.array(z.string().trim().min(5).max(400)).max(12).default([]),
    greeting: z
      .record(LanguageProfileKey, z.string().trim().min(2).max(400))
      .refine((value) => Object.keys(value).length > 0, 'Write the opening line.'),
    outcomes: z.array(SpecOutcome).max(12).default([]),
    success_rule: SuccessRule.optional(),
    variables: z.array(SpecVariable).max(20).default([]),
    disclosure: z
      .object({
        mode: z.enum(['on_ask', 'upfront']).default('on_ask'),
        recording_notice: z.boolean().default(false),
      })
      .default({}),
    languages: z.object({
      start: LanguageProfileKey,
      allowed: z.array(LanguageProfileKey).min(1),
    }),
  })
  .superRefine((spec, ctx) => {
    if (!spec.languages.allowed.includes(spec.languages.start)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['languages', 'allowed'],
        message: 'The starting language must be one of the allowed languages.',
      });
    }
    if (!spec.greeting[spec.languages.start]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['greeting', spec.languages.start],
        message: 'Write the opening line for the starting language.',
      });
    }
    for (const [index, outcome] of spec.outcomes.entries()) {
      if (outcome.type === 'enum' && !outcome.options?.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['outcomes', index, 'options'],
          message: `Add the allowed values for “${outcome.label}”.`,
        });
      }
    }
    if (spec.success_rule && !spec.outcomes.some((o) => o.id === spec.success_rule?.outcome)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['success_rule', 'outcome'],
        message: 'The success rule must point at one of the outcomes.',
      });
    }
  });
export type AgentSpec = z.infer<typeof AgentSpec>;
export type AgentSpecInput = z.input<typeof AgentSpec>;

const BUSINESS_USE_CASE: Record<SpecUseCase, AgentBusiness['useCase']> = {
  customer_feedback: 'customer_feedback',
  service_follow_up: 'service_follow_up',
  lead_qualification: 'sales',
  sales_outreach: 'sales',
  appointment_reminder: 'custom',
  cod_confirmation: 'custom',
  payment_reminder: 'custom',
  receptionist: 'custom',
  custom: 'custom',
};

/**
 * The legacy business brief a spec implies. Campaign gates, call details and older readers
 * still look at `agent_context`, so v2 agents keep a valid one alongside the spec.
 */
export function businessFromSpec(spec: AgentSpec): AgentBusiness {
  const outcomes = spec.outcomes.map((o) => o.label).join('\n');
  return AgentBusiness.parse({
    businessName: spec.business_name,
    businessDetails: `About ${spec.business_name}: ${spec.facts || spec.persona.role}`.slice(0, 6000),
    audience: spec.context.slice(0, 2000),
    objective: spec.goal.slice(0, 2000),
    successCriteria: (outcomes ? `Capture:\n${outcomes}` : `Done when ${spec.done_when}`).slice(0, 2000),
    handoff: `When unsure: ${
      spec.unhappy_paths.unknown_question ||
      'say a team member will follow up, and record the request.'
    }`.slice(0, 2000),
    instructions: `Conversation steps: ${spec.steps.join('; ')}`.slice(0, 8000),
    useCase: BUSINESS_USE_CASE[spec.use_case],
  });
}
