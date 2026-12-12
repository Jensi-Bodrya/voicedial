import { describe, expect, it } from 'vitest';
import { evaluateSuccess } from './outcomes.js';
import { SIMULATION_SCENARIOS, sampleVariableValue } from './simulation.js';

describe('success rules', () => {
  it('distinguishes achieved, failed and not reached', () => {
    const rule = { outcome: 'order_status', op: 'equals' as const, value: 'confirmed' };
    expect(evaluateSuccess(rule, { order_status: 'Confirmed' })).toBe(true);
    expect(evaluateSuccess(rule, { order_status: 'cancelled' })).toBe(false);
    expect(evaluateSuccess(rule, {})).toBeUndefined();
    expect(evaluateSuccess({ outcome: 'x', op: 'in', value: ['hot', 'warm'] }, { x: 'warm' })).toBe(true);
    expect(evaluateSuccess({ outcome: 'x', op: 'is_set' }, {})).toBe(false);
    expect(evaluateSuccess(undefined, { x: 1 })).toBeUndefined();
  });
});

describe('simulation pack', () => {
  it('covers the situations that trip voice agents up', () => {
    expect(SIMULATION_SCENARIOS.map((s) => s.id)).toEqual(
      expect.arrayContaining(['bot_question', 'wrong_person', 'opt_out', 'language_switch', 'busy_callback']),
    );
    expect(sampleVariableValue({ key: 'amount_due', label: 'Amount', required: true })).toBe('₹2,499');
    expect(sampleVariableValue({ key: 'city', label: 'City', default: 'Surat', required: false })).toBe('Surat');
  });
});
