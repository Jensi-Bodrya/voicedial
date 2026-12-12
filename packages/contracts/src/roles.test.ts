import { describe, expect, it } from 'vitest';
import { hasPermission, type Role, PERMISSIONS } from './roles.js';

const ROLES: Role[] = [
  'OWNER',
  'ADMIN',
  'AGENT_EDITOR',
  'CAMPAIGN_MANAGER',
  'REVIEWER',
  'ANALYST',
  'VIEWER',
];

describe('rbac', () => {
  it('lists every role against every permission without throwing', () => {
    for (const role of ROLES) {
      for (const permission of Object.keys(PERMISSIONS) as Array<keyof typeof PERMISSIONS>) {
        expect(typeof hasPermission(role, permission)).toBe('boolean');
      }
    }
  });

  it('does not let reviewers or viewers approve or publish', () => {
    expect(hasPermission('REVIEWER', 'approveCampaigns')).toBe(false);
    expect(hasPermission('VIEWER', 'publishAgents')).toBe(false);
    expect(hasPermission('OWNER', 'manageOrg')).toBe(true);
    expect(hasPermission('ADMIN', 'inviteMembers')).toBe(true);
  });
});
