import { approvalStillValid, campaignContentHash } from './approval-hash.js';
import { describe, expect, it } from 'vitest';
import { canTransitionCampaign, transitionCampaign } from './campaign-state.js';
import { applyCallTransition, canTransitionCall } from './call-attempt-state.js';
import { decideRetry, attemptIdempotencyKey } from './retry-policy.js';
import { isWithinCallingWindow } from './calling-window.js';
import { canReserve, reserve, settle } from './budget.js';
import { updateLanguageState } from './language-switch.js';
import { liveValuesFromDialogueState, mergeExtraction, summarizeReviewFlags } from './extraction.js';
import { CUSTOMER_FEEDBACK_GOAL, type ExtractionFieldResult } from '@voice/contracts';
import { lineCost, sumCost } from './usage.js';
import { hasPermission } from '@voice/contracts';
import { normalizeToE164, isPlaceholderCallee } from './phone.js';
import { detectMapping, parseCsv, validateImportRows } from './csv.js';
import { signWebhook, verifyWebhook } from './webhook-sign.js';
import { matchKnowledge } from './knowledge.js';
import { redactPii } from './redaction.js';

describe('campaign state', () => {
  it('follows the documented state machine', () => {
    expect(transitionCampaign('DRAFT', 'VALIDATING')).toBe('VALIDATING');
    expect(canTransitionCampaign('RUNNING', 'PAUSED')).toBe(true);
    expect(canTransitionCampaign('COMPLETED', 'RUNNING')).toBe(false);
    expect(() => transitionCampaign('CANCELLED', 'DRAFT')).toThrow();
  });


});

describe('call attempt transitions', () => {
  it('rejects answered back to ringing and terminal overwrite', () => {
    expect(canTransitionCall('ANSWERED', 'RINGING')).toBe(false);
    expect(() => applyCallTransition('COMPLETED', 'RINGING')).toThrow(/terminal/);
    expect(applyCallTransition('RINGING', 'ANSWERED')).toBe('ANSWERED');
  });
});

describe('retry and idempotency', () => {
  it('retries busy once and never retries opt-out', () => {
    expect(decideRetry('busy', false).retry).toBe(true);
    expect(decideRetry('busy', true).retry).toBe(false);
    expect(decideRetry('opt_out', false)).toMatchObject({ retry: false, suppress: true });
    expect(attemptIdempotencyKey('cc_1', 2)).toBe('cc_1:2');
  });
});

describe('calling window', () => {
  it('respects IST weekday hours', () => {
    const schedule = {
      timezone: 'Asia/Kolkata',
      daysOfWeek: [1, 2, 3, 4, 5],
      startHour: 10,
      endHour: 18,
    };
    const mondayMorning = new Date('2026-09-07T05:00:00.000Z'); // 10:30 IST
    const mondayNight = new Date('2026-09-07T14:00:00.000Z'); // 19:30 IST
    expect(isWithinCallingWindow(schedule, mondayMorning)).toBe(true);
    expect(isWithinCallingWindow(schedule, mondayNight)).toBe(false);
  });
});

describe('budget', () => {
  it('reserves and settles without exceeding cap', () => {
    let b = { maxAmount: 10, reservedAmount: 0, spentAmount: 0 };
    b = reserve(b, 4);
    expect(canReserve(b, 7)).toBe(false);
    b = settle(b, 4, 3.5);
    expect(b.spentAmount).toBe(3.5);
    expect(b.reservedAmount).toBe(0);
  });
});

describe('language switch', () => {
  it('does not switch on a single English word', () => {
    let s = updateLanguageState(
      { activeProfile: 'hi-IN', detected: [] },
      { code: 'en', confidence: 0.9 },
      'Haan theek hai',
      1,
    );
    expect(s.activeProfile).toBe('hi-IN');
    s = updateLanguageState(s, { code: 'en', confidence: 0.9 }, 'ok', 2);
    expect(s.activeProfile).toBe('en-IN');
  });

  it('switches immediately on explicit request', () => {
    const s = updateLanguageState(
      { activeProfile: 'hi-IN', detected: [] },
      { code: 'hi', confidence: 0.4 },
      'Please speak in English',
      3,
    );
    expect(s.activeProfile).toBe('en-IN');
  });
});

