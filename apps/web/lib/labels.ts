/** Words shown for stored values, shared across console pages. */

/** Campaign states that have not started calling yet. */
export const NOT_STARTED_STATUSES = ['DRAFT', 'VALIDATING', 'BLOCKED', 'READY_FOR_APPROVAL', 'APPROVED'];

export const STATUS_LABELS: Record<string, string> = {
  RUNNING: 'Calling',
  PAUSED: 'Paused',
  COMPLETED: 'Completed',
  CANCELLED: 'Stopped',
  SCHEDULED: 'Scheduled',
};

export function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? (NOT_STARTED_STATUSES.includes(status) ? 'Not started' : status.toLowerCase());
}

export type Lane = 'US_CA' | 'IN';

export const LANE_LABELS: Record<Lane, string> = { IN: 'India', US_CA: 'US / Canada' };

export function laneLabel(lane: string): string {
  return LANE_LABELS[lane as Lane] ?? lane;
}

/** A captured answer as text; `empty` is shown for a missing one. */
export function displayValue(value: unknown, empty = 'Not captured'): string {
  if (value === null || value === undefined) return empty;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}
