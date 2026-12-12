import { SheetReadError } from './errors.js';
import {
  GridBuilder,
  columnIndex,
  formatNumber,
  formatSerialDate,
  numberKind,
  type ReadOptions,
  type WorkbookData,
} from './types.js';
import { attr, decodeEntities, decodeOoxmlEscapes, elements, first, runText } from './xml.js';
import type { Zip } from './zip.js';

type Rel = { id: string; type: string; target: string };

function dirname(path: string) {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
}

/** Resolves a relationship target, which writers give as relative or as absolute from the root. */
function resolve(base: string, target: string): string {
  const parts = (target.startsWith('/') ? target.slice(1) : base ? `${base}/${target}` : target).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
}

function relationships(zip: Zip, part: string): Rel[] {
  const relsPath = `${dirname(part) ? `${dirname(part)}/` : ''}_rels/${part.split('/').pop()}.rels`;
  const xml = zip.text(relsPath);
  if (!xml) return [];
  const base = dirname(part);
  const rels: Rel[] = [];
  for (const rel of elements(xml, 'Relationship')) {
    if (/external/i.test(attr(rel.attrs, 'TargetMode') ?? '')) continue;
    const target = attr(rel.attrs, 'Target');
    if (!target) continue;
    rels.push({ id: attr(rel.attrs, 'Id') ?? '', type: attr(rel.attrs, 'Type') ?? '', target: resolve(base, target) });
  }
  return rels;
}

const byType = (rels: Rel[], suffix: string) => rels.find((rel) => rel.type.endsWith(`/${suffix}`));

function sharedStrings(zip: Zip, path: string | undefined): string[] {
  const xml = path ? zip.text(path) : null;
  if (!xml) return [];
  return Array.from(elements(xml, 'si'), (si) => runText(si.inner));
}

type Styles = { formats: Map<number, string>; xfs: number[] };

function styles(zip: Zip, path: string | undefined): Styles {
  const formats = new Map<number, string>();
  const xfs: number[] = [];
  const xml = path ? zip.text(path) : null;
  if (!xml) return { formats, xfs };
  for (const fmt of elements(xml, 'numFmt')) {
    const id = Number(attr(fmt.attrs, 'numFmtId'));
    const code = attr(fmt.attrs, 'formatCode');
    if (Number.isFinite(id) && code !== undefined) formats.set(id, code);
  }
  const cellXfs = first(xml, 'cellXfs');
  if (cellXfs) for (const xf of elements(cellXfs.inner, 'xf')) xfs.push(Number(attr(xf.attrs, 'numFmtId') ?? 0) || 0);
  return { formats, xfs };
}

function cellNumber(raw: string, style: number, s: Styles, date1904: boolean): string {
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value)) return decodeEntities(raw).trim();
  const id = s.xfs[style] ?? 0;
  const kind = numberKind(id, s.formats.get(id));
  if (kind === 'number') return formatNumber(value);
  if (kind === 'percent') return `${formatNumber(value * 100)}%`;
  return formatSerialDate(value, date1904, kind);
}

function isoDate(raw: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::(\d{2}))?)?/.exec(raw.trim());
  if (!match) return raw.trim();
  if (!match[2] || (match[2] === '00:00' && (!match[3] || match[3] === '00'))) return match[1]!;
  return `${match[1]} ${match[2]}${match[3] && match[3] !== '00' ? `:${match[3]}` : ''}`;
}

