import { z } from 'zod';

export const EventEnvelope = z.object({
  event_id: z.string(),
  event_type: z.string(),
  schema_version: z.literal(1),
  organisation_id: z.string(),
  campaign_id: z.string().nullable().optional(),
  campaign_contact_id: z.string().nullable().optional(),
  call_id: z.string().nullable().optional(),
  sequence_no: z.number().int().nonnegative(),
  occurred_at: z.string(),
  received_at: z.string(),
  producer: z.string(),
  provider_event_id: z.string().nullable(),
  idempotency_key: z.string(),
  trace_id: z.string(),
  payload: z.record(z.unknown()).default({}),
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;

export const CUSTOMER_WEBHOOK_EVENTS = [
  'call.started',
  'call.answered',
  'call.completed',
  'call.failed',
  'call.analyzed',
  'call.reviewed',
  'contact.opted_out',
  'campaign.started',
  'campaign.paused',
  'campaign.completed',
] as const;

export const JOB_TYPES = [
  'campaign.schedule_tick',
  'campaign.reserve_attempts',
  'call.reconcile_provider_state',
  'recording.fetch',
  'recording.redact',
  'transcript.finalize',
  'feedback.extract',
  'quality.score',
  'review.create',
  'usage.reconcile',
  'webhook.deliver',
  'export.generate',
  'fallback_clip.generate',
  'evaluation.run',
  'retention.delete',
] as const;
export type JobType = (typeof JOB_TYPES)[number];
