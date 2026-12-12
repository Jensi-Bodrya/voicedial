import { describe, expect, it } from 'vitest';
import { detectMapping, parseCsv, readDelimited, validateImportRows } from './csv.js';
import { isShortenedNumber, looksLikePhoneValue, normalizeToE164, phoneCandidates } from './phone.js';

describe('phone numbers as people write them in sheets', () => {
  it('drops extensions and takes the first of several numbers', () => {
    expect(normalizeToE164('(204) 833-2500 ext. 5139', 'US')).toBe('+12048332500');
    expect(normalizeToE164('204-833-2500 x12', 'US')).toBe('+12048332500');
    expect(normalizeToE164('+1 204-989-7108, +1 204-989-7102', 'US')).toBe('+12049897108');
    expect(normalizeToE164('98765 43210 / 98765 11111', 'IN')).toBe('+919876543210');
    expect(normalizeToE164('Mobile: 98765 43210', 'IN')).toBe('+919876543210');
  });

  it('repairs what spreadsheets do to numbers', () => {
    expect(normalizeToE164('2045550100.0', 'US')).toBe('+12045550100');
    expect(normalizeToE164('9,876,543,210', 'IN')).toBe('+919876543210');
    expect(normalizeToE164('+91 (0) 98765 43210', 'US')).toBe('+919876543210');
    expect(normalizeToE164('091 98765 43210', 'US')).toBe('+919876543210');
    expect(normalizeToE164('011 91 98765 43210', 'US')).toBe('+919876543210');
    expect(isShortenedNumber('9.18889E+11')).toBe(true);
    expect(isShortenedNumber('918888912345')).toBe(false);
  });

  it('rejects text that is not a number', () => {
    expect(normalizeToE164('N/A', 'US')).toBeNull();
    expect(normalizeToE164('07700 900123', 'US')).toBeNull();
    expect(phoneCandidates('')).toEqual([]);
    expect(looksLikePhoneValue('ORD-10012345')).toBe(false);
    expect(looksLikePhoneValue('1910 Pembina Hwy, Winnipeg, MB R3T 6J1')).toBe(false);
    expect(looksLikePhoneValue('(204) 555-0101 ext. 4')).toBe(true);
  });
});

describe('reading a contact sheet', () => {
  it('finds the column names below a title and keeps spreadsheet row numbers', () => {
    const csv = 'Gym · Manitoba\n222 leads · 201 with phone\n\n#,Business Name,Phone\n1,Shapes,(204) 989-7050\n\n2,B90,(204) 833-2500\n';
    const sheet = parseCsv(csv);
    expect(sheet.headerRow).toBe(4);
    expect(sheet.headers).toEqual(['#', 'Business Name', 'Phone']);
    expect(sheet.rowNumbers).toEqual([5, 7]);
    expect(sheet.notices).toEqual(['Column names were read from row 4; the rows above it were skipped.']);
  });

  it('uses the row numbers given for a sheet read from a workbook', () => {
    const sheet = parseCsv('phone,name\n4155550100,Jane', { rowNumbers: [3, 9] });
    expect(sheet.rowNumbers).toEqual([9]);
    expect(parseCsv('phone,name\n4155550100,Jane', { rowNumbers: [1] }).rowNumbers).toEqual([2]);
  });

  it('names columns when a sheet has no row of column names', () => {
    const sheet = parseCsv('Jane,4155550100,SF\nRavi,9812300000,Pune');
    expect(sheet.headerRow).toBe(0);
    expect(sheet.headers).toEqual(['Column A', 'Column B', 'Column C']);
    expect(sheet.rows).toHaveLength(2);
    expect(detectMapping(sheet.headers, sheet.rows).phone).toBe('Column B');
  });

  it('keeps every column when names repeat or are missing', () => {
    const sheet = parseCsv('Phone,,phone,Notes\n4155550100,x,4155550199,a,extra\n');
    expect(sheet.headers).toEqual(['Phone', 'Column B', 'phone (2)', 'Notes', 'Column E']);
    expect(sheet.rows[0]).toEqual({ Phone: '4155550100', 'Column B': 'x', 'phone (2)': '4155550199', Notes: 'a', 'Column E': 'extra' });
  });

  it('skips column names repeated down the sheet, as page-by-page exports do', () => {
    const sheet = parseCsv('phone,name\n4155550100,Jane\nphone,name\n4155550101,Tom\n');
    expect(sheet.rows.map((row) => row.name)).toEqual(['Jane', 'Tom']);
    expect(sheet.notices).toContain('A repeated row of column names was skipped.');
  });

  it('guesses the separator and honours the one Excel names', () => {
    expect(readDelimited('a;b;c\n1,5;2;3\n').records).toEqual([['a', 'b', 'c'], ['1,5', '2', '3']]);
    expect(readDelimited('a\tb\n1\t2').records).toEqual([['a', 'b'], ['1', '2']]);
    expect(readDelimited('sep=|\na|b,c\n').records).toEqual([['a', 'b,c']]);
  });

  it('picks the phone column with the most numbers', () => {
    const rows = [
      { Phone: '(204) 989-7050', WhatsApp: '', 'Other Numbers': '+1 204-989-7108, +1 204-989-7102' },
      { Phone: '(204) 221-3135', WhatsApp: '+1 204 555 0100', 'Other Numbers': '' },
      { Phone: '(204) 833-2500 ext. 5139', WhatsApp: '', 'Other Numbers': '' },
    ];
    expect(detectMapping(['WhatsApp', 'Other Numbers', 'Phone'], rows).phone).toBe('Phone');
  });
});

