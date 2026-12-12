export type RetryOutcome =
  | 'busy'
  | 'no_answer'
  | 'network_provider_failure'
  | 'voicemail'
  | 'wrong_person'
  | 'opt_out'
  | 'partial_hangup'
  | 'low_audio_quality'
  | 'completed';

export interface RetryDecision {
  retry: boolean;
  suppress: boolean;
  reason: string;
}

export function decideRetry(
  outcome: RetryOutcome,
  alreadyRetried: boolean,
  campaignAllowsNoAnswerRetry = true,
): RetryDecision {
  switch (outcome) {
    case 'busy':
      return { retry: !alreadyRetried, suppress: false, reason: 'busy_retry_other_band' };
    case 'no_answer':
      return {
        retry: campaignAllowsNoAnswerRetry && !alreadyRetried,
        suppress: false,
        reason: 'no_answer_retry',
      };
    case 'network_provider_failure':
      return { retry: !alreadyRetried, suppress: false, reason: 'reconcile_then_retry' };
    case 'voicemail':
      return { retry: false, suppress: false, reason: 'amd_recorded_no_suppress' };
    case 'wrong_person':
      return { retry: false, suppress: false, reason: 'wrong_person_no_auto_retry' };
    case 'opt_out':
      return { retry: false, suppress: true, reason: 'opt_out_global_suppression' };
    case 'partial_hangup':
      return { retry: false, suppress: false, reason: 'preserve_partial_result' };
    case 'low_audio_quality':
      return { retry: !alreadyRetried, suppress: false, reason: 'quality_retry_once' };
    case 'completed':
      return { retry: false, suppress: false, reason: 'done' };
  }
}

export function attemptIdempotencyKey(campaignContactId: string, attemptNumber: number): string {
  return `${campaignContactId}:${attemptNumber}`;
}
