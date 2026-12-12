// exceljs is large; load it only when an export runs, not on every cold start.
const loadExcel = async () => (await import('exceljs')).default;
import { looksLikePhoneValue } from '@voice/domain';
import { readWorkbook, SheetReadError, type SheetGrid } from './sheets/index.js';

export { SheetReadError } from './sheets/index.js';

export const MAX_SHEET_BYTES = 3 * 1024 * 1024;
export const MAX_SHEET_ROWS = 20000;

// Quoting every separator a reader might guess keeps the text unambiguous for any CSV reader.
function csvCell(value: string): string {
  return /[",;\t|\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function toCsv(rows: string[][]): string {
  return rows.map((row) => row.map(csvCell).join(',')).join('\n');
}

export type ContactSheet = {
  /** The chosen sheet as comma-separated text, one line per non-empty row. */
  csv: string;
  /** Spreadsheet row number of each CSV line, so problems can point at the right row. */
  rowNumbers: number[];
  sheet: string;
  /** Every sheet with something in it, for choosing another one. */
  sheets: string[];
  notices: string[];
};

function phoneCells(sheet: SheetGrid): number {
  let count = 0;
  for (const row of sheet.rows.slice(0, 300)) for (const cell of row.cells) if (cell && looksLikePhoneValue(cell)) count += 1;
  return count;
}

/**
 * Reads an uploaded contact sheet in any format and picks the sheet that holds the contacts:
 * the one asked for, else the visible sheet with the most phone numbers.
 */
export function readContactSheet(data: Buffer, requested?: string): ContactSheet {
  const workbook = readWorkbook(data, { maxRows: MAX_SHEET_ROWS + 1000 });
  const withData = workbook.sheets.filter((sheet) => sheet.rows.length);
  if (!withData.length) throw new SheetReadError('This file has no data in it. Check that the contacts are on the first sheet and saved, then upload it again.');
  const ranked = withData
    .map((sheet, order) => ({ sheet, order, phones: phoneCells(sheet) }))
    .sort((a, b) => Number(a.sheet.hidden) - Number(b.sheet.hidden) || b.phones - a.phones || a.order - b.order);
  const chosen = withData.find((sheet) => sheet.name === requested) ?? ranked[0]!.sheet;
  if (chosen.truncated) {
    throw new SheetReadError(`This sheet has more than ${MAX_SHEET_ROWS.toLocaleString('en-US')} rows. Split it into smaller files and upload each as its own list.`);
  }
  const width = chosen.rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
  const csv = toCsv(chosen.rows.map((row) => Array.from({ length: width }, (_, i) => row.cells[i] ?? '')));
  const notices = [...workbook.notices];
  if (chosen.hidden) notices.push(`The sheet "${chosen.name}" is hidden in the file.`);
  return { csv, rowNumbers: chosen.rows.map((row) => row.n), sheet: chosen.name, sheets: withData.map((sheet) => sheet.name), notices };
}

export async function toXlsx(sheetName: string, rows: string[][]): Promise<Buffer> {
  const workbook = new (await loadExcel()).Workbook();
  const sheet = workbook.addWorksheet(sheetName.slice(0, 31) || 'Results');
  rows.forEach((row) => sheet.addRow(row));
  const header = sheet.getRow(1);
  header.font = { bold: true };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.columns.forEach((column, i) => {
    const longest = Math.max(...rows.map((row) => (row[i] ?? '').length), 8);
    column.width = Math.min(longest + 2, 60);
  });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
