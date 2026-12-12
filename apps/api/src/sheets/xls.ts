import { SheetReadError } from './errors.js';
import {
  GridBuilder,
  formatNumber,
  formatSerialDate,
  numberKind,
  type ReadOptions,
  type SheetGrid,
  type WorkbookData,
} from './types.js';

const DAMAGED = 'This Excel file looks damaged and could not be opened. Open it in Excel or Google Sheets, save it as .xlsx, and upload the new copy.';
export const PASSWORD_PROTECTED = 'This workbook is password-protected. Remove the password in Excel (File → Info → Protect Workbook), save it, and upload it again.';

const LAST_SECTOR = 0xfffffffa;

type DirectoryEntry = { name: string; type: number; start: number; size: number };

/** Reads streams out of an OLE compound file, the container of .xls files and encrypted Office files. */
export class CompoundFile {
  private sectorSize: number;
  private miniCutoff: number;
  private fat: number[] = [];
  private miniFat: number[] = [];
  private miniStream: Buffer = Buffer.alloc(0);
  private entries: DirectoryEntry[] = [];

  constructor(private data: Buffer) {
    if (data.length < 512) throw new SheetReadError(DAMAGED);
    this.sectorSize = 2 ** data.readUInt16LE(0x1e);
    if (this.sectorSize !== 512 && this.sectorSize !== 4096) throw new SheetReadError(DAMAGED);
    this.miniCutoff = data.readUInt32LE(0x38) || 4096;
    const perSector = this.sectorSize / 4;
    const fatSectors: number[] = [];
    for (let i = 0; i < 109; i += 1) {
      const sector = data.readUInt32LE(0x4c + i * 4);
      if (sector < LAST_SECTOR) fatSectors.push(sector);
    }
    let difat = data.readUInt32LE(0x44);
    for (let n = 0; n < data.readUInt32LE(0x48) && difat < LAST_SECTOR && n < 100_000; n += 1) {
      const at = this.offset(difat);
      if (at + this.sectorSize > data.length) break;
      for (let i = 0; i < perSector - 1; i += 1) {
        const sector = data.readUInt32LE(at + i * 4);
        if (sector < LAST_SECTOR) fatSectors.push(sector);
      }
      difat = data.readUInt32LE(at + (perSector - 1) * 4);
    }
    for (const sector of fatSectors) {
      const at = this.offset(sector);
      if (at + this.sectorSize > data.length) continue;
      for (let i = 0; i < perSector; i += 1) this.fat.push(data.readUInt32LE(at + i * 4));
    }
    const directory = this.chain(data.readUInt32LE(0x30), this.fat, (s) => this.sector(s), Infinity);
    for (let p = 0; p + 128 <= directory.length; p += 128) {
      const nameBytes = Math.min(64, directory.readUInt16LE(p + 0x40));
      this.entries.push({
        name: directory.toString('utf16le', p, p + Math.max(0, nameBytes - 2)),
        type: directory[p + 0x42]!,
        start: directory.readUInt32LE(p + 0x74),
        size: directory.readUInt32LE(p + 0x78),
      });
    }
    const root = this.entries.find((entry) => entry.type === 5);
    if (root) this.miniStream = this.chain(root.start, this.fat, (s) => this.sector(s), root.size);
    const miniFat = this.chain(data.readUInt32LE(0x3c), this.fat, (s) => this.sector(s), Infinity);
    for (let p = 0; p + 4 <= miniFat.length; p += 4) this.miniFat.push(miniFat.readUInt32LE(p));
  }

  private offset(sector: number) {
    return (sector + 1) * this.sectorSize;
  }

  private sector(sector: number): Buffer {
    const at = this.offset(sector);
    return this.data.subarray(at, Math.min(this.data.length, at + this.sectorSize));
  }

  private chain(start: number, table: number[], read: (sector: number) => Buffer, size: number): Buffer {
    const parts: Buffer[] = [];
    const seen = new Set<number>();
    let total = 0;
    for (let sector = start; sector < LAST_SECTOR && !seen.has(sector) && total < size; sector = table[sector] ?? LAST_SECTOR) {
      seen.add(sector);
      const part = read(sector);
      if (!part.length) break;
      parts.push(part);
      total += part.length;
    }
    const joined = Buffer.concat(parts);
    return Number.isFinite(size) ? joined.subarray(0, size) : joined;
  }

  has(name: string): boolean {
    return this.entries.some((entry) => entry.name.toLowerCase() === name.toLowerCase());
  }

  stream(name: string): Buffer | null {
    const entry = this.entries.find((e) => e.type === 2 && e.name.toLowerCase() === name.toLowerCase());
    if (!entry) return null;
    if (entry.size < this.miniCutoff) {
      return this.chain(entry.start, this.miniFat, (s) => this.miniStream.subarray(s * 64, s * 64 + 64), entry.size);
    }
    return this.chain(entry.start, this.fat, (s) => this.sector(s), entry.size);
  }
}

/** Record data that CONTINUE records split; a string split between records restates its width. */
class Segments {
  private part = 0;
  private pos = 0;

