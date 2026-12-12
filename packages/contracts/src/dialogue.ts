import { z } from 'zod';

export const DialogueAction = z.enum([
  'ACKNOWLEDGE',
  'ASK_FIELD',
  'CLARIFY',
  'CONFIRM_VALUE',
  'ANSWER_KNOWLEDGE',
  'REQUEST_CALLBACK',
  'OPT_OUT',
  'END_CALL',
  // Say nothing and keep listening: the call is on hold or being put through to a person.
  'WAIT',
]);
export type DialogueAction = z.infer<typeof DialogueAction>;

export const FieldUpdate = z.object({
  field_id: z.string(),
  value: z.unknown(),
  confidence: z.number().min(0).max(1),
  supporting_turn_ids: z.array(z.string()),
});

export const DialogueDecision = z.object({
  action: DialogueAction,
  // Empty only with WAIT.
  speech_text: z.string().max(800),
  target_field_id: z.string().optional(),
  proposed_field_updates: z.array(FieldUpdate).default([]),
  language_profile_id: z.string(),
  requires_confirmation: z.boolean().default(false),
  safe_fallback_key: z.string().default('retry_line'),
});
export type DialogueDecision = z.infer<typeof DialogueDecision>;

export const PolicyState = z.enum(['DISCLOSURE', 'ACTIVE', 'OPTED_OUT', 'ENDING']);
export type PolicyState = z.infer<typeof PolicyState>;

export const FieldStateStatus = z.enum([
  'PENDING',
  'ASKED',
  'CAPTURED',
  'NEEDS_CONFIRMATION',
  'CONFIRMED',
  'SKIPPED',
  'UNANSWERABLE',
]);
export type FieldStateStatus = z.infer<typeof FieldStateStatus>;

export const FieldState = z.object({
  status: FieldStateStatus,
  value: z.unknown().optional(),
  confidence: z.number().min(0).max(1).optional(),
  attempts: z.number().int().nonnegative().default(0),
  confirmed: z.boolean().default(false),
});
export type FieldState = z.infer<typeof FieldState>;

export const CompactTurn = z.object({
  id: z.string(),
  speaker: z.enum(['agent', 'caller', 'system']),
  text: z.string(),
  interrupted: z.boolean().default(false),
});
export type CompactTurn = z.infer<typeof CompactTurn>;

export const DialogueState = z.object({
  callId: z.string(),
  agentVersionId: z.string(),
  languageProfileVersionId: z.string(),
  policyState: PolicyState,
  currentFieldId: z.string().optional(),
  fieldStates: z.record(FieldState),
  recentTurns: z.array(CompactTurn),
  attemptCounts: z.record(z.number()),
  confirmedCriticalValues: z.array(z.string()),
  interruptedTurnIds: z.array(z.string()),
  startedAt: z.string(),
  turnCount: z.number().int().nonnegative(),
  /** Consecutive silence nudges since the caller last spoke. */
  silenceCount: z.number().int().nonnegative().optional(),
  /** The opening only checked who picked up, so the AI and recording notice is still to be said. */
  disclosurePending: z.boolean().optional(),
  /** Why the call ended when that is not a person's answer: a recording or phone menu picked up. */
  endReason: z.enum(['voicemail']).optional(),
  languageState: z
    .object({
      activeProfile: z.string(),
      callerPreference: z.string().optional(),
      detected: z.array(
        z.object({ code: z.string(), confidence: z.number(), windowMs: z.number() }),
      ),
      switchCandidate: z
        .object({ profile: z.string(), confidence: z.number(), consecutiveTurns: z.number() })
        .optional(),
      lastSwitchTurn: z.number().optional(),
    })
    .optional(),
});
export type DialogueState = z.infer<typeof DialogueState>;
