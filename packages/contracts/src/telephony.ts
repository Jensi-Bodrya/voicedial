import { z } from 'zod';

export const StartCallInput = z.object({
  toE164: z.string(),
  fromNumberId: z.string(),
  campaignContactId: z.string(),
  attemptNumber: z.number().int().positive(),
  idempotencyKey: z.string(),
  statusCallbackUrl: z.string().url(),
  mediaFlowId: z.string(),
  maxDurationSeconds: z.number().int().positive(),
  record: z.boolean(),
});
export type StartCallInput = z.infer<typeof StartCallInput>;

export const StartCallResult = z.object({
  providerCallId: z.string(),
  status: z.string(),
  raw: z.unknown().optional(),
});
export type StartCallResult = z.infer<typeof StartCallResult>;

export const ProviderCallSnapshot = z.object({
  providerCallId: z.string(),
  status: z.string(),
  durationSeconds: z.number().optional(),
  recordingAvailable: z.boolean().default(false),
  raw: z.unknown().optional(),
});
export type ProviderCallSnapshot = z.infer<typeof ProviderCallSnapshot>;

export const RecordingDescriptor = z.object({
  url: z.string(),
  durationMs: z.number().optional(),
  codec: z.string().optional(),
});
export type RecordingDescriptor = z.infer<typeof RecordingDescriptor>;
