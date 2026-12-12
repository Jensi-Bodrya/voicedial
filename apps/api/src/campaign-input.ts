import { z } from 'zod';
import { CampaignBudget, CampaignSchedule, RetryPolicy } from '@voice/contracts';
import { CALLING_HOUR_LIMITS } from '@voice/domain';

const BUDGET_CURRENCIES = ['INR', 'USD'];

export const CampaignInput = z.object({
  name: z.string().trim().min(1).max(160),
  agentVersionId: z.string().min(1),
  contactListId: z.string().min(1),
  phoneNumberId: z.string().min(1),
  /** One calling number per lane: Plivo for India, Telnyx for US/Canada. */
  callerIds: z
    .object({ plivo: z.string().min(1).optional(), telnyx: z.string().min(1).optional() })
    .optional(),
  purpose: z
    .object({
      category: z.enum(['service', 'transactional', 'promotional']).optional(),
      principalEntity: z.string().trim().max(160).optional(),
    })
    .passthrough()
    .optional(),
  // Customers choose their own hours; the dialer holds each contact to its legal limit.
  schedule: CampaignSchedule.refine(
    (value) =>
      value.daysOfWeek.length > 0 &&
      value.startHour < value.endHour &&
      (Boolean(value.timezoneOverride) ||
        (value.startHour < CALLING_HOUR_LIMITS.US_CA.endHour &&
          value.endHour > CALLING_HOUR_LIMITS.US_CA.startHour)),
    'Choose an increasing calling window and at least one day. For contact-local schedules, use hours that overlap 08:00–21:00.',
  ),
  // Credits are what limits spend. Older clients may still send a budget, so it stays accepted.
  budget: CampaignBudget.refine(
    (value) => BUDGET_CURRENCIES.includes(value.currency) && value.maxAmount > 0,
    'Enter a positive budget in INR or USD.',
  ).optional(),
  concurrency: z.number().int().min(1).max(10).default(1),
  retry: RetryPolicy.optional(),
});
