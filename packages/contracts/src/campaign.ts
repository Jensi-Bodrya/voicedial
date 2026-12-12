import { z } from 'zod';

export const CampaignStatus = z.enum([
  'DRAFT',
  'VALIDATING',
  'BLOCKED',
  'READY_FOR_APPROVAL',
  'APPROVED',
  'SCHEDULED',
  'RUNNING',
  'PAUSED',
  'COMPLETED',
  'CANCELLED',
]);
export type CampaignStatus = z.infer<typeof CampaignStatus>;

export const CampaignContactStatus = z.enum([
  'PENDING',
  'QUEUED',
  'IN_PROGRESS',
  'COMPLETED',
  'FAILED',
  'SKIPPED',
  'SUPPRESSED',
]);
export type CampaignContactStatus = z.infer<typeof CampaignContactStatus>;

export const RetryPolicy = z.object({
  busyRetries: z.number().int().min(0).max(1).default(1),
  noAnswerRetries: z.number().int().min(0).max(1).default(1),
  providerFailureRetries: z.number().int().min(0).max(1).default(1),
  audioQualityRetries: z.number().int().min(0).max(1).default(1),
});
export type RetryPolicy = z.infer<typeof RetryPolicy>;

export const CampaignSchedule = z.object({
  // Legacy metadata. New schedules default to each contact's local time.
  timezone: z.string().optional(),
  timezoneOverride: z.string().max(100).refine((zone) => {
    if (!/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(zone)) return false;
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }, 'Choose a valid time zone.').optional(),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).default([1, 2, 3, 4, 5, 6]),
  startHour: z.number().int().min(0).max(23).default(10),
  endHour: z.number().int().min(0).max(23).default(18),
  startAt: z.string().datetime().optional(),
});
export type CampaignSchedule = z.infer<typeof CampaignSchedule>;

export const CampaignBudget = z.object({
  currency: z.string().default('INR'),
  maxAmount: z.number().nonnegative(),
  reservedAmount: z.number().nonnegative().default(0),
  spentAmount: z.number().nonnegative().default(0),
});
export type CampaignBudget = z.infer<typeof CampaignBudget>;