describe('extraction merge', () => {
  const turns = [
    { id: 'trn_1', speaker: 'agent', text: 'On a scale of one to five, how satisfied were you?' },
    { id: 'trn_2', speaker: 'caller', text: 'Main two dunga, delivery late thi.', startMs: 4000, endMs: 6000 },
    { id: 'trn_3', speaker: 'caller', text: 'Haan, issue resolved ho gaya.', startMs: 9000, endMs: 11000 },
  ];
  const ext = (over: Partial<ExtractionFieldResult>): ExtractionFieldResult => ({
    field_id: 'satisfaction',
    value: 2,
    confidence: 0.95,
    status: 'captured',
    supporting_turn_ids: [],
    verbatim_quote: 'two dunga',
    contradicts_live_capture: false,
    ...over,
  });

  it('sends contradictions and low confidence to review', () => {
    const r = mergeExtraction({
      schema: CUSTOMER_FEEDBACK_GOAL,
      live: { satisfaction: { value: 4, confirmed: true, confidence: 0.99 } },
      turns,
      extracted: [
        {
          field_id: 'satisfaction',
          value: 2,
          confidence: 0.99,
          status: 'confirmed',
          supporting_turn_ids: ['t1'],
          verbatim_quote: 'two',
          contradicts_live_capture: false,
        },
        {
          field_id: 'issue_resolved',
          value: true,
          confidence: 0.4,
          status: 'captured',
          supporting_turn_ids: [],
          contradicts_live_capture: false,
        },
      ],
    });
    expect(r.reviewFields).toContainEqual({ fieldId: 'satisfaction', reason: 'CRITICAL_VALUE_CONTRADICTION' });
    expect(r.reviewFields.find((f) => f.fieldId === 'issue_resolved')).toBeDefined();
    expect(r.accepted.find((a) => a.field_id === 'satisfaction')?.contradicts_live_capture).toBe(true);
  });

  it('accepts a quote found in a caller turn and links the turn', () => {
    const r = mergeExtraction({
      schema: CUSTOMER_FEEDBACK_GOAL,
      live: {},
      turns,
      extracted: [
        ext({}),
        ext({ field_id: 'issue_resolved', value: 'haan', verbatim_quote: 'issue resolved ho gaya' }),
      ],
    });
    expect(r.reviewFields).toEqual([]);
    expect(r.accepted.find((a) => a.field_id === 'satisfaction')?.supporting_turn_ids).toEqual(['trn_2']);
    expect(r.accepted.find((a) => a.field_id === 'issue_resolved')?.value).toBe(true);
    expect(r.evidenceByField.satisfaction?.startMs).toBe(4000);
  });

  it('flags a made-up quote as missing evidence', () => {
    const r = mergeExtraction({
      schema: CUSTOMER_FEEDBACK_GOAL,
      live: {},
      turns,
      extracted: [ext({ verbatim_quote: 'I would say five' }), ext({ field_id: 'issue_resolved', value: true, verbatim_quote: undefined })],
    });
    expect(r.reviewFields).toContainEqual({ fieldId: 'satisfaction', reason: 'MISSING_EVIDENCE' });
    expect(r.reviewFields).toContainEqual({ fieldId: 'issue_resolved', reason: 'MISSING_EVIDENCE' });
  });

  it('does not accept a quote that only the agent said', () => {
    const r = mergeExtraction({
      schema: CUSTOMER_FEEDBACK_GOAL,
      live: {},
      turns,
      extracted: [ext({ verbatim_quote: 'one to five' })],
    });
    expect(r.reviewFields).toContainEqual({ fieldId: 'satisfaction', reason: 'MISSING_EVIDENCE' });
  });

  it('keeps a live-confirmed value when extraction missed it', () => {
    const r = mergeExtraction({
      schema: CUSTOMER_FEEDBACK_GOAL,
      live: liveValuesFromDialogueState({
        fieldStates: {
          satisfaction: { status: 'CONFIRMED', value: 2, confidence: 0.9 },
          issue_resolved: { status: 'CONFIRMED', value: true, confidence: 0.9 },
        },
      }),
      turns,
      extracted: [ext({ value: '2' })],
    });
    expect(r.reviewFields).toEqual([]);
    expect(r.accepted.find((a) => a.field_id === 'issue_resolved')).toMatchObject({ value: true, status: 'confirmed' });
    expect(r.accepted.find((a) => a.field_id === 'satisfaction')).toMatchObject({ value: 2, status: 'confirmed' });
  });

  it('summarizes the highest-priority reason', () => {
    expect(
      summarizeReviewFlags([
        { fieldId: 'a', reason: 'LOW_EXTRACTION_CONFIDENCE' },
        { fieldId: 'b', reason: 'CRITICAL_VALUE_CONTRADICTION' },
      ]),
    ).toEqual({ reason: 'CRITICAL_VALUE_CONTRADICTION', priority: 90 });
    expect(summarizeReviewFlags([])).toBeNull();
  });
});

describe('usage', () => {
  it('computes line costs', () => {
    expect(lineCost({ category: 'telephony_seconds', quantity: 60, unitPrice: 0.1, currency: 'INR' })).toBe(6);
    expect(sumCost([{ category: 'llm_input_tokens', quantity: 100, unitPrice: 0.01, currency: 'INR' }])).toBe(1);
  });
});

describe('rbac', () => {
  it('reviewers cannot approve campaigns', () => {
    expect(hasPermission('REVIEWER', 'approveCampaigns')).toBe(false);
    expect(hasPermission('OWNER', 'approveCampaigns')).toBe(true);
  });
});

