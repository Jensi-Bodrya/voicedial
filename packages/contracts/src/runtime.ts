import { z } from 'zod';

export const RuntimeSessionInput = z.object({
  callId: z.string(),
  organisationId: z.string(),
  agentVersionId: z.string(),
  languageProfileVersionId: z.string(),
  providerCallId: z.string(),
  direction: z.enum(['OUTBOUND', 'INBOUND']),
});
export type RuntimeSessionInput = z.infer<typeof RuntimeSessionInput>;
