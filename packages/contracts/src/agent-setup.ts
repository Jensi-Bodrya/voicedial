import { z } from 'zod';

export const AgentBusiness = z.object({
  businessName: z.string().trim().min(2, 'Enter the business name.').max(160),
  businessDetails: z
    .string()
    .trim()
    .min(20, 'Describe the product or service and approved business facts.')
    .max(6000),
  audience: z.string().trim().min(10, 'Describe who the agent will speak to.').max(2000),
  objective: z.string().trim().min(10, 'Describe the purpose of the call.').max(2000),
  successCriteria: z.string().trim().min(10, 'Describe the result to capture.').max(2000),
  handoff: z
    .string()
    .trim()
    .min(10, 'Explain how to handle questions or follow-up requests.')
    .max(2000),
  instructions: z.string().trim().min(20, 'Write the agent’s conversation instructions.').max(8000),
  useCase: z.enum(['customer_feedback', 'service_follow_up', 'custom', 'sales', 'marketing']),
});
export type AgentBusiness = z.infer<typeof AgentBusiness>;

export function businessPrompt(context?: AgentBusiness): string {
  if (!context) return '';
  return `Business and call brief: ${JSON.stringify(context)}\nUse only these approved facts and the approved knowledge. Follow the objective and conversation instructions. Never invent prices, offers, appointments, or completed actions. A follow-up request is recorded for a person; no transfer, booking, or CRM update is available. Disclosure, opt-out, and safety rules always apply.`;
}
