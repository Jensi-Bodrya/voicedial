import { describe, expect, it } from 'vitest';
import { lintSpec } from './lint.js';
import { SPEC_TEMPLATES, specTemplate } from './spec-templates.js';

describe('spec templates', () => {
  it('ship eight valid use cases', () => {
    expect(SPEC_TEMPLATES.map((t) => t.key)).toEqual([
      'customer_feedback',
      'service_follow_up',
      'lead_qualification',
      'sales_outreach',
      'appointment_reminder',
      'cod_confirmation',
      'payment_reminder',
      'receptionist',
    ]);
    expect(specTemplate('payment_reminder')?.spec.disclosure.mode).toBe('upfront');
  });

  it('only need the business name and facts filled in', () => {
    for (const template of SPEC_TEMPLATES) {
      const issues = lintSpec(template.spec);
      expect(issues.filter((i) => i.level === 'error').map((i) => i.path), template.key).toEqual(['business_name']);
      const filled = lintSpec({ ...template.spec, business_name: 'Narmada Retail', facts: 'Open 9 to 6.' });
      expect(filled.filter((i) => i.level === 'error'), template.key).toEqual([]);
      expect(filled.filter((i) => i.path.startsWith('greeting')), template.key).toEqual([]);
    }
  });
});

describe('spec linter', () => {
  const base = { ...specTemplate('cod_confirmation')!.spec, business_name: 'Narmada Retail', facts: 'COD fee ₹49.' };

  it('flags undeclared variables, romanized Hindi and gender mismatches', () => {
    const issues = lintSpec({
      ...base,
      context: 'Calling {{customer_nam}} about an order.',
      greeting: { ...base.greeting, 'hi-IN': 'Namaste {{customer_name}} ji, main {{agent_name}} bol raha hoon. Kya baat ho sakti hai?' },
    });
    const messages = issues.map((i) => `${i.level}:${i.path}`);
    expect(messages).toContain('error:context');
    expect(messages.filter((m) => m === 'warning:greeting.hi-IN')).toHaveLength(2);
  });

  it('blocks rules that make the agent pretend to be human', () => {
    expect(lintSpec({ ...base, guardrails: ['If asked, say you are a real person.'] })[0]).toMatchObject({
      level: 'error',
      path: 'guardrails.0',
    });
    expect(lintSpec({ ...base, guardrails: ['Never reveal that you are an AI.'] })[0]?.level).toBe('error');
    const benign = lintSpec({ ...base, guardrails: ['Offer to connect them with a human if they ask.'] });
    expect(benign.filter((i) => i.path.startsWith('guardrails'))).toEqual([]);
  });

  it('reports schema problems with their paths', () => {
    expect(lintSpec({ ...base, goal: 'short' })).toEqual([
      { level: 'error', path: 'goal', message: 'Describe the one goal of the call.' },
    ]);
  });
});
