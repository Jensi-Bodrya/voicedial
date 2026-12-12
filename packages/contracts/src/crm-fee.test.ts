import { describe, expect, it } from 'vitest';
import {
  CRM_FEE_CREDITS,
  CRM_FEE_FREE_LISTS,
  crmFeeChargedNotice,
  crmMonthName,
  crmUsageNote,
  type CrmUsage,
} from './crm-fee.js';

const usage = (lists: number, charged = false): CrmUsage => ({
  month: '2026-11',
  lists,
  listIds: Array.from({ length: lists }, (_, i) => `list_${i}`),
  freeLists: CRM_FEE_FREE_LISTS,
  feeCredits: CRM_FEE_CREDITS,
  charged,
  chargedAt: charged ? '2026-11-20T10:00:00.000Z' : null,
});

describe('CRM fee note', () => {
  it('names the month', () => {
    expect(crmMonthName('2026-11')).toBe('November');
    expect(crmMonthName('2027-01')).toBe('January');
    expect(crmMonthName('nonsense')).toBe('this month');
  });

  it('reads as information well below the limit', () => {
    const note = crmUsageNote(usage(3));
    expect(note.tone).toBe('info');
    expect(note.text).toContain('3 of 10 contact lists used by campaigns this month.');
    expect(note.text).toContain('including campaigns still running from last month');
    expect(note.text).toContain('600-credit CRM management fee');
  });

  it('becomes a heads-up close to 10', () => {
    expect(crmUsageNote(usage(7)).tone).toBe('info');
    expect(crmUsageNote(usage(8))).toMatchObject({ tone: 'near' });
    expect(crmUsageNote(usage(9)).text).toContain('Using more than 10 adds a 600-credit');
  });

  it('says another list adds the fee once 10 are used', () => {
    const note = crmUsageNote(usage(10));
    expect(note.tone).toBe('near');
    expect(note.text).toContain('10 of 10 contact lists');
    expect(note.text).toContain(
      'A campaign on any other list adds the 600-credit CRM management fee, once for November.',
    );
  });

  it('confirms the fee once deducted', () => {
    const note = crmUsageNote(usage(12, true));
    expect(note.tone).toBe('charged');
    expect(note.text).toContain('Campaigns have used 12 contact lists in November');
    expect(note.text).toContain('has been deducted');
  });

  it('explains the deduction in the in-app notice', () => {
    expect(crmFeeChargedNotice(usage(11, true))).toBe(
      '600 credits were deducted for CRM management in November: campaigns used more than 10 contact lists this month. It is charged once a month, so more lists in November cost nothing extra.',
    );
  });
});