  constructor(private parts: Buffer[]) {}

  private settle() {
    while (this.part < this.parts.length && this.pos >= this.parts[this.part]!.length) {
      this.part += 1;
      this.pos = 0;
    }
  }

  done() {
    this.settle();
    return this.part >= this.parts.length;
  }

  u8(): number {
    this.settle();
    const part = this.parts[this.part];
    if (!part) return 0;
    return part[this.pos++]!;
  }

  u16() {
    return this.u8() | (this.u8() << 8);
  }

  u32() {
    return (this.u16() | (this.u16() << 16)) >>> 0;
  }

  skip(count: number) {
    let left = count;
    while (left > 0 && !this.done()) {
      const take = Math.min(left, this.parts[this.part]!.length - this.pos);
      this.pos += take;
      left -= take;
    }
  }

  chars(count: number, wide: boolean): string {
    let out = '';
    let left = count;
    let isWide = wide;
    while (left > 0 && this.part < this.parts.length) {
      let part = this.parts[this.part]!;
      if (this.pos >= part.length) {
        this.part += 1;
        this.pos = 0;
        if (this.part >= this.parts.length) break;
        part = this.parts[this.part]!;
        isWide = (part[this.pos++]! & 1) === 1;
        continue;
      }
      const room = isWide ? Math.floor((part.length - this.pos) / 2) : part.length - this.pos;
      const take = Math.min(left, room);
      if (!take) {
        this.pos = part.length;
        continue;
      }
      out += part.toString(isWide ? 'utf16le' : 'latin1', this.pos, this.pos + take * (isWide ? 2 : 1));
      this.pos += take * (isWide ? 2 : 1);
      left -= take;
    }
    return out;
  }
}

const CODEPAGES: Record<number, string> = {
  437: 'ibm437', 850: 'ibm850', 874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5',
  1250: 'windows-1250', 1251: 'windows-1251', 1252: 'windows-1252', 1253: 'windows-1253', 1254: 'windows-1254',
  1255: 'windows-1255', 1256: 'windows-1256', 1257: 'windows-1257', 1258: 'windows-1258', 10000: 'macintosh',
};

const ERRORS: Record<number, string> = { 0: '#NULL!', 7: '#DIV/0!', 15: '#VALUE!', 23: '#REF!', 29: '#NAME?', 36: '#NUM!', 42: '#N/A' };

function rk(value: number): number {
  let n: number;
  if (value & 2) n = value >> 2;
  else {
    const bytes = Buffer.alloc(8);
    bytes.writeUInt32LE((value & 0xfffffffc) >>> 0, 4);
    n = bytes.readDoubleLE(0);
  }
  return value & 1 ? n / 100 : n;
}

type Record_ = { type: number; data: Buffer };

function* records(stream: Buffer, from: number): Generator<Record_> {
  for (let p = from; p + 4 <= stream.length; ) {
    const length = stream.readUInt16LE(p + 2);
    yield { type: stream.readUInt16LE(p), data: stream.subarray(p + 4, Math.min(stream.length, p + 4 + length)) };
    p += 4 + length;
  }
}

