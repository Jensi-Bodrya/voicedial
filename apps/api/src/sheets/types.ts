/** One spreadsheet row that has something in it; `n` is its row number as Excel shows it. */
export type SheetRow = { n: number; cells: string[] };

export type SheetGrid = {
  name: string;
  hidden: boolean;
  rows: SheetRow[];
  /** More rows than the reader was asked for; the rest were not read. */
  truncated?: boolean;
};

export type WorkbookData = {
  sheets: SheetGrid[];
  /** Things the customer may want to check, in plain words. */
  notices: string[];
};

export type ReadOptions = {
  /** Stop reading a sheet after this many non-empty rows. */
  maxRows: number;
};

/** Builds a sheet from cells keyed by position, filling vertically merged cells from their top. */
export class GridBuilder {
  private rows = new Map<number, string[]>();
  private count = 0;
  truncated = false;

  constructor(private maxRows: number) {}

  /** `row` and `col` are 1-based. Returns false once the sheet is too long to keep reading. */
  set(row: number, col: number, value: string): boolean {
    if (!value) return true;
    let cells = this.rows.get(row);
    if (!cells) {
      if (this.count >= this.maxRows) {
        this.truncated = true;
        return false;
      }
      cells = [];
      this.rows.set(row, cells);
      this.count += 1;
    }
    cells[col - 1] = value;
    return true;
  }

  get(row: number, col: number): string {
    return this.rows.get(row)?.[col - 1] ?? '';
  }

  /** A value merged down a column belongs to every row it covers, such as a city over five rows. */
  fillMergedDown(top: number, bottom: number, left: number, right: number) {
    if (left !== right || bottom <= top || bottom - top > 5000) return;
    const value = this.get(top, left);
    if (!value) return;
    for (let row = top + 1; row <= bottom; row += 1) if (!this.get(row, left)) this.set(row, left, value);
  }

  build(name: string, hidden = false): SheetGrid {
    const rows = [...this.rows.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([n, cells]) => ({ n, cells: Array.from(cells, (cell) => cell ?? '') }));
    return { name, hidden, rows, ...(this.truncated ? { truncated: true } : {}) };
  }
}

/** Excel column letters to a 1-based index: A → 1, AB → 28. */
export function columnIndex(letters: string): number {
  let index = 0;
  for (const ch of letters.toUpperCase()) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index;
}

/** Numbers as Excel shows them, without 9.18E+11 for long phone numbers or 0.30000000000000004. */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '';
  if (Number.isInteger(value) && Math.abs(value) < 1e21) return BigInt(value).toString();
  return String(Number(value.toPrecision(15)));
}

function pad(n: number, width = 2) {
  return String(n).padStart(width, '0');
}

/** A date and time with no time zone, the way spreadsheets store them. */
export function formatDateParts(parts: { y: number; m: number; d: number; H?: number; M?: number; S?: number }, kind: 'date' | 'datetime' | 'time') {
  const date = `${pad(parts.y, 4)}-${pad(parts.m)}-${pad(parts.d)}`;
  const H = parts.H ?? 0;
  const M = parts.M ?? 0;
  const S = parts.S ?? 0;
  const time = `${pad(H)}:${pad(M)}${S ? `:${pad(S)}` : ''}`;
  if (kind === 'time') return time;
  if (kind === 'datetime' && (H || M || S)) return `${date} ${time}`;
  return date;
}

/** An Excel serial date (days since 1899-12-30, or 1904-01-01 on old Macs). */
export function formatSerialDate(serial: number, date1904: boolean, kind: 'date' | 'datetime' | 'time'): string {
  if (!Number.isFinite(serial)) return '';
  const ms = Math.round((serial + (date1904 ? 1462 : 0) - 25569) * 86400) * 1000;
  const at = new Date(ms);
  if (Number.isNaN(at.getTime())) return formatNumber(serial);
  return formatDateParts(
    {
      y: at.getUTCFullYear(),
      m: at.getUTCMonth() + 1,
      d: at.getUTCDate(),
      H: at.getUTCHours(),
      M: at.getUTCMinutes(),
      S: at.getUTCSeconds(),
    },
    kind,
  );
}

// Built-in Excel number formats that show dates or times.
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58, 71, 72, 73, 74, 75, 81]);
const TIME_FORMAT_IDS = new Set([18, 19, 20, 21, 32, 33, 45, 46, 47, 55, 56, 76, 77, 78, 79, 80]);

/** How a number with this Excel format should read: as a date, a time, a percentage or a number. */
export function numberKind(id: number, code: string | undefined): 'date' | 'datetime' | 'time' | 'percent' | 'number' {
  if (id === 22) return 'datetime';
  if (DATE_FORMAT_IDS.has(id)) return 'date';
  if (TIME_FORMAT_IDS.has(id)) return 'time';
  if (id === 9 || id === 10) return 'percent';
  if (!code) return 'number';
  // Ignore quoted text, escaped characters, colours and locale tags such as [Red] or [$€-407].
  const bare = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '')
    .replace(/general/gi, '');
  const section = bare.split(';')[0] ?? '';
  if (/[dy]/i.test(section)) return /[hs]/i.test(section) ? 'datetime' : 'date';
  if (/[hs]/i.test(section)) return 'time';
  if (/%/.test(section)) return 'percent';
  return 'number';
}
