import { readFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { parseCsv } from '@voice/domain';
import { readContactSheet } from '../spreadsheet.js';
import { SheetReadError, readWorkbook } from './index.js';

const OPTIONS = { maxRows: 1000 };

/** A minimal zip writer, so tests can build workbooks exactly as other tools lay them out. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8');
    const packed = deflateRawSync(raw);
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const inline = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;

/** Laid out the way openpyxl-based lead exporters write it: absolute part paths, inline strings, a table part. */
function leadExport(): Buffer {
  const rels = (items: string) =>
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items}</Relationships>`;
  const type = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    '_rels/.rels': rels(`<Relationship Type="${type}/officeDocument" Target="xl/workbook.xml" Id="rId1"/>`),
    'xl/workbook.xml':
      '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Leads" sheetId="1" state="visible" r:id="rId1"/><sheet name="Summary" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': rels(
      `<Relationship Type="${type}/worksheet" Target="/xl/worksheets/sheet1.xml" Id="rId1"/><Relationship Type="${type}/worksheet" Target="/xl/worksheets/sheet2.xml" Id="rId2"/>`,
    ),
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1">${inline('A1', 'Gym  ·  Test City')}</row>
      <row r="2">${inline('A2', '3 leads · 2 with phone')}</row>
      <row r="3"/>
      <row r="4">${inline('A4', '#')}${inline('B4', 'Business Name')}${inline('C4', 'Phone')}${inline('D4', 'Other Numbers')}</row>
      <row r="5"><c r="A5" t="n"><v>1</v></c>${inline('B5', 'Shapes &amp; Co')}${inline('C5', '(204) 555-0101')}${inline('D5', '+1 204-555-0111, +1 204-555-0112')}</row>
      <row r="6"><c r="A6" t="n"><v>2</v></c>${inline('B6', 'Rec Centre')}${inline('C6', '(204) 555-0102 ext. 5139')}</row>
      <row r="7"><c r="A7" t="n"><v>3</v></c>${inline('B7', 'No Phone Gym')}</row>
    </sheetData><tableParts count="1"><tablePart r:id="rId9" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></tableParts></worksheet>`,
    'xl/worksheets/_rels/sheet1.xml.rels': rels(`<Relationship Type="${type}/table" Target="/xl/tables/table1.xml" Id="rId9"/>`),
    'xl/tables/table1.xml': '<table id="1" name="Leads" displayName="Leads" ref="A4:D7" headerRowCount="1" xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
    'xl/worksheets/sheet2.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="2">${inline('B2', 'Total leads')}<c r="C2"><v>3</v></c></row></sheetData></worksheet>`,
  });
}

/** Rows as Phone values keyed by spreadsheet row, the way the importer sees them. */
function contacts(data: Buffer) {
  const sheet = readContactSheet(data);
  const parsed = parseCsv(sheet.csv, { rowNumbers: sheet.rowNumbers });
  return { sheet, parsed, byRow: Object.fromEntries(parsed.rows.map((row, i) => [parsed.rowNumbers[i], row])) };
}