/** Reads Excel 97–2003 (BIFF8) and Excel 5/95 (BIFF5) workbooks. */
export function readXls(file: CompoundFile, options: ReadOptions): WorkbookData {
  const stream = file.stream('Workbook') ?? file.stream('Book');
  if (!stream) throw new SheetReadError(DAMAGED);
  const bof = stream.length >= 8 ? stream.readUInt16LE(0) : 0;
  if (bof !== 0x0809) {
    throw new SheetReadError('This Excel file is from a version older than Excel 95 and cannot be read. Open it in Excel, save it as .xlsx, and upload that file.');
  }
  const biff8 = stream.readUInt16LE(4) >= 0x0600;
  let decoder = new TextDecoder('windows-1252');
  const bytes = (data: Buffer, start: number, count: number) => decoder.decode(data.subarray(start, start + count));
  /** A string with a 16-bit (or, for names, 8-bit) length, in the layout of this BIFF version. */
  const string = (data: Buffer, at: number, lengthBytes: 1 | 2): string => {
    const count = lengthBytes === 2 ? data.readUInt16LE(at) : data[at]!;
    const start = at + lengthBytes;
    if (!biff8) return bytes(data, start, count);
    const flags = data[start] ?? 0;
    let p = start + 1;
    if (flags & 8) p += 2;
    if (flags & 4) p += 4;
    return flags & 1 ? data.toString('utf16le', p, p + count * 2) : data.toString('latin1', p, p + count);
  };

  const formats = new Map<number, string>();
  const xfs: number[] = [];
  const sheets: Array<{ name: string; hidden: boolean; offset: number }> = [];
  let strings: string[] = [];
  let date1904 = false;
  const all = [...records(stream, 0)];
  for (let i = 0; i < all.length; i += 1) {
    const { type, data } = all[i]!;
    if (type === 0x000a) break;
    if (type === 0x002f) throw new SheetReadError(PASSWORD_PROTECTED);
    if (type === 0x0042 && data.length >= 2) {
      const label = CODEPAGES[data.readUInt16LE(0)];
      if (label) {
        try {
          decoder = new TextDecoder(label);
        } catch {
          // Keep Windows-1252 when this Node build lacks the code page.
        }
      }
    } else if (type === 0x0022 && data.length >= 2) date1904 = data.readUInt16LE(0) === 1;
    else if (type === 0x041e && data.length >= 3) formats.set(data.readUInt16LE(0), string(data, 2, biff8 ? 2 : 1));
    else if (type === 0x00e0 && data.length >= 4) xfs.push(data.readUInt16LE(2));
    else if (type === 0x0085 && data.length >= 7) {
      if (data[5] === 0) sheets.push({ name: string(data, 6, 1), hidden: (data[4]! & 3) !== 0, offset: data.readUInt32LE(0) });
    } else if (type === 0x00fc && data.length >= 8) {
      const parts = [data.subarray(8)];
      while (all[i + 1]?.type === 0x003c) parts.push(all[++i]!.data);
      const segments = new Segments(parts);
      const unique = data.readUInt32LE(4);
      strings = [];
      for (let n = 0; n < unique && !segments.done(); n += 1) {
        const count = segments.u16();
        const flags = segments.u8();
        const runs = flags & 8 ? segments.u16() : 0;
        const extra = flags & 4 ? segments.u32() : 0;
        strings.push(segments.chars(count, (flags & 1) === 1));
        segments.skip(runs * 4 + extra);
      }
    }
  }

  const number = (value: number, xf: number) => {
    const id = xfs[xf] ?? 0;
    const kind = numberKind(id, formats.get(id));
    if (kind === 'number') return formatNumber(value);
    if (kind === 'percent') return `${formatNumber(value * 100)}%`;
    return formatSerialDate(value, date1904, kind);
  };

  const grids: SheetGrid[] = sheets.map((sheet) => {
    const grid = new GridBuilder(options.maxRows);
    const merges: Array<[number, number, number, number]> = [];
    let depth = 0;
    let pendingFormula: [number, number] | null = null;
    cells: for (const { type, data } of records(stream, sheet.offset)) {
      if (type === 0x0809) {
        depth += 1;
        continue;
      }
      if (type === 0x000a) {
        depth -= 1;
        if (depth <= 0) break;
        continue;
      }
      if (depth > 1) continue;
      // A formula's text result follows it in its own record, which carries no cell position.
      if (type === 0x0207) {
        if (pendingFormula && data.length >= 2 && !grid.set(pendingFormula[0], pendingFormula[1], string(data, 0, 2).trim())) break;
        pendingFormula = null;
        continue;
      }
      if (type === 0x00e5 && data.length >= 2) {
        const count = data.readUInt16LE(0);
        for (let m = 0, p = 2; m < count && p + 8 <= data.length; m += 1, p += 8) {
          merges.push([data.readUInt16LE(p) + 1, data.readUInt16LE(p + 2) + 1, data.readUInt16LE(p + 4) + 1, data.readUInt16LE(p + 6) + 1]);
        }
        continue;
      }
      if (data.length < 6) continue;
      const row = data.readUInt16LE(0) + 1;
      const col = data.readUInt16LE(2) + 1;
      const xf = data.readUInt16LE(4);
      let ok = true;
      if (type === 0x00fd && data.length >= 10) ok = grid.set(row, col, (strings[data.readUInt32LE(6)] ?? '').trim());
      else if ((type === 0x0204 || type === 0x00d6) && data.length >= 8) ok = grid.set(row, col, string(data, 6, 2).trim());
      else if (type === 0x0203 && data.length >= 14) ok = grid.set(row, col, number(data.readDoubleLE(6), xf));
      else if (type === 0x027e && data.length >= 10) ok = grid.set(row, col, number(rk(data.readUInt32LE(6)), xf));
      else if (type === 0x00bd) {
        for (let p = 4, c = col; p + 6 <= data.length - 2 && ok; p += 6, c += 1) {
          ok = grid.set(row, c, number(rk(data.readUInt32LE(p + 2)), data.readUInt16LE(p)));
        }
      } else if (type === 0x0205 && data.length >= 8) {
        ok = grid.set(row, col, data[7] ? (ERRORS[data[6]!] ?? '#ERROR') : data[6] ? 'TRUE' : 'FALSE');
      } else if (type === 0x0006 && data.length >= 14) {
        pendingFormula = null;
        if (data.readUInt16LE(12) !== 0xffff) ok = grid.set(row, col, number(data.readDoubleLE(6), xf));
        else if (data[6] === 0) pendingFormula = [row, col];
        else if (data[6] === 1) ok = grid.set(row, col, data[8] ? 'TRUE' : 'FALSE');
        else if (data[6] === 2) ok = grid.set(row, col, ERRORS[data[8]!] ?? '#ERROR');
      }
      if (!ok) break cells;
    }
    for (const [top, bottom, left, right] of merges) grid.fillMergedDown(top, bottom, left, right);
    return grid.build(sheet.name, sheet.hidden);
  });
  return { sheets: grids, notices: [] };
}
