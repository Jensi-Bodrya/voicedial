import { isShortenedNumber, looksLikePhoneValue, normalizeToE164 } from './phone.js';

export interface CsvRow {
  [key: string]: string;
}

export interface ImportMapping {
  phone: string;
  name?: string;
  locale?: string;
  consent?: string;
  custom?: Record<string, string>;
}

export interface RowIssue {
  row: number;
  code: string;
  message: string;
  /** The phone cell as written, so the customer can find and fix it. */
  value?: string;
}

export interface ParsedSheet {
  headers: string[];
  rows: CsvRow[];
  /** Row number of each entry of `rows` as the customer sees it in their spreadsheet. */
  rowNumbers: number[];
  /** Row holding the column names, or 0 when the sheet has none. */
  headerRow: number;
  /** Things the customer may want to check, in plain words. */
  notices: string[];
}

const DELIMITERS = [',', ';', '\t', '|'];

/** Counts delimiters outside quotes on the first lines and keeps the one most lines agree on. */
function sniffDelimiter(text: string): string {
  const perLine = new Map<string, number[]>(DELIMITERS.map((d) => [d, []]));
  let current = new Map<string, number>(DELIMITERS.map((d) => [d, 0]));
  let inQuotes = false;
  let content = false;
  let lines = 0;
  const flush = () => {
    if (content) for (const d of DELIMITERS) perLine.get(d)!.push(current.get(d)!);
    current = new Map(DELIMITERS.map((d) => [d, 0]));
    content = false;
    lines += 1;
  };
  for (let i = 0; i < text.length && lines < 50; i += 1) {
    const ch = text[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      content = true;
    } else if (inQuotes) {
      continue;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      flush();
    } else {
      if (current.has(ch)) current.set(ch, current.get(ch)! + 1);
      if (ch.trim()) content = true;
    }
  }
  flush();
  let best = ',';
  let bestScore = 0;
  for (const d of DELIMITERS) {
    const counts = perLine.get(d)!.filter((count) => count > 0);
    if (!counts.length) continue;
    const frequency = new Map<number, number>();
    for (const count of counts) frequency.set(count, (frequency.get(count) ?? 0) + 1);
    const [mode, lines] = [...frequency].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]!;
    // Lines that agree matter most; among equals, more columns.
    const score = lines * 1000 + Math.min(mode, 999);
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

function parseDelimited(
  text: string,
  delimiter: string,
  literalQuotes: Set<number>,
  quotes = true,
): { records: string[][]; openQuote?: { at: number; record: number } } {
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let atStart = true;
  let quoteAt = -1;
  let quoteRecord = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else inQuotes = false;
      continue;
    }
    if (ch === '"' && quotes && atStart && !literalQuotes.has(i)) {
      inQuotes = true;
      atStart = false;
      field = '';
      quoteAt = i;
      quoteRecord = records.length;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
      atStart = true;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      records.push(row);
      row = [];
      field = '';
      atStart = true;
    } else {
      field += ch;
      if (ch !== ' ' && ch !== '\t') atStart = false;
    }
  }
  if (inQuotes) return { records, openQuote: { at: quoteAt, record: quoteRecord + 1 } };
  if (field !== '' || row.length) {
    row.push(field);
    records.push(row);
  }
  return { records };
}

/**
 * Reads CSV, semicolon, tab or pipe separated text into records, one per spreadsheet row,
 * blank rows included so record N is row N when the file is opened in Excel.
 */
export function readDelimited(input: string): { records: string[][]; notices: string[] } {
  let text = input.replace(/^﻿/, '');
  // Excel writes "sep=;" as a first line it then hides.
  const sep = /^sep=(.)[ \t]*(?:\r\n|\n|\r|$)/i.exec(text);
  if (sep) text = text.slice(sep[0].length);
  const delimiter = sep?.[1] ?? sniffDelimiter(text);
  const literalQuotes = new Set<number>();
  const notices: string[] = [];
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = parseDelimited(text, delimiter, literalQuotes);
    if (!result.openQuote) return { records: result.records, notices };
    literalQuotes.add(result.openQuote.at);
    notices.push(
      `Row ${result.openQuote.record} has a quote mark (") that is never closed, so it was read as plain text. Check that row.`,
    );
  }
  return { records: parseDelimited(text, delimiter, literalQuotes, false).records, notices };
}