function readWorksheet(
  xml: string,
  strings: string[],
  s: Styles,
  date1904: boolean,
  options: ReadOptions,
): { grid: GridBuilder; formulasWithoutResult: number } {
  const grid = new GridBuilder(options.maxRows);
  let formulasWithoutResult = 0;
  const data = first(xml, 'sheetData');
  if (data) {
    let rowNumber = 0;
    rows: for (const row of elements(data.inner, 'row')) {
      rowNumber = Number(attr(row.attrs, 'r')) || rowNumber + 1;
      let col = 0;
      for (const cell of elements(row.inner, 'c')) {
        const ref = attr(cell.attrs, 'r');
        const letters = ref ? /^\$?([A-Za-z]{1,3})/.exec(ref)?.[1] : undefined;
        col = letters ? columnIndex(letters) : col + 1;
        const type = attr(cell.attrs, 't') ?? 'n';
        const v = first(cell.inner, 'v')?.inner;
        const inline = first(cell.inner, 'is');
        let value = '';
        if (type === 's') value = strings[Number(v)] ?? '';
        else if (type === 'inlineStr' || (inline && v === undefined)) value = inline ? runText(inline.inner) : '';
        else if (v === undefined) value = '';
        else if (type === 'str' || type === 'e') value = decodeOoxmlEscapes(decodeEntities(v));
        else if (type === 'b') value = v.trim() === '1' || /^true$/i.test(v.trim()) ? 'TRUE' : 'FALSE';
        else if (type === 'd') value = isoDate(decodeEntities(v));
        else value = cellNumber(v, Number(attr(cell.attrs, 's') ?? 0) || 0, s, date1904);
        if (v === undefined && !inline && /<([\w.-]+:)?f[\s/>]/.test(cell.inner)) formulasWithoutResult += 1;
        if (!grid.set(rowNumber, col, value.trim())) break rows;
      }
    }
  }
  for (const merge of elements(xml, 'mergeCell')) {
    const ref = /^\$?([A-Z]{1,3})\$?(\d+):\$?([A-Z]{1,3})\$?(\d+)$/i.exec(attr(merge.attrs, 'ref') ?? '');
    if (ref) grid.fillMergedDown(Number(ref[2]), Number(ref[4]), columnIndex(ref[1]!), columnIndex(ref[3]!));
  }
  return { grid, formulasWithoutResult };
}

/** Reads .xlsx, .xlsm and .xltx workbooks, including ones written by tools other than Excel. */
export function readOoxml(zip: Zip, options: ReadOptions): WorkbookData {
  const names = zip.names();
  const office = byType(relationships(zip, ''), 'officeDocument')?.target;
  const workbookPath =
    [office, 'xl/workbook.xml'].find((path) => path && zip.has(path)) ??
    names.find((name) => /(^|\/)workbook\.xml$/i.test(name));
  if (!workbookPath || /\.bin$/i.test(workbookPath)) {
    if (names.some((name) => /workbook\.bin$/i.test(name))) {
      throw new SheetReadError('Excel Binary Workbooks (.xlsb) cannot be read. In Excel choose File → Save As → Excel Workbook (.xlsx), then upload that file.');
    }
    throw new SheetReadError('This file is not a spreadsheet. Upload an Excel (.xlsx or .xls), OpenDocument (.ods) or CSV file.');
  }
  const workbook = zip.text(workbookPath) ?? '';
  const rels = relationships(zip, workbookPath);
  const base = dirname(workbookPath);
  const date1904 = /<([\w.-]+:)?workbookPr\b[^>]*\bdate1904\s*=\s*["'](1|true)["']/i.test(workbook);
  const strings = sharedStrings(zip, byType(rels, 'sharedStrings')?.target ?? resolve(base, 'sharedStrings.xml'));
  const style = styles(zip, byType(rels, 'styles')?.target ?? resolve(base, 'styles.xml'));

  let sheetParts = Array.from(elements(workbook, 'sheet'), (sheet, index) => {
    const rel = rels.find((r) => r.id === attr(sheet.attrs, 'id'));
    return {
      name: attr(sheet.attrs, 'name') ?? `Sheet${index + 1}`,
      hidden: /hidden/i.test(attr(sheet.attrs, 'state') ?? ''),
      path: rel?.target ?? resolve(base, `worksheets/sheet${index + 1}.xml`),
      worksheet: !rel || rel.type.endsWith('/worksheet'),
    };
  }).filter((part) => part.worksheet);
  if (!sheetParts.length) {
    sheetParts = names
      .filter((name) => /worksheets\/[^/]+\.xml$/i.test(name))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
      .map((path, index) => ({ name: `Sheet${index + 1}`, hidden: false, path, worksheet: true }));
  }

  const notices: string[] = [];
  let formulas = 0;
  const sheets = sheetParts.flatMap((part) => {
    const xml = zip.text(part.path);
    if (xml === null) {
      notices.push(`The sheet "${part.name}" is missing from the file and was skipped.`);
      return [];
    }
    const { grid, formulasWithoutResult } = readWorksheet(xml, strings, style, date1904, options);
    formulas += formulasWithoutResult;
    return [grid.build(part.name, part.hidden)];
  });
  if (formulas) {
    notices.push(
      `${formulas.toLocaleString('en-US')} cells hold formulas that were never calculated, so they read as empty. Open the file in Excel or Google Sheets, save it, and upload it again to include them.`,
    );
  }
  return { sheets, notices };
}
