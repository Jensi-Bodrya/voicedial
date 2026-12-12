import { describe, expect, it } from 'vitest';
import { filterRows, resultSheet, summarize, type ResultRow } from './campaign-results.js';
import { readContactSheet, toXlsx } from './spreadsheet.js';
import { parseCsv } from '@voice/domain';

const fields = [
  { id: 'rating', label: 'Rating', type: 'rating' },
  { id: 'renew', label: 'Will renew?', type: 'single_choice' },
  { id: 'notes', label: 'Notes', type: 'free_text' },
];
function row(over: Partial<ResultRow>): ResultRow {
  return {
    contactId: over.contactId ?? 'c',
    name: '',
    phone: '+14155550100',
    details: {},
    result: 'reached',
    goalAchieved: null,
    attempts: 1,
    lastCallId: null,
    lastCalledAt: null,
    durationSeconds: null,
    answers: {},
    summary: '',
    sentiment: '',
    flags: [],
    analyzed: true,
    ...over,
  };
}
const rows = [
  row({ contactId: 'a', name: 'Jane', details: { order_id: 'A-1' }, goalAchieved: true, answers: { rating: '5', renew: 'Yes', notes: 'Great' } }),
  row({ contactId: 'b', name: 'Ravi', phone: '+919876501234', goalAchieved: false, answers: { rating: '3', renew: 'No', notes: '' } }),
  row({ contactId: 'c', name: 'Tom', result: 'no_answer', answers: { rating: '', renew: '', notes: '' } }),
  row({ contactId: 'd', name: 'Ana', result: 'not_called', attempts: 0, answers: { rating: '', renew: '', notes: '' } }),
];

describe('campaign results', () => {
  it('summarises outcomes, goal results and answers per question', () => {
    const summary = summarize(rows, fields);
    expect(summary.total).toBe(4);
    expect(summary.byResult).toMatchObject({ reached: 2, no_answer: 1, not_called: 1, busy: 0 });
    expect(summary.reachRate).toBe(0.5);
    expect(summary).toMatchObject({ goalAchieved: 1, goalMeasured: 2 });
    const [rating, renew, notes] = summary.fields;
    expect(rating).toMatchObject({ answered: 2, average: 4, counts: { '5': 1, '3': 1 } });
    expect(renew).toMatchObject({ answered: 2, counts: { Yes: 1, No: 1 }, average: null });
    expect(notes).toMatchObject({ answered: 1, counts: {} });
  });

  it('filters by result, goal, answer and free text', () => {
    expect(filterRows(rows, { result: 'reached' }).map((r) => r.contactId)).toEqual(['a', 'b']);
    expect(filterRows(rows, { goal: 'no' }).map((r) => r.contactId)).toEqual(['b']);
    expect(filterRows(rows, { answers: { renew: 'Yes' } }).map((r) => r.contactId)).toEqual(['a']);
    expect(filterRows(rows, { q: 'a-1' }).map((r) => r.contactId)).toEqual(['a']);
  });

  it('exports the customer columns, then the result, then one column per answer', async () => {
    const sheet = resultSheet(
      { campaign: { id: 'cmp', name: 'Renewals' }, fields, columns: ['order_id'], rows, summary: summarize(rows, fields) },
      rows.slice(0, 1),
    );
    expect(sheet[0]).toEqual([
      'Name', 'Phone', 'order_id', 'Result', 'Goal achieved', 'Flags', 'Attempts', 'Last called (UTC)', 'Duration (s)',
      'Rating', 'Will renew?', 'Notes', 'Summary', 'Sentiment',
    ]);
    expect(sheet[1]).toEqual(['Jane', '+14155550100', 'A-1', 'Reached', 'Yes', '', '1', '', '', '5', 'Yes', 'Great', '', '']);
    // The same sheet survives an Excel round trip, which is also how uploads are read.
    const { csv } = readContactSheet(await toXlsx('Results', sheet));
    expect(parseCsv(csv).rows[0]).toMatchObject({ Name: 'Jane', Phone: '+14155550100', 'Will renew?': 'Yes' });
  });
});

describe('spreadsheet upload', () => {
  it('keeps numeric phone cells as full digits and quotes commas', async () => {
    const ExcelJS = (await import('exceljs')).default;
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Contacts');
    sheet.addRow(['phone', 'name', 'city']);
    sheet.addRow([918888812345, 'Ravi', 'Pune, MH']);
    sheet.addRow([4155550100, 'Jane "JD" Doe', 'SF']);
    const { csv } = readContactSheet(Buffer.from(await workbook.xlsx.writeBuffer()));
    expect(parseCsv(csv).rows).toEqual([
      { phone: '918888812345', name: 'Ravi', city: 'Pune, MH' },
      { phone: '4155550100', name: 'Jane "JD" Doe', city: 'SF' },
    ]);
  });
});
