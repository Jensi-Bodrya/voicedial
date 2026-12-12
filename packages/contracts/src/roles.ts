import { z } from 'zod';

export const Role = z.enum([
  'OWNER',
  'ADMIN',
  'AGENT_EDITOR',
  'CAMPAIGN_MANAGER',
  'REVIEWER',
  'ANALYST',
  'VIEWER',
]);
export type Role = z.infer<typeof Role>;

export const PERMISSIONS = {
  manageOrg: ['OWNER', 'ADMIN'],
  inviteMembers: ['OWNER', 'ADMIN'],
  editAgents: ['OWNER', 'ADMIN', 'AGENT_EDITOR'],
  publishAgents: ['OWNER', 'ADMIN', 'AGENT_EDITOR'],
  manageContacts: ['OWNER', 'ADMIN', 'CAMPAIGN_MANAGER'],
  manageCampaigns: ['OWNER', 'ADMIN', 'CAMPAIGN_MANAGER'],
  approveCampaigns: ['OWNER', 'ADMIN'],
  reviewCalls: ['OWNER', 'ADMIN', 'REVIEWER'],
  viewAnalytics: ['OWNER', 'ADMIN', 'ANALYST', 'CAMPAIGN_MANAGER', 'REVIEWER', 'VIEWER'],
  viewCalls: ['OWNER', 'ADMIN', 'CAMPAIGN_MANAGER', 'REVIEWER', 'ANALYST', 'VIEWER'],
  manageIntegrations: ['OWNER', 'ADMIN'],
  operatorRawEvents: ['OWNER', 'ADMIN'],
} as const;

export function hasPermission(role: Role, permission: keyof typeof PERMISSIONS): boolean {
  return (PERMISSIONS[permission] as readonly string[]).includes(role);
}
