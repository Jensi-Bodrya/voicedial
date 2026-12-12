import { inflateRawSync } from 'node:zlib';
import { SheetReadError } from './errors.js';

type Entry = { name: string; method: number; flags: number; size: number; packed: number; offset: number };

// Large enough for a 20,000-row sheet, small enough that a zip bomb cannot exhaust memory.
const MAX_PART_BYTES = 150 * 1024 * 1024;

function key(name: string) {
  return name.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

const DAMAGED = 'This file looks damaged and could not be opened. Open it in Excel or Google Sheets, save it again, and upload the new copy.';

/** Minimal reader for the zip containers behind .xlsx and .ods files. */
export class Zip {
  private entries = new Map<string, Entry>();

  constructor(private data: Buffer) {
    this.readDirectory();
  }

  private readDirectory() {
    const d = this.data;
    let end = -1;
    for (let i = d.length - 22; i >= Math.max(0, d.length - 65557); i -= 1) {
      if (d.readUInt32LE(i) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) return this.scanLocalHeaders();
    let count = d.readUInt16LE(end + 10);
    let offset = d.readUInt32LE(end + 16);
    // Zip64 stores the real values in a second record.
    if ((offset === 0xffffffff || count === 0xffff) && end >= 20 && d.readUInt32LE(end - 20) === 0x07064b50) {
      const at = Number(d.readBigUInt64LE(end - 12));
      if (at + 56 <= d.length && d.readUInt32LE(at) === 0x06064b50) {
        count = Number(d.readBigUInt64LE(at + 32));
        offset = Number(d.readBigUInt64LE(at + 48));
      }
    }
    let p = offset;
    for (let i = 0; i < count && p + 46 <= d.length; i += 1) {
      if (d.readUInt32LE(p) !== 0x02014b50) break;
      const flags = d.readUInt16LE(p + 8);
      const method = d.readUInt16LE(p + 10);
      let packed = d.readUInt32LE(p + 20);
      let size = d.readUInt32LE(p + 24);
      const nameLength = d.readUInt16LE(p + 28);
      const extraLength = d.readUInt16LE(p + 30);
      const commentLength = d.readUInt16LE(p + 32);
      let local = d.readUInt32LE(p + 42);
      const name = d.toString('utf8', p + 46, p + 46 + nameLength);
      // Zip64 extra field: sizes and offset that did not fit in 32 bits, in this order.
      let e = p + 46 + nameLength;
      const extraEnd = e + extraLength;
      while (e + 4 <= extraEnd) {
        const id = d.readUInt16LE(e);
        const length = d.readUInt16LE(e + 2);
        if (id === 1) {
          let q = e + 4;
          if (size === 0xffffffff) {
            size = Number(d.readBigUInt64LE(q));
            q += 8;
          }
          if (packed === 0xffffffff) {
            packed = Number(d.readBigUInt64LE(q));
            q += 8;
          }
          if (local === 0xffffffff) local = Number(d.readBigUInt64LE(q));
        }
        e += 4 + length;
      }
      this.entries.set(key(name), { name, method, flags, size, packed, offset: local });
      p = extraEnd + commentLength;
    }
    if (!this.entries.size) this.scanLocalHeaders();
  }

  /** A file cut short loses its directory; the parts before the cut can still be found. */
  private scanLocalHeaders() {
    const d = this.data;
    for (let p = 0; p + 30 <= d.length; ) {
      if (d.readUInt32LE(p) !== 0x04034b50) {
        p += 1;
        continue;
      }
      const flags = d.readUInt16LE(p + 6);
      const method = d.readUInt16LE(p + 8);
      const packed = d.readUInt32LE(p + 18);
      const size = d.readUInt32LE(p + 22);
      const nameLength = d.readUInt16LE(p + 26);
      const extraLength = d.readUInt16LE(p + 28);
      const name = d.toString('utf8', p + 30, p + 30 + nameLength);
      if (!(flags & 8) || packed) this.entries.set(key(name), { name, method, flags, size, packed, offset: p });
      p += 30 + nameLength + extraLength + (packed || 0);
    }
  }

  names(): string[] {
    return [...this.entries.values()].map((entry) => entry.name);
  }

  has(name: string): boolean {
    return this.entries.has(key(name));
  }

  read(name: string): Buffer | null {
    const entry = this.entries.get(key(name));
    if (!entry) return null;
    const d = this.data;
    if (entry.flags & 1) throw new SheetReadError('This workbook is password-protected. Remove the password in Excel (File → Info → Protect Workbook) and upload it again.');
    if (entry.offset + 30 > d.length || d.readUInt32LE(entry.offset) !== 0x04034b50) throw new SheetReadError(DAMAGED);
    const start = entry.offset + 30 + d.readUInt16LE(entry.offset + 26) + d.readUInt16LE(entry.offset + 28);
    const raw = d.subarray(start, Math.min(d.length, start + entry.packed));
    if (entry.method === 0) return raw;
    if (entry.method !== 8) throw new SheetReadError(DAMAGED);
    try {
      return inflateRawSync(raw, { maxOutputLength: MAX_PART_BYTES });
    } catch (error) {
      if (error instanceof RangeError) throw new SheetReadError('This spreadsheet is too large to read. Split it into smaller files of at most 20,000 rows.');
      // A truncated part still yields what was inflated before the cut.
      try {
        return inflateRawSync(raw, { finishFlush: 2 /* Z_SYNC_FLUSH */, maxOutputLength: MAX_PART_BYTES });
      } catch {
        throw new SheetReadError(DAMAGED);
      }
    }
  }

  text(name: string): string | null {
    const data = this.read(name);
    if (!data) return null;
    if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data.subarray(2));
    if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data.subarray(2));
    return new TextDecoder('utf-8').decode(data).replace(/^﻿/, '');
  }
}
