import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword, newSessionId } from './index.js';

describe('password hashing', () => {
  it('verifies a hash and rejects a wrong password', () => {
    const stored = hashPassword('demo-password');
    expect(verifyPassword('demo-password', stored)).toBe(true);
    expect(verifyPassword('nope', stored)).toBe(false);
    expect(newSessionId()).toHaveLength(48);
  });
});
