import { z } from 'zod';

export const id = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[a-z0-9]{16,}$`));

export const OrganisationId = z.string().min(1);
export const UserId = z.string().min(1);
export const AgentId = z.string().min(1);
export const CallId = z.string().min(1);
export const CampaignId = z.string().min(1);

export function createId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const body = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${body}`;
}
