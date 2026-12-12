import type { CampaignStatus } from '@voice/contracts';

const TRANSITIONS: Record<CampaignStatus, CampaignStatus[]> = {
  DRAFT: ['VALIDATING', 'CANCELLED'],
  VALIDATING: ['BLOCKED', 'READY_FOR_APPROVAL'],
  BLOCKED: ['DRAFT'],
  READY_FOR_APPROVAL: ['APPROVED', 'DRAFT'],
  APPROVED: ['SCHEDULED', 'DRAFT', 'READY_FOR_APPROVAL'],
  SCHEDULED: ['RUNNING', 'CANCELLED'],
  RUNNING: ['PAUSED', 'COMPLETED', 'CANCELLED'],
  PAUSED: ['RUNNING', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

export function canTransitionCampaign(from: CampaignStatus, to: CampaignStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function transitionCampaign(from: CampaignStatus, to: CampaignStatus): CampaignStatus {
  if (!canTransitionCampaign(from, to)) {
    throw new Error(`Illegal campaign transition ${from} -> ${to}`);
  }
  return to;
}
