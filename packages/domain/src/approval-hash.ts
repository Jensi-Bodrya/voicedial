import { createHash } from 'node:crypto';

export interface ApprovalSnapshot {
  campaignId: string;
  agentVersionId: string;
  contactListId: string;
  phoneNumberId: string;
  schedule: unknown;
  retryPolicy: unknown;
  budget: unknown;
  purpose: unknown;
  disclosureText: string;
  audienceHash: string;
}

export function campaignContentHash(snapshot: ApprovalSnapshot): string {
  const canonical = JSON.stringify(snapshot, Object.keys(snapshot).sort());
  return createHash('sha256').update(canonical).digest('hex');
}

export function approvalStillValid(approvedHash: string, current: ApprovalSnapshot): boolean {
  return approvedHash === campaignContentHash(current);
}
