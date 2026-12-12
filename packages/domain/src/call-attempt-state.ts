import type { CallAttemptState } from '@voice/contracts';
import { TERMINAL_CALL_STATES } from '@voice/contracts';

const TRANSITIONS: Record<CallAttemptState, CallAttemptState[]> = {
  RESERVED: ['REQUESTED', 'CANCELLED'],
  REQUESTED: ['INITIATED', 'FAILED'],
  INITIATED: ['RINGING', 'FAILED'],
  RINGING: ['ANSWERED', 'BUSY', 'NO_ANSWER', 'FAILED'],
  ANSWERED: ['IN_PROGRESS', 'ENDING', 'FAILED'],
  IN_PROGRESS: ['ENDING', 'FAILED', 'COMPLETED'],
  ENDING: ['COMPLETED', 'FAILED'],
  COMPLETED: [],
  FAILED: [],
  BUSY: [],
  NO_ANSWER: [],
  CANCELLED: [],
};

export function isTerminalCallState(state: CallAttemptState): boolean {
  return TERMINAL_CALL_STATES.includes(state);
}

export function canTransitionCall(from: CallAttemptState, to: CallAttemptState): boolean {
  if (from === to) return true;
  if (isTerminalCallState(from)) return false;
  if (from === 'ANSWERED' && to === 'RINGING') return false;
  return TRANSITIONS[from].includes(to);
}

export function applyCallTransition(
  from: CallAttemptState,
  to: CallAttemptState,
  opts?: { reconciliation?: boolean },
): CallAttemptState {
  if (from === to) return from;
  if (isTerminalCallState(from) && !opts?.reconciliation) {
    throw new Error(`Cannot overwrite terminal state ${from} without reconciliation`);
  }
  if (!canTransitionCall(from, to) && !opts?.reconciliation) {
    throw new Error(`Illegal call transition ${from} -> ${to}`);
  }
  return to;
}

export function mapProviderStatus(status: string): CallAttemptState | null {
  const s = status.toLowerCase();
  if (['queued', 'reserved'].includes(s)) return 'RESERVED';
  if (['requested', 'created'].includes(s)) return 'REQUESTED';
  if (['initiated', 'in-progress'].includes(s)) return 'INITIATED';
  if (['ringing'].includes(s)) return 'RINGING';
  if (['answered', 'in-progress-answered'].includes(s)) return 'ANSWERED';
  if (['completed', 'complete'].includes(s)) return 'COMPLETED';
  if (['busy'].includes(s)) return 'BUSY';
  if (['no-answer', 'no_answer', 'noanswer'].includes(s)) return 'NO_ANSWER';
  if (['failed', 'canceled', 'cancelled'].includes(s)) return s.startsWith('cancel') ? 'CANCELLED' : 'FAILED';
  return null;
}
