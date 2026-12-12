import {
  CUSTOMER_FEEDBACK_GOAL,
  OPEN_CONVERSATION_GOAL,
  SERVICE_FOLLOWUP_GOAL,
  type GoalSchema,
  type TemplateKey,
} from '@voice/contracts';

export interface UseCaseTemplate {
  key: TemplateKey;
  version: number;
  name: string;
  status: 'ga' | 'flagged';
  featureFlag?: string;
  primaryUser: string;
  direction: 'outbound' | 'inbound';
  defaultGoal: GoalSchema;
  contactsLabel: string;
  dashboard: {
    firstViewMetrics: string[];
    primaryActions: string[];
    guardrail: string;
  };
  terminology: Record<string, string>;
}

export const USE_CASE_TEMPLATES: UseCaseTemplate[] = [
  {
    key: 'customer_feedback',
    version: 1,
    name: 'Customer feedback',
    status: 'ga',
    primaryUser: 'CMO / CX lead',
    direction: 'outbound',
    defaultGoal: CUSTOMER_FEEDBACK_GOAL,
    contactsLabel: 'Contacts',
    dashboard: {
      firstViewMetrics: [
        'reach_rate',
        'trustworthy_completion',
        'rating_distribution',
        'top_topics',
        'early_hangups',
        'cost_per_result',
      ],
      primaryActions: ['launch_campaign', 'compare_languages', 'review_negative_themes'],
      guardrail: 'Do not present sentiment as objective truth without sample/evidence',
    },
    terminology: { contacts: 'Contacts', campaigns: 'Campaigns' },
  },
  {
    key: 'service_follow_up',
    version: 1,
    name: 'Service follow-up',
    status: 'ga',
    primaryUser: 'Customer success',
    direction: 'outbound',
    defaultGoal: SERVICE_FOLLOWUP_GOAL,
    contactsLabel: 'Contacts',
    dashboard: {
      firstViewMetrics: [
        'resolution_confirmation',
        'callback_requests',
        'unresolved_issues',
        'objections',
        'opt_outs',
      ],
      primaryActions: ['prioritize_callbacks', 'export_followups', 'inspect_failures'],
      guardrail: 'Do not turn a service campaign into an unapproved promotion',
    },
    terminology: { contacts: 'Contacts', campaigns: 'Follow-ups' },
  },
  {
    key: 'open_conversation',
    version: 1,
    name: 'Open conversation',
    status: 'ga',
    primaryUser: 'Anyone testing a live voice agent',
    direction: 'inbound',
    defaultGoal: OPEN_CONVERSATION_GOAL,
    contactsLabel: 'Callers',
    dashboard: {
      firstViewMetrics: ['talk_time', 'turns', 'opt_outs', 'early_hangups'],
      primaryActions: ['start_voice_session', 'review_transcript'],
      guardrail: 'This agent talks freely with the live LLM and does not fill a survey',
    },
    terminology: { contacts: 'Callers', campaigns: 'Sessions' },
  },
  {
    key: 'candidate_screening',
    version: 1,
    name: 'Candidate screening',
    status: 'flagged',
    featureFlag: 'FEATURE_HR_TEMPLATE',
    primaryUser: 'HR / recruiter',
    direction: 'outbound',
    defaultGoal: {
      schema_version: 1,
      goal_type: 'candidate_screening',
      completion_rule: 'all_required_or_explicitly_skipped',
      max_turns: 20,
      max_duration_seconds: 360,
      fields: [
        {
          id: 'availability',
          label: 'Availability to join',
          type: 'short_text',
          required: true,
          confirmation: 'on_low_confidence',
          max_attempts: 2,
        },
        {
          id: 'years_experience',
          label: 'Years of experience',
          type: 'number',
          required: true,
          confirmation: 'always',
          max_attempts: 2,
        },
        {
          id: 'interview_interest',
          label: 'Interested in interview',
          type: 'boolean',
          required: true,
          confirmation: 'on_low_confidence',
          max_attempts: 2,
        },
      ],
    },
    contactsLabel: 'Candidates',
    dashboard: {
      firstViewMetrics: [
        'candidate_coverage',
        'completion',
        'availability',
        'experience_fields',
        'interview_queue',
      ],
      primaryActions: ['review_responses', 'correct_fields', 'schedule_human_followup'],
      guardrail: 'No automatic rejection, ranking, or hiring decision in the MVP',
    },
    terminology: { contacts: 'Candidates', campaigns: 'Screening runs' },
  },
  {
    key: 'ai_receptionist',
    version: 1,
    name: 'AI receptionist',
    status: 'flagged',
    featureFlag: 'FEATURE_INBOUND_RECEPTIONIST',
    primaryUser: 'Office / operations',
    direction: 'inbound',
    defaultGoal: {
      schema_version: 1,
      goal_type: 'ai_receptionist',
      completion_rule: 'all_required_or_explicitly_skipped',
      max_turns: 14,
      max_duration_seconds: 240,
      fields: [
        {
          id: 'intent',
          label: 'Caller intent',
          type: 'short_text',
          required: true,
          confirmation: 'never',
          max_attempts: 2,
        },
        {
          id: 'callback_number',
          label: 'Callback number',
          type: 'short_text',
          required: false,
          confirmation: 'always',
          max_attempts: 2,
        },
      ],
    },
    contactsLabel: 'Callers',
    dashboard: {
      firstViewMetrics: [
        'inbound_volume',
        'intent_distribution',
        'answered_faqs',
        'callback_requests',
        'knowledge_gaps',
      ],
      primaryActions: ['review_missed_intents', 'update_faq', 'process_callbacks'],
      guardrail: 'Unknown or sensitive questions must become a callback, not an invented answer',
    },
    terminology: { contacts: 'Callers', campaigns: 'Numbers' },
  },
];

export function getTemplate(key: TemplateKey): UseCaseTemplate {
  const t = USE_CASE_TEMPLATES.find((x) => x.key === key);
  if (!t) throw new Error(`Unknown template ${key}`);
  return t;
}

export function visibleTemplates(flags: Record<string, boolean>): UseCaseTemplate[] {
  return USE_CASE_TEMPLATES.filter((t) => t.status === 'ga' || (t.featureFlag && flags[t.featureFlag]));
}