const INVISIBLE = /[​-‍⁠﻿]/g;

function clean(cell: string): string {
  return cell.replace(INVISIBLE, '').replace(/ /g, ' ').trim();
}

export function columnLetter(index: number): string {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

function lastFilled(cells: string[]): number {
  for (let i = cells.length - 1; i >= 0; i -= 1) if (cells[i]) return i + 1;
  return 0;
}

const PHONE_HEADER = /phone|mobile|msisdn|e164|whatsapp|\b(tel|cell)\b/i;
const MAYBE_PHONE_HEADER = /contact|number|\bno\b/i;

function isLabel(cell: string): boolean {
  return (
    cell.length <= 120 &&
    !looksLikePhoneValue(cell) &&
    !/^[-+]?[\d.,\s]+%?$/.test(cell) &&
    !/^\d{4}-\d{2}-\d{2}/.test(cell)
  );
}

/**
 * Finds the row of column names. Exports often start with a title or a summary line, and some
 * sheets have no column names at all.
 */
function findHeader(rows: string[][]): { index: number; headerless: boolean } {
  const filled = rows.map((cells) => cells.filter(Boolean));
  const widest = Math.max(...filled.map((cells) => cells.length));
  const wide = filled
    .map((cells, index) => ({ cells, index }))
    .filter(({ cells }) => cells.length >= Math.max(1, Math.ceil(widest / 2)));
  // Column names come before the first phone number; a title above them is narrower.
  const firstData = filled.findIndex((cells) => cells.some(looksLikePhoneValue));
  const headerLike = wide.filter(
    ({ cells, index }) =>
      (firstData < 0 || index < firstData) &&
      cells.filter(isLabel).length >= cells.length * 0.8 &&
      (cells.length === 1 || new Set(cells).size > 1),
  );
  const widestRow = (rows: typeof wide) =>
    rows.reduce<(typeof wide)[number] | undefined>((best, row) => (!best || row.cells.length > best.cells.length ? row : best), undefined);
  const named = widestRow(
    headerLike.filter(({ cells }) => cells.some((cell) => PHONE_HEADER.test(cell) || MAYBE_PHONE_HEADER.test(cell))),
  );
  if (named) return { index: named.index, headerless: false };
  if (firstData >= 0) {
    const labels = widestRow(headerLike);
    return labels ? { index: labels.index, headerless: false } : { index: wide[0]!.index, headerless: true };
  }
  const first = headerLike[0] ?? wide[0]!;
  return { index: first.index, headerless: !headerLike.length };
}

function uniqueHeaders(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((name, index) => {
    const base = name === '__proto__' ? 'proto' : name || `Column ${columnLetter(index)}`;
    let candidate = base;
    for (let k = 2; seen.has(candidate.toLowerCase()); k += 1) candidate = `${base} (${k})`;
    seen.add(candidate.toLowerCase());
    return candidate;
  });
}

/** Turns spreadsheet rows into named columns, wherever the column names are. */
export function parseGrid(records: string[][], numbers: number[] = []): ParsedSheet {
  const entries = records
    .map((cells, i) => ({ cells: cells.map(clean), n: numbers[i] ?? i + 1 }))
    .filter((entry) => entry.cells.some(Boolean));
  if (!entries.length) return { headers: [], rows: [], rowNumbers: [], headerRow: 0, notices: [] };
  const { index, headerless } = findHeader(entries.slice(0, 30).map((entry) => entry.cells));
  const header = headerless ? [] : entries[index]!.cells.slice(0, lastFilled(entries[index]!.cells));
  const body = entries.slice(headerless ? index : index + 1);
  const width = body.reduce((max, entry) => Math.max(max, lastFilled(entry.cells)), header.length);
  const headers = uniqueHeaders(
    Array.from({ length: width }, (_, i) => (header[i] ?? '').replace(/\s+/g, ' ')),
  );
  const notices: string[] = [];
  if (headerless) {
    notices.push('No row of column names was found, so the columns are named Column A, Column B and so on.');
  } else if (index > 0) {
    notices.push(`Column names were read from row ${entries[index]!.n}; the rows above it were skipped.`);
  }
  const headerKey = header.join('\u0001').toLowerCase();
  const rows: CsvRow[] = [];
  const rowNumbers: number[] = [];
  let repeated = 0;
  for (const entry of body) {
    if (!headerless && entry.cells.slice(0, lastFilled(entry.cells)).join('\u0001').toLowerCase() === headerKey) {
      repeated += 1;
      continue;
    }
    const row: CsvRow = {};
    headers.forEach((name, i) => {
      row[name] = entry.cells[i] ?? '';
    });
    rows.push(row);
    rowNumbers.push(entry.n);
  }
  if (repeated) {
    notices.push(
      repeated === 1
        ? 'A repeated row of column names was skipped.'
        : `${repeated} repeated rows of column names were skipped.`,
    );
  }
  return { headers, rows, rowNumbers, headerRow: headerless ? 0 : entries[index]!.n, notices };
}

/**
 * Reads delimited text into named columns. `rowNumbers` gives the spreadsheet row of each record
 * when the text was made from a workbook; otherwise record N is row N.
 */
export function parseCsv(text: string, options: { rowNumbers?: unknown } = {}): ParsedSheet {
  const { records, notices } = readDelimited(text);
  const given = options.rowNumbers;
  const numbers =
    Array.isArray(given) &&
    given.length === records.length &&
    given.every((n) => Number.isInteger(n) && n > 0)
      ? (given as number[])
      : records.map((_, i) => i + 1);
  const sheet = parseGrid(records, numbers);
  return { ...sheet, notices: [...notices, ...sheet.notices] };
}

function phoneCount(rows: CsvRow[], header: string): { phones: number; values: number } {
  let phones = 0;
  let values = 0;
  for (const row of rows.slice(0, 500)) {
    const value = (row[header] ?? '').trim();
    if (!value) continue;
    values += 1;
    if (looksLikePhoneValue(value)) phones += 1;
  }
  return { phones, values };
}

const PERSON_HEADER = /^((full|first|contact|customer|person'?s?|owner'?s?)[ _-]?)?name$/i;
const NOT_A_PERSON_HEADER =
  /compan|organi[sz]ation|business|employer|firm|brand|shop|store|city|town|village|location|address|street|state|province|region|country|district|zip|postal|pin ?code|e-?mail|website|url|\bid\b|number|type|category|industry|status/i;

/** Picks the phone column by its name and, when rows are given, by what its cells actually hold. */
export function detectMapping(headers: string[], rows: CsvRow[] = []): ImportMapping {
  const lower = headers.map((h) => h.toLowerCase());
  const find = (...cands: string[]) => headers[lower.findIndex((h) => cands.some((c) => h.includes(c)))] ?? '';
  const counts = new Map(headers.map((h) => [h, rows.length ? phoneCount(rows, h) : { phones: 0, values: 0 }]));
  const holdsPhones = rows.length
    ? headers.filter((h) => {
        const { phones, values } = counts.get(h)!;
        return phones > 0 && phones * 2 >= values;
      })
    : headers;
  // Among columns that qualify, the one with the most numbers; header order breaks ties.
  const most = (list: string[]) =>
    [...list].sort((a, b) => counts.get(b)!.phones - counts.get(a)!.phones)[0] ?? '';
  const phone =
    most(holdsPhones.filter((h) => PHONE_HEADER.test(h))) ||
    most(holdsPhones.filter((h) => MAYBE_PHONE_HEADER.test(h))) ||
    (rows.length ? most(holdsPhones) : '') ||
    headers.find((h) => PHONE_HEADER.test(h)) ||
    headers.find((h) => MAYBE_PHONE_HEADER.test(h)) ||
    headers[0] ||
    '';
  // A column plainly named for a person wins. Otherwise a header mentioning a name or
  // customer, but not "Company Name", "Customer City" or "Full Address": those are read
  // out as the person's name in the greeting ("Hello, Steinbach").
  const nameColumn =
    headers.find((h) => h !== phone && PERSON_HEADER.test(h.trim())) ??
    headers.find(
      (h) =>
        h !== phone &&
        !NOT_A_PERSON_HEADER.test(h) &&
        ['name', 'customer', 'full'].some((c) => h.toLowerCase().includes(c)),
    );
  return {
    phone,
    name: nameColumn ?? '',
    locale: find('locale', 'language'),
    consent: find('consent', 'optin', 'opt-in'),
  };
}

export interface ImportOptions {
  /** Country assumed for numbers written without a country code. */
  defaultCountry?: 'IN' | 'US';
  /** Reject numbers outside the countries the platform can call. */
  isCallable?: (e164: string) => boolean;
  /** Spreadsheet row of each entry of `rows`; without it the header is taken to be row 1. */
  rowNumbers?: number[];
}

export interface ValidContact {
  /** Spreadsheet row, for messages. */
  row: number;
  /** Position in the rows passed in. */
  index: number;
  phone: string;
  name?: string;
  locale?: string;
  custom: Record<string, string>;
}

export function validateImportRows(
  rows: CsvRow[],
  mapping: ImportMapping,
  suppressedHashes: Set<string>,
  hashPhone: (e164: string) => string,
  options: ImportOptions = {},
): { valid: ValidContact[]; issues: RowIssue[] } {
  const issues: RowIssue[] = [];
  const valid: ValidContact[] = [];
  const seen = new Map<string, number>();
  rows.forEach((row, index) => {
    const n = options.rowNumbers?.[index] ?? index + 2;
    const raw = (row[mapping.phone] ?? '').trim();
    const value = raw.slice(0, 80);
    if (!raw) {
      issues.push({ row: n, code: 'missing_phone', message: 'No phone number in this row' });
      return;
    }
    if (isShortenedNumber(raw)) {
      issues.push({
        row: n,
        code: 'shortened_number',
        message: 'Excel shortened this number, so its digits are lost',
        value,
      });
      return;
    }
    const phone = normalizeToE164(raw, options.defaultCountry ?? 'IN');
    if (!phone) {
      issues.push({ row: n, code: 'malformed_number', message: 'Not a valid phone number', value });
      return;
    }
    if (options.isCallable && !options.isCallable(phone)) {
      issues.push({
        row: n,
        code: 'unsupported_country',
        message: 'Outside the countries VoiceDial can call (US, Canada and India)',
        value,
      });
      return;
    }
    const first = seen.get(phone);
    if (first !== undefined) {
      issues.push({ row: n, code: 'duplicate', message: `Same number as row ${first}`, value });
      return;
    }
    seen.set(phone, n);
    if (suppressedHashes.has(hashPhone(phone))) {
      issues.push({ row: n, code: 'suppressed', message: 'This number asked not to be called', value });
      return;
    }
    valid.push({
      row: n,
      index,
      phone,
      name: mapping.name ? row[mapping.name] : undefined,
      locale: mapping.locale ? row[mapping.locale] : undefined,
      custom: mapping.custom
        ? Object.fromEntries(Object.entries(mapping.custom).map(([k, col]) => [k, row[col] ?? '']))
        : {},
    });
  });
  return { valid, issues };
}
