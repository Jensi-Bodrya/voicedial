import { describe, expect, it } from 'vitest';
import { requireOrg } from './tenant.js';
import { encryptString, decryptString, hmacPhone } from './crypto.js';

describe('tenant isolation helper', () => {
  it('returns 404 when the row belongs to another organisation', () => {
    expect(() => requireOrg({ organisationId: 'org_a' }, 'org_b')).toThrow(/not_found/);
    expect(requireOrg({ organisationId: 'org_a', id: '1' }, 'org_a').id).toBe('1');
  });
});

describe('crypto', () => {
  it('round-trips encryption and hashes phones stably', () => {
    const key = '0123456789abcdef0123456789abcdef';
    const enc = encryptString('+919876543210', key);
    expect(decryptString(enc, key)).toBe('+919876543210');
    expect(hmacPhone('+919876543210', 'hmac')).toBe(hmacPhone('+919876543210', 'hmac'));
    expect(hmacPhone('+919876543210', 'hmac')).not.toBe(hmacPhone('+919811111111', 'hmac'));
  });
});