describe('reading uploaded spreadsheets', () => {
  it('reads a lead export with a title above the columns, inline strings and a table part', () => {
    const { sheet, parsed, byRow } = contacts(leadExport());
    expect(sheet.sheet).toBe('Leads');
    expect(sheet.sheets).toEqual(['Leads', 'Summary']);
    expect(parsed.headerRow).toBe(4);
    expect(parsed.headers).toEqual(['#', 'Business Name', 'Phone', 'Other Numbers']);
    expect(parsed.rowNumbers).toEqual([5, 6, 7]);
    expect(byRow[5]).toEqual({ '#': '1', 'Business Name': 'Shapes & Co', Phone: '(204) 555-0101', 'Other Numbers': '+1 204-555-0111, +1 204-555-0112' });
    expect(byRow[6]!.Phone).toBe('(204) 555-0102 ext. 5139');
    expect(parsed.notices).toContain('Column names were read from row 4; the rows above it were skipped.');
  });

  const expected = {
    5: { Phone: '(204) 555-0101', City: 'Winnipeg', Notes: 'Line one\nLine two', consent_at: '2026-01-15', 'Business Name': 'Café Zoë' },
    6: { Phone: '(204) 555-0102 ext. 12', City: 'Winnipeg', Notes: 'Asked for "Sam"' },
    7: { Phone: '', City: 'Brandon' },
    8: { Phone: '2045550104' },
    10: { Phone: '919812300000' },
  };

  it.each([
    ['Excel 97–2003 (.xls)', 'contacts.xls'],
    ['OpenDocument (.ods)', 'contacts.ods'],
  ])('reads %s with numbers, dates, merged cells and line breaks', (_, file) => {
    const { sheet, parsed, byRow } = contacts(readFileSync(new URL(`./fixtures/${file}`, import.meta.url)));
    expect(sheet.sheets).toEqual(['Leads', 'Summary']);
    expect(parsed.headerRow).toBe(4);
    expect(parsed.rowNumbers).toEqual([5, 6, 7, 8, 9, 10]);
    for (const [row, values] of Object.entries(expected)) expect(byRow[row]).toMatchObject(values);
  });

  it('reads an Excel workbook with shared strings, styles and a merged title', async () => {
    const workbook = new ExcelJS.Workbook();
    const leads = workbook.addWorksheet('Leads');
    leads.getCell('A1').value = 'Studio leads';
    leads.mergeCells('A1:C1');
    leads.getRow(3).values = ['Business Name', 'Phone', 'Joined'];
    leads.getRow(4).values = ['Café Zoë', 918888812345, new Date(Date.UTC(2026, 0, 15))];
    leads.getCell('C4').numFmt = 'dd/mm/yyyy';
    leads.getRow(5).values = ['Rate', 0.125, 1.1 + 2.2];
    leads.getCell('B5').numFmt = '0.0%';
    const { parsed, byRow } = contacts(Buffer.from(await workbook.xlsx.writeBuffer()));
    expect(parsed.headerRow).toBe(3);
    expect(byRow[4]).toEqual({ 'Business Name': 'Café Zoë', Phone: '918888812345', Joined: '2026-01-15' });
    expect(byRow[5]).toEqual({ 'Business Name': 'Rate', Phone: '12.5%', Joined: '3.3' });
  });

  it('reads CSV in the encodings and separators Excel and other tools save', () => {
    const rows = (data: Buffer) => contacts(data).parsed.rows;
    const want = [{ name: 'Zoë', phone: '+14155550100', city: 'San José, CA' }];
    const csv = 'name,phone,city\nZoë,+14155550100,"San José, CA"\n';
    expect(rows(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csv)]))).toEqual(want);
    expect(rows(Buffer.from('sep=;\r\nname;phone;city\r\nZoë;+14155550100;San José, CA\r\n'))).toEqual(want);
    expect(rows(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('name\tphone\tcity\nZoë\t+14155550100\tSan José, CA\n', 'utf16le')]))).toEqual(want);
    expect(rows(Buffer.from('name;phone;city\nZoë;+14155550100;San José, CA\n', 'latin1'))).toEqual(want);
    expect(rows(Buffer.from('name|phone|city\nZoë|+14155550100|San José, CA\n'))).toEqual(want);
  });

  it('keeps line breaks inside quoted cells and numbers rows as Excel does', () => {
    const { parsed } = contacts(Buffer.from('phone,address\n4155550100,"1 Main St\nSuite 2"\n\n4155550101,"2 Oak Ave"\n'));
    expect(parsed.rows.map((row) => row.address)).toEqual(['1 Main St\nSuite 2', '2 Oak Ave']);
    expect(parsed.rowNumbers).toEqual([2, 4]);
  });

  it('reads a stray quote as text and says which row to check', () => {
    const { sheet, parsed } = contacts(Buffer.from('phone,note\n4155550100,"5 inch screen\n4155550101,fine\n'));
    expect(parsed.rows.map((row) => row.phone)).toEqual(['4155550100', '4155550101']);
    expect(parsed.rows[0]!.note).toBe('"5 inch screen');
    expect(sheet.notices.join(' ')).toMatch(/Row 2 has a quote mark/);
  });

  it('reads web-page tables that CRMs save with an .xls name', () => {
    const html = `<html><body><h1>Sheet 1: <em>Leads</em></h1><TABLE>
      <TR><TH>Name</TH><TH>Phone</TH><TH colspan=2>Area</TH></TR>
      <tr><td>Ann &amp; Co</td><td x:num="918888812345">9.18889E+11</td><td rowspan="2">North</td><td>A</td></tr>
      <tr><td>Bo</td><td>(415) 555-0100</td><td>B</td></tr></TABLE></body></html>`;
    const { sheet, parsed } = contacts(Buffer.from(html));
    expect(sheet.sheet).toBe('Leads');
    expect(parsed.headers).toEqual(['Name', 'Phone', 'Area', 'Column D']);
    expect(parsed.rows).toEqual([
      { Name: 'Ann & Co', Phone: '918888812345', Area: 'North', 'Column D': 'A' },
      { Name: 'Bo', Phone: '(415) 555-0100', Area: 'North', 'Column D': 'B' },
    ]);
  });

  it('reads Excel 2003 XML spreadsheets', () => {
    const xml = `<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
      <Worksheet ss:Name="Contacts"><Table>
        <Row><Cell><Data ss:Type="String">phone</Data></Cell><Cell><Data ss:Type="String">name</Data></Cell></Row>
        <Row ss:Index="3"><Cell><Data ss:Type="Number">4155550100</Data></Cell><Cell ss:Index="2"><Data ss:Type="String">Jane</Data></Cell></Row>
      </Table></Worksheet></Workbook>`;
    const { parsed } = contacts(Buffer.from(xml));
    expect(parsed.rows).toEqual([{ phone: '4155550100', name: 'Jane' }]);
    expect(parsed.rowNumbers).toEqual([3]);
  });

  it('opens a spreadsheet that was zipped before sending', () => {
    const { parsed } = contacts(zip({ 'contacts.csv': 'phone,name\n4155550100,Jane\n' }));
    expect(parsed.rows).toEqual([{ phone: '4155550100', name: 'Jane' }]);
  });

  it('picks the sheet with phone numbers, or the one asked for', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Notes').addRow(['Read me first']);
    const people = workbook.addWorksheet('People');
    people.addRow(['name', 'phone']);
    people.addRow(['Jane', '4155550100']);
    const data = Buffer.from(await workbook.xlsx.writeBuffer());
    expect(readContactSheet(data).sheet).toBe('People');
    expect(readContactSheet(data, 'Notes').sheet).toBe('Notes');
  });

  it('explains files that are not spreadsheets', () => {
    const message = (data: Buffer) => {
      try {
        readWorkbook(data, OPTIONS);
      } catch (error) {
        expect(error).toBeInstanceOf(SheetReadError);
        return (error as Error).message;
      }
      return 'no error';
    };
    expect(message(Buffer.alloc(0))).toBe('This file is empty.');
    expect(message(Buffer.from('%PDF-1.7 rest of file'))).toMatch(/This is a PDF/);
    expect(message(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toMatch(/This is an image/);
    expect(message(zip({ 'word/document.xml': '<w:document/>' }))).toMatch(/text document/);
    expect(message(zip({ 'xl/workbook.bin': 'binary' }))).toMatch(/\.xlsb/);
    expect(message(Buffer.from(Array.from({ length: 600 }, (_, i) => (i * 37) % 32)))).toMatch(/not a spreadsheet we can read/);
    expect(message(Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(40)]))).toMatch(/damaged|not a spreadsheet/);
  });

  it('refuses sheets over the row limit with a clear message', () => {
    const csv = ['phone', ...Array.from({ length: 21_100 }, (_, i) => String(4155550000 + i))].join('\n');
    expect(() => readContactSheet(Buffer.from(csv))).toThrow(/more than 20,000 rows/);
  });
});
