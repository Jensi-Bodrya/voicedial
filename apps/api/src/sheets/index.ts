import { readDelimited } from '@voice/domain';
import { SheetReadError } from './errors.js';
import { readHtmlTables, readSpreadsheetMl } from './markup.js';
import { readOds } from './ods.js';
import { readOoxml } from './ooxml.js';
import { decodeText, looksBinary } from './text.js';
import type { ReadOptions, SheetRow, WorkbookData } from './types.js';
import { CompoundFile, PASSWORD_PROTECTED, readXls } from './xls.js';
import { Zip } from './zip.js';

export { SheetReadError } from './errors.js';
export type { SheetGrid, SheetRow, WorkbookData } from './types.js';

const NOT_A_SPREADSHEET =
  'This file is not a spreadsheet we can read. Upload an Excel (.xlsx or .xls), OpenDocument (.ods), CSV or tab-separated file.';

const SAVE_AS = (what: string) =>
  `This is ${what}, not a spreadsheet. Put the contacts in Excel or Google Sheets and upload them as .xlsx or .csv.`;

function readZip(data: Buffer, options: ReadOptions, depth: number): WorkbookData {
  const zip = new Zip(data);
  const names = zip.names();
  if (!names.length) throw new SheetReadError(NOT_A_SPREADSHEET);
  if (names.some((name) => /^\/?xl\//i.test(name) || /workbook\.(xml|bin)$/i.test(name))) return readOoxml(zip, options);
  const mimetype = zip.text('mimetype')?.trim() ?? '';
  if (/opendocument\.spreadsheet/.test(mimetype) || (!mimetype && zip.has('content.xml'))) return readOds(zip, options);
  if (/opendocument\.text/.test(mimetype) || names.some((name) => /^word\//i.test(name))) throw new SheetReadError(SAVE_AS('a text document'));
  if (/opendocument\.presentation/.test(mimetype) || names.some((name) => /^ppt\//i.test(name))) throw new SheetReadError(SAVE_AS('a presentation'));
  if (names.some((name) => /^Index\/.*\.iwa$/i.test(name) || /(^|\/)Index\.zip$/i.test(name))) {
    throw new SheetReadError('Apple Numbers files cannot be read directly. In Numbers choose File → Export To → Excel (or CSV), then upload that file.');
  }
  // A spreadsheet that was zipped before sending.
  const inner = names.filter((name) => /\.(xlsx|xlsm|xls|ods|csv|tsv|txt)$/i.test(name) && !/(^|\/)(__MACOSX|\.)/.test(name));
  if (depth === 0 && inner.length === 1) {
    const content = zip.read(inner[0]!);
    if (content?.length) return readWorkbook(content, options, depth + 1);
  }
  if (depth === 0 && inner.length > 1) {
    throw new SheetReadError('This zip file holds several spreadsheets. Unzip it and upload one spreadsheet at a time.');
  }
  throw new SheetReadError(NOT_A_SPREADSHEET);
}

function readCompound(data: Buffer, options: ReadOptions): WorkbookData {
  const file = new CompoundFile(data);
  if (file.has('EncryptedPackage') || file.has('EncryptionInfo')) throw new SheetReadError(PASSWORD_PROTECTED);
  if (file.stream('Workbook') || file.stream('Book')) return readXls(file, options);
  if (file.has('WordDocument')) throw new SheetReadError(SAVE_AS('a Word document'));
  if (file.has('PowerPoint Document')) throw new SheetReadError(SAVE_AS('a PowerPoint presentation'));
  throw new SheetReadError(NOT_A_SPREADSHEET);
}

function readText(data: Buffer, options: ReadOptions): WorkbookData {
  const text = decodeText(data);
  if (looksBinary(text)) throw new SheetReadError(NOT_A_SPREADSHEET);
  const start = text.trimStart().slice(0, 4000);
  if (/^\{\\rtf/.test(start)) throw new SheetReadError(SAVE_AS('a rich text document'));
  if (start.startsWith('<')) {
    if (/urn:schemas-microsoft-com:office:spreadsheet/i.test(start) || /<([\w.-]+:)?Workbook\b/.test(start)) {
      return readSpreadsheetMl(text, options);
    }
    if (/<table\b/i.test(text)) return readHtmlTables(text, options);
    throw new SheetReadError('This web page has no table of contacts in it. Upload the contacts as .xlsx or .csv.');
  }
  const { records, notices } = readDelimited(text);
  const rows: SheetRow[] = [];
  let truncated = false;
  for (let i = 0; i < records.length; i += 1) {
    const cells = records[i]!.map((cell) => cell.trim());
    if (!cells.some(Boolean)) continue;
    if (rows.length >= options.maxRows) {
      truncated = true;
      break;
    }
    rows.push({ n: i + 1, cells });
  }
  return { sheets: [{ name: 'Sheet1', hidden: false, rows, ...(truncated ? { truncated } : {}) }], notices };
}

const CFB = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/** Reads any spreadsheet a customer is likely to have, recognised by its content, not its name. */
export function readWorkbook(data: Buffer, options: ReadOptions, depth = 0): WorkbookData {
  if (!data.length) throw new SheetReadError('This file is empty.');
  try {
    if (data[0] === 0x50 && data[1] === 0x4b && [3, 5, 7].includes(data[2]!)) return readZip(data, options, depth);
    if (data.subarray(0, 8).equals(CFB)) return readCompound(data, options);
    const head = data.subarray(0, 8).toString('latin1');
    if (head.startsWith('%PDF')) throw new SheetReadError(SAVE_AS('a PDF'));
    if (/^(\x89PNG|\xff\xd8\xff|GIF8|RIFF|II\*\x00|MM\x00\*)/.test(head)) throw new SheetReadError(SAVE_AS('an image'));
    if (head.startsWith('bplist')) throw new SheetReadError(NOT_A_SPREADSHEET);
    return readText(data, options);
  } catch (error) {
    if (error instanceof SheetReadError) throw error;
    // An unexpected layout inside an otherwise recognised file.
    throw new SheetReadError(
      'This file could not be read. It may be damaged or saved in an unusual way. Open it in Excel or Google Sheets, save it as .xlsx or .csv, and upload it again.',
    );
  }
}
