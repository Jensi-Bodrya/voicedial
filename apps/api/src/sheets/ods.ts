import { SheetReadError } from './errors.js';
import { GridBuilder, formatDateParts, formatNumber, type ReadOptions, type WorkbookData } from './types.js';
import { attr, decodeEntities, elements } from './xml.js';
import type { Zip } from './zip.js';

/** Text of a cell's paragraphs, keeping the spaces, tabs and line breaks ODF stores as elements. */
function paragraphText(inner: string): string {
  const lines: string[] = [];
  for (const p of elements(inner, 'p')) {
    const text = p.inner
      .replace(/<([\w.-]+:)?s\b([^>]*)\/>/g, (_, _prefix, attrs: string) => ' '.repeat(Number(attr(attrs, 'c') ?? 1) || 1))
      .replace(/<([\w.-]+:)?tab\b[^>]*\/>/g, '\t')
      .replace(/<([\w.-]+:)?line-break\b[^>]*\/>/g, '\n')
      .replace(/<[^>]+>/g, '');
    lines.push(decodeEntities(text));
  }
  return lines.join('\n');
}

function cellValue(attrs: string, inner: string): string {
  const type = attr(attrs, 'value-type');
  if (type === 'float' || type === 'currency' || type === 'percentage') {
    const value = Number(attr(attrs, 'value'));
    if (Number.isFinite(value)) return type === 'percentage' ? `${formatNumber(value * 100)}%` : formatNumber(value);
  }
  if (type === 'date') {
    const match = /^(-?\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(attr(attrs, 'date-value') ?? '');
    if (match) {
      const [, y, m, d, H, M, S] = match.map(Number);
      return formatDateParts({ y: y!, m: m!, d: d!, H: H || 0, M: M || 0, S: Math.floor(S || 0) }, 'datetime');
    }
  }
  if (type === 'boolean') return /^true$/i.test(attr(attrs, 'boolean-value') ?? '') ? 'TRUE' : 'FALSE';
  return paragraphText(inner);
}

/** Reads OpenDocument spreadsheets (.ods) from LibreOffice, OpenOffice and Google Sheets. */
export function readOds(zip: Zip, options: ReadOptions): WorkbookData {
  const xml = zip.text('content.xml');
  if (!xml) throw new SheetReadError('This OpenDocument file has no spreadsheet in it. Open it in LibreOffice and save it as .ods or .xlsx.');
  const cellPattern = /<([\w.-]+:)?(table-cell|covered-table-cell)(?=[\s/>])([^>]*?)(\/?)>/g;
  const sheets = [];
  for (const table of elements(xml, 'table')) {
    const grid = new GridBuilder(options.maxRows);
    const merges: Array<[number, number, number]> = [];
    let rowNumber = 0;
    rows: for (const row of elements(table.inner, 'table-row')) {
      const rowRepeat = Math.max(1, Number(attr(row.attrs, 'number-rows-repeated')) || 1);
      const values: Array<[number, string]> = [];
      let col = 0;
      cellPattern.lastIndex = 0;
      for (let match = cellPattern.exec(row.inner); match; match = cellPattern.exec(row.inner)) {
        const [whole, prefix = '', kind, attrs = '', selfClosing] = match;
        let inner = '';
        if (!selfClosing) {
          const close = `</${prefix}${kind}>`;
          const closeAt = row.inner.indexOf(close, match.index + whole.length);
          const end = closeAt < 0 ? row.inner.length : closeAt;
          inner = row.inner.slice(match.index + whole.length, end);
          cellPattern.lastIndex = end + close.length;
        }
        const repeat = Math.max(1, Number(attr(attrs, 'number-columns-repeated')) || 1);
        const value = kind === 'table-cell' ? cellValue(attrs, inner).trim() : '';
        // Repeats of an empty cell pad rows out to 1,024 columns; repeats of a value are real data.
        if (value) for (let i = 1; i <= Math.min(repeat, 256); i += 1) values.push([col + i, value]);
        const spanRows = Number(attr(attrs, 'number-rows-spanned')) || 1;
        if (value && spanRows > 1 && (Number(attr(attrs, 'number-columns-spanned')) || 1) === 1) {
          merges.push([rowNumber + 1, rowNumber + spanRows, col + 1]);
        }
        col += repeat;
      }
      // Empty rows repeated a million times fill the rest of the sheet; skip past them.
      const copies = values.length ? Math.min(rowRepeat, 1000) : 0;
      for (let copy = 0; copy < copies; copy += 1) {
        for (const [c, value] of values) if (!grid.set(rowNumber + copy + 1, c, value)) break rows;
      }
      rowNumber += rowRepeat;
    }
    for (const [top, bottom, column] of merges) grid.fillMergedDown(top, bottom, column, column);
    sheets.push(grid.build(attr(table.attrs, 'name') ?? `Sheet${sheets.length + 1}`));
  }
  return { sheets, notices: [] };
}
