import { describe, expect, it } from 'vitest';
import { parseCallSummary } from './summary.js';

describe('call summary', () => {
  it('keeps a clean summary and normalises sentiment and topics', () => {
    expect(
      parseCallSummary({ summary: ' Caller confirmed the order. ', sentiment: 'POSITIVE', topics: ['cod', '', 7, 'delivery'] }),
    ).toEqual({ summary: 'Caller confirmed the order.', sentiment: 'positive', topics: ['cod', 'delivery'] });
    expect(parseCallSummary({ summary: 'x', sentiment: 'angry' })?.sentiment).toBe('neutral');
    expect(parseCallSummary({})).toBeNull();
  });
});
