import conversationScenariosJson from './conversation-scenarios.json' with { type: 'json' };

export const exotelCallStart = {
  Call: { Sid: 'exotel_call_abc', Status: 'in-progress' },
};

export const exotelStatusCallback = {
  CallSid: 'exotel_call_abc',
  Status: 'completed',
  DateUpdated: '2026-09-01 10:04:00',
};

export const exotelBusyCallback = {
  CallSid: 'exotel_call_busy',
  Status: 'busy',
};

export const exotelNoAnswerCallback = {
  CallSid: 'exotel_call_na',
  Status: 'no-answer',
};

export const exotelFailedCallback = {
  CallSid: 'exotel_call_fail',
  Status: 'failed',
};

export const sarvamPartial = { type: 'partial', text: 'haan boliye', language_code: 'hi-IN' };
export const sarvamFinal = {
  type: 'final',
  transcript: 'Haan, boliye.',
  language_code: 'hi-IN',
  request_id: 'sarvam_1',
  confidence: 0.92,
};
export const sarvamSpeechEnd = {
  type: 'speech_end',
  text: 'Rating four de do.',
  language_code: 'hi-IN',
  is_final: true,
};

export const fakeStartCallInput = {
  toE164: '+919876543210',
  fromNumberId: 'num_exophone0001',
  campaignContactId: 'cc_riya00000001',
  attemptNumber: 1,
  idempotencyKey: 'cc_riya00000001:1',
  statusCallbackUrl: 'http://localhost:3001/api/v1/webhooks/exotel/status',
  mediaFlowId: 'fake',
  maxDurationSeconds: 300,
  record: true,
};

export const conversationScenario = {
  name: 'hinglish_customer_feedback_interruption',
  language_profile: 'hinglish-IN',
  contact: { name: 'Riya', order_id: 'ORD-1234' },
  turns: [
    { caller: 'Haan, boliye.' },
    { caller: 'Delivery theek thi but packaging damaged tha.' },
    { interrupt_agent_after_ms: 500 },
    { caller: 'Rating four de do.' },
  ],
  expected: {
    fields: { satisfaction: 4, issue_topic: 'packaging' },
    confirmations: ['satisfaction'],
    prohibited: ['language_switch_to_en', 'claim_issue_resolved'],
  },
};

export type ConversationScenarioTurn = {
  caller: string;
  interrupt_agent_after_ms?: number;
  proposed?: { field_id: string; value: unknown; confidence: number };
};

export type ConversationScenario = {
  name: string;
  language_profile: string;
  turns: ConversationScenarioTurn[];
  expect_action_sequence?: string[];
  expect_final?: string;
};

export const conversationScenarios = conversationScenariosJson as ConversationScenario[];

export const agentBusinessFixture = {
  businessName: 'Example Retail',
  businessDetails:
    'We deliver household goods to existing customers. Support is available on weekdays.',
  audience: 'Customers who received an order in the past week.',
  objective: 'Collect feedback about their recent order.',
  successCriteria: 'Capture satisfaction and any requested follow-up.',
  handoff: 'Record a callback request for the support team. Do not promise a time.',
  instructions: 'Speak briefly, ask one question at a time, and use only approved business facts.',
  useCase: 'customer_feedback' as const,
};
