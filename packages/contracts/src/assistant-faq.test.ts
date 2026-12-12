import { describe, expect, it } from 'vitest';
import { ASSISTANT_FAQ, matchAssistantFaq } from './assistant-faq.js';

const id = (q: string) => matchAssistantFaq(q)?.id ?? null;

describe('assistant ready answers', () => {
  it('answers every suggested question exactly', () => {
    for (const faq of ASSISTANT_FAQ) expect(id(faq.question)).toBe(faq.id);
  });

  it('matches common wordings to the right answer', () => {
    expect(id('how do i start a campaign')).toBe('first-campaign');
    expect(id('When will my campaign start calling?')).toBe('calling-hours');
    expect(id('why is my campaign not calling')).toBe('paused');
    expect(id('how much does it cost per minute')).toBe('credits');
    expect(id('I need an Indian number')).toBe('india-number');
    expect(id('can I get a US number')).toBe('us-number');
    expect(id('what format should my csv be')).toBe('contact-sheet');
    expect(id('how do I make a new agent')).toBe('create-agent');
    expect(id('how can I test my agent')).toBe('test-agent');
    expect(id('where can I export results')).toBe('results');
  });

  it('leaves unusual, long or multi-part questions to the model', () => {
    expect(id('Can my agent speak Tamil?')).toBeNull();
    expect(id('how do credits work and also how do I invite my teammate to the workspace?')).toBeNull();
    expect(id('My agent keeps mispronouncing our brand name Narmada during the greeting, what can I change?')).toBeNull();
    expect(id('')).toBeNull();
  });
});
