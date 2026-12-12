import { z } from 'zod';
import { AgentBusiness } from './agent-setup.js';
import { AgentSpec } from './agent-spec.js';
import { AgentSpeech } from './speech.js';

export const FieldType = z.enum([
  'rating',
  'boolean',
  'single_choice',
  'multiple_choice',
  'number',
  'date',
  'short_text',
  'free_text',
  'callback_preference',
]);
export type FieldType = z.infer<typeof FieldType>;

export const ConfirmationPolicy = z.enum(['always', 'on_low_confidence', 'never']);
export type ConfirmationPolicy = z.infer<typeof ConfirmationPolicy>;

export const GoalField = z.object({
  id: z.string(),
  label: z.string(),
  type: FieldType,
  required: z.boolean().default(false),
  constraints: z.record(z.unknown()).optional(),
  confirmation: ConfirmationPolicy.default('on_low_confidence'),
  max_attempts: z.number().int().positive().default(2),
  options: z.array(z.string()).optional(),
});
export type GoalField = z.infer<typeof GoalField>;

export const GoalSchema = z.object({
  speech: AgentSpeech.optional(),
  agent_context: AgentBusiness.optional(),
  /** Present on v2 agents: the business-edited spec the runtime compiles into the system prompt. */
  agent_spec: AgentSpec.optional(),
  schema_version: z.literal(1),
  goal_type: z.string(),
  completion_rule: z
    .enum(['all_required_or_explicitly_skipped'])
    .default('all_required_or_explicitly_skipped'),
  max_turns: z.number().int().positive().default(18),
  max_duration_seconds: z.number().int().positive().default(300),
  fields: z.array(GoalField).min(1),
});
export type GoalSchema = z.infer<typeof GoalSchema>;

export const CUSTOMER_FEEDBACK_GOAL: GoalSchema = {
  schema_version: 1,
  goal_type: 'customer_feedback',
  completion_rule: 'all_required_or_explicitly_skipped',
  max_turns: 18,
  max_duration_seconds: 300,
  fields: [
    {
      id: 'satisfaction',
      label: 'Overall satisfaction',
      type: 'rating',
      required: true,
      constraints: { min: 1, max: 5 },
      confirmation: 'always',
      max_attempts: 2,
    },
    {
      id: 'issue_resolved',
      label: 'Was the issue resolved?',
      type: 'boolean',
      required: true,
      confirmation: 'on_low_confidence',
      max_attempts: 2,
    },
    {
      id: 'comment',
      label: 'Additional feedback',
      type: 'free_text',
      required: false,
      confirmation: 'never',
      max_attempts: 1,
    },
  ],
};

export const OPEN_CONVERSATION_GOAL: GoalSchema = {
  schema_version: 1,
  goal_type: 'open_conversation',
  completion_rule: 'all_required_or_explicitly_skipped',
  max_turns: 24,
  max_duration_seconds: 300,
  fields: [
    {
      id: 'notes',
      label: 'Conversation notes',
      type: 'free_text',
      required: false,
      confirmation: 'never',
      max_attempts: 1,
    },
  ],
};

export const SERVICE_FOLLOWUP_GOAL: GoalSchema = {
  schema_version: 1,
  goal_type: 'service_follow_up',
  completion_rule: 'all_required_or_explicitly_skipped',
  max_turns: 16,
  max_duration_seconds: 240,
  fields: [
    {
      id: 'issue_resolved',
      label: 'Was the issue resolved?',
      type: 'boolean',
      required: true,
      confirmation: 'always',
      max_attempts: 2,
    },
    {
      id: 'satisfaction',
      label: 'Satisfaction with the resolution',
      type: 'rating',
      required: true,
      constraints: { min: 1, max: 5 },
      confirmation: 'always',
      max_attempts: 2,
    },
    {
      id: 'callback_needed',
      label: 'Would you like a callback?',
      type: 'boolean',
      required: true,
      confirmation: 'on_low_confidence',
      max_attempts: 2,
    },
    {
      id: 'callback_preference',
      label: 'Preferred callback window',
      type: 'callback_preference',
      required: false,
      confirmation: 'never',
      max_attempts: 1,
    },
  ],
};
