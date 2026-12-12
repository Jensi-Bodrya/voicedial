import { describe, expect, it } from 'vitest';
import { classifyConfirmation, normalizeSpokenText } from './confirmation.js';

describe('classifyConfirmation', () => {
  it.each([
    ['yes', 'yes'],
    ['Yes, that is right.', 'yes'],
    ['haan', 'yes'],
    ['haan ji, sahi hai', 'yes'],
    ['ji', 'yes'],
    ['theek hai', 'yes'],
    ['theek hai na', 'yes'],
    ['haan na', 'yes'],
    ['okay', 'yes'],
    ['no problem', 'yes'],
    ['koi baat nahi', 'yes'],
    ['bilkul', 'yes'],
    ['हाँ जी', 'yes'],
    ['no', 'no'],
    ['nahi', 'no'],
    ['theek nahi hai', 'no'],
    ['correct nahi hai', 'no'],
    ['not right', 'no'],
    ['galat hai', 'no'],
    ['na, four', 'no'],
    ['no, four', 'no'],
    ['नहीं', 'no'],
    ['', 'unclear'],
    ['four', 'unclear'],
    ['hmm what did you say', 'unclear'],
  ] as const)('%j -> %s', (text, expected) => {
    expect(classifyConfirmation(text)).toBe(expected);
  });
});

describe('normalizeSpokenText', () => {
  it('lowercases, strips punctuation and keeps Devanagari', () => {
    expect(normalizeSpokenText('  Haan, THEEK hai!  ')).toBe('haan theek hai');
    expect(normalizeSpokenText('हाँ, जी')).toBe('हाँ जी');
  });
});
