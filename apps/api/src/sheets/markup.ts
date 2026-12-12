import { isShortenedNumber } from '@voice/domain';
import { GridBuilder, formatNumber, type ReadOptions, type SheetGrid, type WorkbookData } from './types.js';
import { attr, decodeEntities, elements } from './xml.js';

const HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ', copy: '©', reg: '®', trade: '™', euro: '€', pound: '£', yen: '¥', cent: '¢', middot: '·', bull: '•',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…', laquo: '«', raquo: '»',
  aacute: 'á', agrave: 'à', acirc: 'â', auml: 'ä', atilde: 'ã', aring: 'å', ccedil: 'ç', eacute: 'é', egrave: 'è',
  ecirc: 'ê', euml: 'ë', iacute: 'í', igrave: 'ì', icirc: 'î', iuml: 'ï', ntilde: 'ñ', oacute: 'ó', ograve: 'ò',
  ocirc: 'ô', ouml: 'ö', otilde: 'õ', oslash: 'ø', uacute: 'ú', ugrave: 'ù', ucirc: 'û', uuml: 'ü', yacute: 'ý',
  szlig: 'ß', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', Eacute: 'É', Aacute: 'Á', Ntilde: 'Ñ', Ccedil: 'Ç',
};

/** The visible text of an HTML fragment. */
function htmlText(fragment: string): string {
  const text = fragment
    .replace(/<br\s*\/?>/gi, '\u0000')
    .replace(/<\/(p|div|li)>/gi, '\u0000')
    .replace(/<[^>]*>/g, '');
  return decodeEntities(text, HTML_ENTITIES)
    .replace(/[ \t\r\n\f]+/g, ' ')
    .replace(/ ?\u0000 ?/g, '\n')
    .trim();
}

/**
 * Reads every table of a web page. Many CRMs and older reporting tools export these with an .xls
 * name, and Excel's own "Web Page" format is the same thing.
 */
export function readHtmlTables(html: string, options: ReadOptions): WorkbookData {
  const source = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '');
  const tag = /<(\/?)(table|tr|td|th)\b([^>]*)>/gi;
  const sheets: SheetGrid[] = [];
  let grid: GridBuilder | null = null;
  let depth = 0;
  let row = 0;
  let col = 0;
  let cell: { start: number; attrs: string } | null = null;
  let tableStart = 0;
  let occupied = new Map<number, Set<number>>();
  let stopped = false;

  const finishCell = (end: number) => {
    if (!cell || !grid) return;
    let value = htmlText(source.slice(cell.start, end));
    // Excel keeps the full number in x:num when the cell shows 9.19E+11.
    const raw = attr(cell.attrs, 'num');
    if (raw && isShortenedNumber(value) && Number.isFinite(Number(raw))) value = formatNumber(Number(raw));
    const colspan = Math.max(1, Math.min(256, Number(attr(cell.attrs, 'colspan')) || 1));
    const rowspan = Math.max(1, Math.min(5000, Number(attr(cell.attrs, 'rowspan')) || 1));
    while (occupied.get(row)?.has(col + 1)) col += 1;
    for (let r = row; r < row + rowspan; r += 1) {
      const taken = occupied.get(r) ?? new Set<number>();
      for (let c = col + 1; c <= col + colspan; c += 1) taken.add(c);
      occupied.set(r, taken);
      // A value spanning rows belongs to each of them, like a merged cell.
      if (value && (r === row || colspan === 1) && !grid.set(r, col + 1, value)) stopped = true;
    }
    col += colspan;
    cell = null;
  };

  for (let match = tag.exec(source); match && !stopped; match = tag.exec(source)) {
    const [whole, closing, rawName, attrs = ''] = match;
    const name = rawName!.toLowerCase();
    if (name === 'table') {
      if (!closing) {
        depth += 1;
        if (depth === 1) {
          grid = new GridBuilder(options.maxRows);
          occupied = new Map();
          row = 0;
          tableStart = match.index;
        }
      } else if (depth > 0) {
        if (depth === 1) {
          finishCell(match.index);
          if (grid) sheets.push(grid.build(tableName(source, tableStart, sheets.length)));
          grid = null;
        }
        depth -= 1;
      }
      continue;
    }
    if (depth !== 1) continue;
    finishCell(match.index);
    if (name === 'tr' && !closing) {
      row += 1;
      col = 0;
    } else if ((name === 'td' || name === 'th') && !closing) {
      if (row === 0) row = 1;
      cell = { start: match.index + whole.length, attrs };
    }
  }
  if (grid) {
    finishCell(source.length);
    sheets.push(grid.build(tableName(source, tableStart, sheets.length)));
  }
  return { sheets: sheets.filter((sheet) => sheet.rows.length), notices: [] };
}

/** A heading or caption just before a table names it, as in LibreOffice's export of each sheet. */
function tableName(source: string, start: number, index: number): string {
  const before = source.slice(Math.max(0, start - 2000), start);
  const headings = [...before.matchAll(/<(h[1-6]|caption)\b[^>]*>([\s\S]*?)<\/\1>/gi)];
  const text = headings.length ? htmlText(headings[headings.length - 1]![2]!) : '';
  const name = text.replace(/^sheet\s*\d+\s*:\s*/i, '').trim();
  return name.slice(0, 100) || `Table ${index + 1}`;
}

/** Reads Excel 2003 XML spreadsheets, which some systems still export with an .xls or .xml name. */
export function readSpreadsheetMl(xml: string, options: ReadOptions): WorkbookData {
  const sheets: SheetGrid[] = [];
  for (const worksheet of elements(xml, 'Worksheet')) {
    const grid = new GridBuilder(options.maxRows);
    let row = 0;
    rows: for (const r of elements(worksheet.inner, 'Row')) {
      row = Number(attr(r.attrs, 'Index')) || row + 1;
      let col = 0;
      for (const c of elements(r.inner, 'Cell')) {
        col = Number(attr(c.attrs, 'Index')) || col + 1;
        const data = elements(c.inner, 'Data').next().value;
        let value = data ? decodeEntities(data.inner.replace(/<[^>]*>/g, ''), HTML_ENTITIES).trim() : '';
        const type = data ? attr(data.attrs, 'Type') : undefined;
        if (type === 'Number' && Number.isFinite(Number(value))) value = formatNumber(Number(value));
        else if (type === 'Boolean') value = value === '1' || /^true$/i.test(value) ? 'TRUE' : 'FALSE';
        else if (type === 'DateTime') value = value.replace(/T00:00:00(\.0+)?$/, '').replace('T', ' ').replace(/:00(\.0+)?$/, '');
        if (!grid.set(row, col, value)) break rows;
        const down = Number(attr(c.attrs, 'MergeDown')) || 0;
        if (down > 0 && !(Number(attr(c.attrs, 'MergeAcross')) > 0)) grid.fillMergedDown(row, row + down, col, col);
        col += Number(attr(c.attrs, 'MergeAcross')) || 0;
      }
    }
    sheets.push(grid.build(attr(worksheet.attrs, 'Name') ?? `Sheet${sheets.length + 1}`, /SheetHidden|SheetVeryHidden/.test(worksheet.inner)));
  }
  return { sheets, notices: [] };
}
