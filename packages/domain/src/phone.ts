// "ext. 5139", "x12", "#2" at the end of a number.
const EXTENSION = /\s*(?:ext(?:ension)?\.?|x|#)\s*[:.]?\s*\d{1,6}\s*$/i;
// A cell that is one formatted number, including "9,876,543,210" from a number column.
const ONE_NUMBER = /^[\d\s()+.\-/,]+$/;
// One number, optionally labelled: "+1 204-555-0100", "Mobile: 98765 43210".
const PHONE_ONLY = /^(?:[a-z]{1,10}\s*[:.]\s*)?[\d\s()+.-]+$/i;

function digitCount(value: string) {
  return value.replace(/\D/g, '').length;
}

/** Excel shows long numbers as 9.19E+11 and CSV exports keep that text, so the digits are gone. */
export function isShortenedNumber(raw: string): boolean {
  return /^\s*\d(?:[.,]\d+)?e\+?\d{1,2}\s*$/i.test(raw);
}

/**
 * The numbers a cell holds, best first: the whole cell when it is one formatted number, otherwise
 * each number of a list such as "+1 204-555-0100, +1 204-555-0199". Extensions are dropped.
 */
export function phoneCandidates(raw: string): string[] {
  const value = raw
    .replace(/[  -​ ⁠﻿]/g, ' ')
    .replace(/\(0\)/g, '')
    .trim()
    // 2045550100.0 from a spreadsheet number column.
    .replace(/^(\+?\d+)\.0+$/, '$1');
  if (!value) return [];
  const whole = value.replace(EXTENSION, '');
  if (ONE_NUMBER.test(whole) && digitCount(whole) >= 8 && digitCount(whole) <= 15) return [whole];
  return value
    .split(/[,;|/\n\r&]+|\s+(?:or|and)\s+/i)
    .map((piece) => piece.replace(EXTENSION, '').trim())
    .filter((piece) => digitCount(piece) >= 8 && digitCount(piece) <= 15);
}

/** Whether a cell holds a phone number rather than, say, an order id or an address. */
export function looksLikePhoneValue(raw: string): boolean {
  return phoneCandidates(raw).some((candidate) => PHONE_ONLY.test(candidate));
}

function normalizeOne(raw: string, defaultCountry: string): string | null {
  let n = raw.replace(/[^\d+]/g, '');
  if (!n) return null;
  if (n.startsWith('00')) n = `+${n.slice(2)}`;
  let result: string;
  if (n.startsWith('+')) {
    result = `+${n.slice(1).replace(/\D/g, '')}`;
  } else {
    const d = n.replace(/\D/g, '');
    // A full number with its country code but no +, whatever the default country is.
    if (d.length === 12 && d.startsWith('91')) result = `+${d}`;
    else if (d.length === 13 && d.startsWith('091')) result = `+${d.slice(1)}`;
    else if (d.length === 11 && d.startsWith('1')) result = `+${d}`;
    else if (defaultCountry === 'IN' && d.length === 10) result = `+91${d}`;
    else if (defaultCountry === 'IN' && d.length === 11 && d.startsWith('0')) result = `+91${d.slice(1)}`;
    // US/Canada (NANP): 10 digits; 011 is how Americans dial abroad.
    else if (defaultCountry === 'US' && d.length === 10) result = `+1${d}`;
    else if (defaultCountry === 'US' && d.startsWith('011')) result = `+${d.slice(3)}`;
    else result = `+${d}`;
  }
  return isValidE164(result) ? result : null;
}

export function normalizeToE164(raw: string, defaultCountry = 'IN'): string | null {
  for (const candidate of phoneCandidates(raw)) {
    const phone = normalizeOne(candidate, defaultCountry);
    if (phone) return phone;
  }
  return null;
}

export function isValidE164(value: string): boolean {
  return /^\+[1-9]\d{7,14}$/.test(value);
}

/** Seed / fixture numbers that must never be dialed on a live Exotel account. */
export const PLACEHOLDER_CALLEES = new Set([
  '+910000000000',
  '+919876543210',
  '+919812345678',
  '+919900112233',
]);

export function isPlaceholderCallee(e164: string): boolean {
  return PLACEHOLDER_CALLEES.has(e164);
}

export function isAllowlistedCallee(e164: string, allowlistCsv: string | undefined): boolean {
  const raw = (allowlistCsv ?? '').trim();
  if (!raw) return true;
  const allowed = raw.split(/[\s,]+/).map((n) => n.trim()).filter(Boolean);
  return allowed.includes(e164);
}