describe('csv import', () => {
  it('normalizes Indian numbers and reports duplicates', () => {
    expect(normalizeToE164('9876543210')).toBe('+919876543210');
    expect(isPlaceholderCallee('+919876543210')).toBe(true);
    expect(isPlaceholderCallee('+919999999999')).toBe(false);
    const csv = 'phone,name\n9876543210,Riya\n9876543210,Riya\nnot-a-number,X\n';
    const parsed = parseCsv(csv);
    const mapping = detectMapping(parsed.headers);
    const result = validateImportRows(parsed.rows, mapping, new Set(), () => 'h');
    expect(result.valid).toHaveLength(1);
    expect(result.issues.some((i) => i.code === 'duplicate')).toBe(true);
    expect(result.issues.some((i) => i.code === 'malformed_number')).toBe(true);
  });
});

describe('webhooks and redaction', () => {
  it('signs and verifies HMAC payloads', () => {
    const ts = String(Date.now());
    const body = '{"event_type":"call.completed"}';
    const sig = signWebhook('secret', ts, body);
    expect(verifyWebhook('secret', ts, body, sig)).toBe(true);
    expect(verifyWebhook('secret', ts, body, 'deadbeef')).toBe(false);
  });

  it('redacts phones and emails for Opik', () => {
    const r = redactPii('Call +91 98765 43210 at a@b.com about ORD-1234');
    expect(r).toContain('[PHONE]');
    expect(r).toContain('[EMAIL]');
    expect(r).toContain('[ORDER_ID]');
  });
});

describe('knowledge', () => {
  it('answers only approved FAQ matches', () => {
    const hit = matchKnowledge(
      [{ title: 'Hours', questionPatterns: ['opening hours'], approvedAnswer: 'Nine to six', status: 'approved' }],
      'What are your opening hours?',
    );
    expect(hit?.answer).toBe('Nine to six');
    expect(matchKnowledge([], 'anything')).toBeNull();
  });
});

describe('contact import countries', () => {
  it('reads numbers without a country code as the chosen default country', () => {
    expect(normalizeToE164('9876501234')).toBe('+919876501234');
    expect(normalizeToE164('(415) 555-0100', 'US')).toBe('+14155550100');
    expect(normalizeToE164('1-415-555-0100', 'US')).toBe('+14155550100');
    expect(normalizeToE164('+919876501234', 'US')).toBe('+919876501234');
  });

  it('skips numbers outside the countries the platform can call', () => {
    const { headers, rows } = parseCsv('phone,name\n4155550100,Jane\n+447700900123,Tom\n+919876501234,Ravi');
    const result = validateImportRows(rows, detectMapping(headers), new Set(), (p) => p, {
      defaultCountry: 'US',
      isCallable: (p) => /^\+91\d{10}$/.test(p) || /^\+1\d{10}$/.test(p),
    });
    expect(result.valid.map((r) => r.phone)).toEqual(['+14155550100', '+919876501234']);
    expect(result.issues).toEqual([expect.objectContaining({ row: 3, code: 'unsupported_country' })]);
  });
});

describe('contact sheet phone detection', () => {
  const rows = [
    { name: 'Kaushal', contacts: '919316068635', business: 'Food', city: 'Surat' },
    { name: 'Daxa', contacts: '918153806492', business: 'Home', city: 'Surat' },
  ];

  it('finds the phone column from a header like "contacts" and from its cells', () => {
    expect(detectMapping(['name', 'contacts', 'business', 'city'], rows)).toMatchObject({
      phone: 'contacts',
      name: 'name',
    });
    expect(
      detectMapping(['person', 'reach'], [{ person: 'Ravi', reach: '+91 98123 00000' }]).phone,
    ).toBe('reach');
  });

  it('does not take an order number over a phone column', () => {
    expect(
      detectMapping(['order number', 'mobile'], [{ 'order number': '10012345', mobile: '9812300000' }]).phone,
    ).toBe('mobile');
  });

  it('accepts a country code without a plus, whatever the default country', () => {
    for (const country of ['IN', 'US']) {
      expect(normalizeToE164('919316068635', country)).toBe('+919316068635');
      expect(normalizeToE164('14155550100', country)).toBe('+14155550100');
    }
  });
});

describe('approval hash', () => {
  const snap = {
    campaignId: 'c1',
    agentVersionId: 'a1',
    contactListId: 'l1',
    phoneNumberId: 'n1',
    schedule: { startHour: 10 },
    retryPolicy: { busyRetries: 1 },
    budget: { maxAmount: 100 },
    purpose: 'feedback',
    disclosureText: 'AI',
    audienceHash: 'x',
  };
  it('changes when agent version changes', () => {
    const h = campaignContentHash(snap);
    expect(approvalStillValid(h, snap)).toBe(true);
    expect(approvalStillValid(h, { ...snap, agentVersionId: 'a2' })).toBe(false);
  });
});

