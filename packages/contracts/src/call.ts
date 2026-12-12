import { z } from 'zod';

export const CallAttemptState = z.enum([
  'RESERVED',
  'REQUESTED',
  'INITIATED',
  'RINGING',
  'ANSWERED',
  'IN_PROGRESS',
  'ENDING',
  'COMPLETED',
  'FAILED',
  'BUSY',
  'NO_ANSWER',
  'CANCELLED',
]);
export type CallAttemptState = z.infer<typeof CallAttemptState>;

export const TERMINAL_CALL_STATES: CallAttemptState[] = [
  'COMPLETED',
  'FAILED',
  'BUSY',
  'NO_ANSWER',
  'CANCELLED',
];

export const CallDirection = z.enum(['OUTBOUND', 'INBOUND']);
export type CallDirection = z.infer<typeof CallDirection>;

export const FeedbackResultStatus = z.enum([
  'PENDING',
  'PARTIAL',
  'COMPLETE',
  'UNANALYZED',
  'UNUSABLE',
]);
export type FeedbackResultStatus = z.infer<typeof FeedbackResultStatus>;

export const ExtractionFieldResult = z.object({
  field_id: z.string(),
  value: z.unknown(),
  confidence: z.number().min(0).max(1),
  status: z.enum(['confirmed', 'captured', 'skipped', 'unanswerable', 'needs_review']),
  supporting_turn_ids: z.array(z.string()),
  verbatim_quote: z.string().optional(),
  normalization_notes: z.string().optional(),
  contradicts_live_capture: z.boolean().default(false),
});
export type ExtractionFieldResult = z.infer<typeof ExtractionFieldResult>;
