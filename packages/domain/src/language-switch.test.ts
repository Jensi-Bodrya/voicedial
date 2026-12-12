import { describe, expect, it } from 'vitest';
import { explicitLanguageRequest } from './language-switch.js';

describe('explicit language requests', () => {
  it.each([
    ['Please speak in English', 'en-IN'],
    ['hindi mein baat karo', 'hi-IN'],
    ['हिंदी में बोलिए', 'hi-IN'],
    ['can you talk in gujarati', 'gu-IN'],
    ['I don’t understand english', undefined],
    ["I don't understand English", 'hi-IN'],
    ['mujhe hindi nahi aati', 'en-IN'],
    ['ગુજરાતી માં વાત કરો', 'gu-IN'],
  ])('%s → %s', (text, expected) => {
    expect(explicitLanguageRequest(text)).toBe(expected);
  });

  it('does not switch when a language is only mentioned', () => {
    expect(explicitLanguageRequest('my hindi teacher called')).toBeUndefined();
    expect(explicitLanguageRequest('the english version of the app')).toBeUndefined();
  });
});
