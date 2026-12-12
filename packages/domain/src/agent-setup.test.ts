import { describe, expect, it } from 'vitest';
import { CUSTOMER_FEEDBACK_GOAL } from '@voice/contracts';
import { agentBusinessFixture } from '@voice/test-fixtures';
import { agentDraftErrors } from './agent-setup.js';

const complete = {
  identity: 'Feedback assistant',
  business: agentBusinessFixture,
  goal: CUSTOMER_FEEDBACK_GOAL,
  disclosure: { required: true, disableable: false },
};
describe('agent setup requirements', () => {
  it('accepts a complete brief', () => expect(agentDraftErrors(complete)).toEqual([]));
  it('rejects a name-only legacy draft', () =>
    expect(
      agentDraftErrors({ identity: 'Assistant', goal: CUSTOMER_FEEDBACK_GOAL }),
    ).not.toHaveLength(0));
  it.each([
    'businessName',
    'businessDetails',
    'audience',
    'objective',
    'successCriteria',
    'handoff',
    'instructions',
  ])('requires %s', (key) => {
    expect(
      agentDraftErrors({ ...complete, business: { ...agentBusinessFixture, [key]: ' ' } }).length,
    ).toBeGreaterThan(0);
  });
  it('does not allow disabling disclosure', () =>
    expect(
      agentDraftErrors({ ...complete, disclosure: { required: true, disableable: true } }),
    ).toContain('AI disclosure must stay on.'));
});
