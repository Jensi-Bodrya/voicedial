import { describe, expect, it } from 'vitest';
import { AgentSpec } from '@voice/contracts';
import { createInitialDialogueState, decideTurn } from '../goal-controller.js';
import {
  GENERATOR_SYSTEM_PROMPT,
  SIMULATION_SCENARIOS,
  compileAgentSections,
  compileCallData,
  generatorUserPrompt,
  goalFromSpec,
  guessUseCase,
  isSalesSpec,
  lintSpec,
  mergeGeneratedSpec,
  specTemplate,
} from './index.js';

const sales = { ...specTemplate('sales_outreach')!.spec, business_name: 'MKG Organization', facts: 'Plans start at ₹999 a month.' };
const cod = { ...specTemplate('cod_confirmation')!.spec, business_name: 'Narmada Retail' };

describe('sales conversations', () => {
  it('paces a sales call instead of asking for the sale up front', () => {
    const prompt = compileAgentSections(sales);
    expect(prompt).toContain('# How to sell on this call');
    expect(prompt).toContain('Never ask for a meeting, a purchase or any other commitment in your first two turns');
    expect(prompt).toContain('Never ask "are you interested?"');
    expect(prompt).toContain('ask one light question to understand why');
  });

  it('leaves transactional calls brisk', () => {
    const prompt = compileAgentSections(cod);
    expect(prompt).not.toContain('# How to sell on this call');
    expect(prompt).toContain('acknowledge it once without pushing');
  });

  it('keeps a business’s own instruction for a caller who is not interested', () => {
    const prompt = compileAgentSections({ ...sales, unhappy_paths: { ...sales.unhappy_paths, not_interested: 'Thank them and end the call.' } });
    expect(prompt).toContain('Not interested: Thank them and end the call.');
    expect(prompt).not.toContain('ask one light question to understand why');
  });

  it('recognises a custom outbound agent that is selling', () => {
    const custom = { ...sales, use_case: 'custom' as const };
    expect(isSalesSpec(custom)).toBe(true);
    expect(isSalesSpec({ ...custom, direction: 'inbound' })).toBe(false);
    expect(isSalesSpec(cod)).toBe(false);
    expect(isSalesSpec(specTemplate('lead_qualification')!.spec)).toBe(true);
  });

  it('treats outcomes as notes to gather, never a questionnaire', () => {
    const prompt = compileAgentSections(sales);
    expect(prompt).toContain('not a questionnaire');
    expect(prompt).toContain('never ask them to state it');
    expect(prompt).toContain('Say it back once in a few words to confirm, then carry on.');
    expect(prompt).not.toContain('Read it back to confirm before moving on');
  });

  it('tells every agent to acknowledge details at once and to re-introduce itself after a cut opening', () => {
    for (const spec of [sales, cod]) {
      const prompt = compileAgentSections(spec);
      expect(prompt).toContain('Never go quiet to note something down');
      expect(prompt).toContain('if it was cut off before they heard who you are');
      expect(prompt).toContain('opening with a word or two of acknowledgement and keeping that reply short');
    }
    expect(compileCallData({ customer_name: 'Ravi' }, 'en-IN')).not.toContain('go straight to the reason');
  });
});

describe('drafting a sales agent', () => {
  it('shows the drafting model a sales example for a sales brief', () => {
    const brief = 'Call shop owners, understand how they bill today and book a demo of our billing app.';
    expect(guessUseCase(brief)).toBe('sales_outreach');
    expect(generatorUserPrompt({ description: brief })).toContain('"use_case":"sales_outreach"');
    expect(guessUseCase('Confirm cash-on-delivery orders before dispatch.')).toBeUndefined();
    expect(generatorUserPrompt({ description: 'Confirm cash-on-delivery orders before dispatch.' })).toContain('"use_case":"cod_confirmation"');
  });

  it('keeps the use case the business picked', () => {
    expect(generatorUserPrompt({ description: 'Call leads and book a demo.', useCase: 'payment_reminder' })).toContain('"use_case":"payment_reminder"');
  });

  it('instructs the drafting model on how a sales call unfolds', () => {
    expect(GENERATOR_SYSTEM_PROMPT).toContain('sales_outreach');
    expect(GENERATOR_SYSTEM_PROMPT).toContain('Never write a step like "ask if they are interested"');
  });

  it('fills a partial sales draft from the sales template', () => {
    const merged = AgentSpec.parse(mergeGeneratedSpec({ use_case: 'sales_outreach', goal: 'Book a demo of the billing app.' }, { description: 'x', businessName: 'MKG Organization' }));
    expect(merged.use_case).toBe('sales_outreach');
    expect(merged.steps[0]).toContain('check they have a minute');
    expect(goalFromSpec(merged).agent_context?.useCase).toBe('sales');
  });
});

describe('reviewing a sales agent', () => {
  it('accepts the sales template as written', () => {
    expect(lintSpec(sales).filter((issue) => issue.path.startsWith('greeting') || issue.path.startsWith('steps'))).toEqual([]);
  });

  it('warns when the opening or the first steps ask for the sale', () => {
    const pushy = lintSpec({
      ...sales,
      greeting: { ...sales.greeting, 'en-IN': 'Hi {{customer_name}}, this is {{agent_name}} from {{business_name}}. Are you interested in a demo?' },
      steps: ['Greet them.', 'Ask if they are interested in a meeting.', ...sales.steps.slice(2)],
    });
    expect(pushy.map((issue) => `${issue.level}:${issue.path}`)).toEqual(expect.arrayContaining(['warning:greeting.en-IN', 'warning:steps.1']));
  });

  it('does not apply sales pacing warnings to transactional agents', () => {
    const issues = lintSpec({ ...cod, steps: ['Confirm the appointment.', 'Ask if they want to buy the add-on.', 'Close.'] });
    expect(issues.filter((issue) => issue.path.startsWith('steps'))).toEqual([]);
  });

  it('rehearses the callers that trip sales agents up', () => {
    expect(SIMULATION_SCENARIOS.map((scenario) => scenario.id)).toEqual(expect.arrayContaining(['reflex_no', 'sceptical', 'gives_details']));
  });
});

describe('speech that could not be understood', () => {
  it('asks the caller to repeat, in their language, and keeps the call going', () => {
    const goal = goalFromSpec(AgentSpec.parse(sales));
    const start = createInitialDialogueState({ callId: 'call', agentVersionId: 'v1', languageProfileVersionId: 'en-IN', schema: goal });
    const opened = decideTurn({ schema: goal, state: start, greeting: 'Hello' }).state;
    const result = decideTurn({ schema: goal, state: opened, systemEvent: 'unclear' });
    expect(result.decision.action).toBe('CLARIFY');
    expect(result.decision.speech_text).toMatch(/say that again|repeat/i);
    expect(result.state.policyState).toBe('ACTIVE');
    expect(result.state.recentTurns.at(-1)).toMatchObject({ speaker: 'agent', text: result.decision.speech_text });
  });
});