describe('row problems the customer can fix', () => {
  it('says what is wrong with each row and where', () => {
    const sheet = parseCsv('title\n\nphone,name\n(204) 989-7050,A\n,B\n9.18889E+11,C\nnot a number,D\n204-989-7050,E\n+447700900123,F');
    const result = validateImportRows(sheet.rows, detectMapping(sheet.headers, sheet.rows), new Set(), (p) => p, {
      defaultCountry: 'US',
      rowNumbers: sheet.rowNumbers,
      isCallable: (p) => /^\+1\d{10}$/.test(p),
    });
    expect(result.valid).toEqual([expect.objectContaining({ row: 4, index: 0, phone: '+12049897050', name: 'A' })]);
    expect(result.issues).toEqual([
      { row: 5, code: 'missing_phone', message: 'No phone number in this row' },
      { row: 6, code: 'shortened_number', message: 'Excel shortened this number, so its digits are lost', value: '9.18889E+11' },
      { row: 7, code: 'malformed_number', message: 'Not a valid phone number', value: 'not a number' },
      { row: 8, code: 'duplicate', message: 'Same number as row 4', value: '204-989-7050' },
      { row: 9, code: 'unsupported_country', message: 'Outside the countries VoiceDial can call (US, Canada and India)', value: '+447700900123' },
    ]);
  });
});

describe('finding the column names', () => {
  it('prefers the full row of names over a title above it', () => {
    expect(parseCsv('Customer list\n\nPerson,Reach\nJane,4155550100').headers).toEqual(['Person', 'Reach']);
    expect(parseCsv('201 with phone\nphone,name\n4155550100,Jane').headers).toEqual(['phone', 'name']);
  });

  it('does not take a row of contacts without a phone for the column names', () => {
    const sheet = parseCsv('Name,Phone,City\nAnn,,Pune\nBo,4155550100,SF');
    expect(sheet.headerRow).toBe(1);
    expect(sheet.rows.map((row) => row.Name)).toEqual(['Ann', 'Bo']);
  });
});

describe('the name column', () => {
  it('reads the person, never the place or the company', () => {
    expect(detectMapping(['Phone', 'Customer City', 'Contact Name']).name).toBe('Contact Name');
    expect(detectMapping(['Phone', 'Full Address', 'Name']).name).toBe('Name');
    expect(detectMapping(['Phone', 'Business Name', 'City']).name).toBe('');
    expect(detectMapping(['Phone', 'Customer ID', 'Customer']).name).toBe('Customer');
    expect(detectMapping(['phone', 'first_name']).name).toBe('first_name');
  });
});
