'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { crmUsageNote, type CrmUsage } from '@voice/contracts';
import { api } from '../../../lib/api';
import { announceCrmUsageChange } from '../../../lib/crm-usage';
import { laneLabel } from '../../../lib/labels';
import { useApi } from '../../../lib/use-api';
import { TableSkeleton } from '../../components/skeleton';
import { useConfirm } from '../../components/confirm-dialog';

type Issue = { row: number; code: string; message: string; value?: string };
type Check = { validCount: number; issues: Issue[] };
type Staged = {
  id: string;
  headers: string[];
  mapping: { phone: string; name?: string };
  preview: Array<Record<string, string>>;
  previewRows?: number[];
  rowCount: number;
  headerRow?: number;
  sheet?: string;
  sheets?: string[];
  notices?: string[];
  check?: Check;
};
type Report = {
  imported?: number;
  issues?: Issue[];
  countries?: Record<string, number>;
  error?: string;
};

const MAX_FILE_BYTES = 3 * 1024 * 1024;

const ACCEPT = [
  '.xlsx', '.xlsm', '.xls', '.ods', '.csv', '.tsv', '.txt',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'application/vnd.oasis.opendocument.spreadsheet',
  'text/csv',
  'text/tab-separated-values',
].join(',');

const TEMPLATE =
  'phone,name,consent,consent_at,purpose,order_id\n+14155550100,Jane Doe,web_form,2026-01-15,service,A-1001\n+919812300000,Ravi Kumar,checkout,2026-02-01,transactional,A-1002\n';

/** What each problem means and how to fix it in the sheet. */
const ISSUES: Record<string, { label: string; help: string }> = {
  missing_phone: {
    label: 'No phone number',
    help: 'Add a number to these rows, or leave them out.',
  },
  malformed_number: {
    label: 'Not a valid phone number',
    help: 'Check these numbers for missing digits, letters or extra text.',
  },
  shortened_number: {
    label: 'Shortened by Excel (like 9.19E+11)',
    help: 'Excel dropped the digits. Format the phone column as Text in Excel, retype these numbers and upload again.',
  },
  unsupported_country: {
    label: 'Outside the US, Canada and India',
    help: 'Only numbers in these countries can be called. If these are local numbers written without a country code, change the country above.',
  },
  duplicate: {
    label: 'Same number as an earlier row',
    help: 'Only the first row with each number is imported.',
  },
  suppressed: {
    label: 'Asked not to be called',
    help: 'These people opted out of calls earlier, so they are left out.',
  },
};


function plural(count: number, one: string, many = `${one}s`) {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('The file could not be read. Check that it is not open in another program, then try again.'));
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.readAsDataURL(file);
  });
}

function csvCell(value: string) {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Problems grouped by kind, each with the rows to fix and how to fix them. */
function IssueSummary({ issues }: { issues: Issue[] }) {
  const groups = useMemo(() => {
    const byCode = new Map<string, Issue[]>();
    for (const issue of issues) {
      const list = byCode.get(issue.code) ?? [];
      list.push(issue);
      byCode.set(issue.code, list);
    }
    return [...byCode];
  }, [issues]);
  const download = useMemo(() => {
    const lines = [
      'Row,Problem,Phone as written',
      ...issues.map((issue) =>
        [String(issue.row), ISSUES[issue.code]?.label ?? issue.message, issue.value ?? ''].map(csvCell).join(','),
      ),
    ];
    return `data:text/csv;charset=utf-8,${encodeURIComponent(`﻿${lines.join('\n')}\n`)}`;
  }, [issues]);
  return (
    <div className="issue-summary">
      {groups.map(([code, list]) => (
        <div key={code} className="issue-group">
          <p>
            <strong>{ISSUES[code]?.label ?? list[0]!.message}</strong>
            <span className="muted"> · {plural(list.length, 'row')}</span>
          </p>
          {ISSUES[code] && <p className="field-note">{ISSUES[code].help}</p>}
          <ul className="issue-list">
            {list.slice(0, 6).map((issue) => (
              <li key={issue.row}>
                Row {issue.row}
                {issue.value ? `: ${issue.value}` : ''}
                {code === 'duplicate' ? ` (${issue.message.toLowerCase()})` : ''}
              </li>
            ))}
            {list.length > 6 && <li>…and {plural(list.length - 6, 'more row')}</li>}
          </ul>
        </div>
      ))}
      <a className="text-link" download="rows-to-fix.csv" href={download}>
        Download {issues.length === 1 ? 'this row' : `all ${issues.length.toLocaleString()} rows`} to fix (.csv)
      </a>
    </div>
  );
}

/** This month's lists used by campaigns toward the CRM fee: quiet, louder only near or past the limit. */
function CrmUsageLine({ usage }: { usage: CrmUsage }) {
  const note = crmUsageNote(usage);
  const filled = Math.min(usage.lists, usage.freeLists);
  return (
    <div className={`crm-usage crm-usage-${note.tone}`} role={note.tone === 'info' ? undefined : 'status'}>
      <span
        className="crm-usage-meter"
        role="meter"
        aria-label="Contact lists used by campaigns this month"
        aria-valuemin={0}
        aria-valuemax={usage.freeLists}
        aria-valuenow={filled}
      >
        {Array.from({ length: usage.freeLists }, (_, index) => (
          <i key={index} className={index < filled ? 'on' : undefined} />
        ))}
      </span>
      <span>{note.text}</span>
    </div>
  );
}

export default function ContactsPage() {
  const confirm = useConfirm();
  const listData = useApi<{ lists: any[]; crmUsage?: CrmUsage }>('/api/v1/contact-lists');
  const lists = listData.data?.lists ?? [];
  const crmUsage = listData.data?.crmUsage;
  const countedLists = useMemo(() => new Set(crmUsage?.listIds ?? []), [crmUsage]);
  const loaded = !listData.loading;
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fileBase64, setFileBase64] = useState('');
  const [defaultCountry, setDefaultCountry] = useState<'US' | 'IN'>('US');
  const [staged, setStaged] = useState<Staged | null>(null);
  const [phoneColumn, setPhoneColumn] = useState('');
  const [nameColumn, setNameColumn] = useState('');
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  // Only the latest re-check may update the preview when choices change quickly.
  const checkRequest = useRef(0);

  async function loadLists() {
    await listData.mutate();
    // A list change can settle this month's CRM fee; let the console notice catch up.
    announceCrmUsageChange();
  }

  useEffect(() => {
    if (listData.error) setReport({ error: 'Contact lists could not be loaded. Refresh to try again.' });
  }, [listData.error]);

  function reset() {
    setStaged(null);
    setFileBase64('');
    setReport(null);
  }

  async function stage(sheet?: string) {
    if (!file) return;
    if (!file.size) {
      setReport({ error: 'This file is empty. Check that the spreadsheet was saved, then choose it again.' });
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setReport({
        error: `This file is ${(file.size / 1024 / 1024).toFixed(1)} MB. Upload a spreadsheet smaller than 3 MB, or split the contacts into several lists.`,
      });
      return;
    }
    setBusy(true);
    setReport(null);
    try {
      const data = await readBase64(file);
      const result = await api<Staged>('/api/v1/contact-lists/imports', {
        method: 'POST',
        body: JSON.stringify({ name, fileName: file.name, fileBase64: data, defaultCountry, ...(sheet ? { sheet } : {}) }),
      });
      checkRequest.current += 1;
      setFileBase64(data);
      setStaged(result);
      setPhoneColumn(result.mapping.phone);
      setNameColumn(result.mapping.name ?? '');
    } catch (error) {
      setReport({ error: error instanceof Error ? error.message : 'The file could not be read.' });
    } finally {
      setBusy(false);
    }
  }

  async function recheck(phone: string, person: string, country: 'US' | 'IN') {
    if (!staged) return;
    const request = ++checkRequest.current;
    setChecking(true);
    try {
      const check = await api<Check>(`/api/v1/contact-lists/imports/${staged.id}/check`, {
        method: 'POST',
        body: JSON.stringify({ fileBase64, sheet: staged.sheet, mapping: { phone, name: person }, defaultCountry: country }),
      });
      if (request === checkRequest.current) setStaged((current) => current && { ...current, check });
    } catch (error) {
      if (request === checkRequest.current) {
        setReport({ error: error instanceof Error ? error.message : 'The rows could not be checked. Try again.' });
      }
    } finally {
      if (request === checkRequest.current) setChecking(false);
    }
  }

  async function commit() {
    if (!staged) return;
    setBusy(true);
    setReport(null);
    try {
      const committed = await api<Report>(`/api/v1/contact-lists/imports/${staged.id}/commit`, {
        method: 'POST',
        body: JSON.stringify({
          fileBase64,
          sheet: staged.sheet,
          validRowsOnly: true,
          defaultCountry,
          mapping: { phone: phoneColumn, name: nameColumn },
        }),
      });
      setReport(committed);
      setStaged(null);
      setFileBase64('');
      setFile(null);
      setName('');
      await loadLists();
    } catch (error) {
      setReport({ error: error instanceof Error ? error.message : 'Import failed' });
    } finally {
      setBusy(false);
    }
  }

  async function removeList(list: { id: string; name: string }) {
    if (!(await confirm(`Delete the list "${list.name}"?`, 'Delete list'))) return;
    try {
      await api(`/api/v1/contact-lists/${list.id}`, { method: 'DELETE' });
      await listData.mutate((current) => current && { lists: current.lists.filter((l) => l.id !== list.id) }, { revalidate: false });
    } catch (error) {
      setReport({ error: error instanceof Error ? error.message : 'The list could not be deleted.' });
    }
  }

  const countrySelect = (id: string) => (
    <>
      <label htmlFor={id}>Numbers without a country code are from</label>
      <select
        id={id}
        value={defaultCountry}
        disabled={busy}
        onChange={(e) => {
          const country = e.target.value as 'US' | 'IN';
          setDefaultCountry(country);
          if (staged) void recheck(phoneColumn, nameColumn, country);
        }}
      >
        <option value="US">United States / Canada (+1)</option>
        <option value="IN">India (+91)</option>
      </select>
    </>
  );

  const check = staged?.check;
  const sheets = staged?.sheets ?? [];

  return (
    <div>
      <div className="page-title-row">
        <div>
          <h1>Contacts</h1>
          <p className="muted">
            Upload the people to call as an Excel or CSV sheet. Every column you include (order
            number, city, plan…) is kept and appears next to their answers in campaign results.
          </p>
        </div>
      </div>
      <div className="grid two-panel">
        <section className="card">
          <div className="panel-heading">
            <h3>Upload a contact sheet</h3>
            <a
              className="text-link"
              download="voicedial-contacts-template.csv"
              href={`data:text/csv;charset=utf-8,${encodeURIComponent(TEMPLATE)}`}
            >
              Download template
            </a>
          </div>
          {!staged ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void stage();
              }}
            >
              <label htmlFor="list-name">List name</label>
              <input
                id="list-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="For example, March renewals"
              />
              <label htmlFor="contact-file">Spreadsheet (.xlsx, .xls, .ods or .csv, up to 3 MB)</label>
              <input
                id="contact-file"
                type="file"
                accept={ACCEPT}
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  reset();
                }}
              />
              {countrySelect('default-country')}
              <p className="field-note">
                Needs a column of phone numbers; it is found even below a title or summary rows.
                Optional: name, plus consent, consent_at and purpose for consent evidence. Any
                other columns are kept as contact details.
              </p>
              <button
                className="btn"
                style={{ marginTop: 14 }}
                disabled={busy || !name.trim() || !file}
              >
                {busy ? 'Reading sheet…' : 'Preview contacts'}
              </button>
            </form>
          ) : (
            <div>
              <p className="muted">
                {plural(staged.rowCount, 'row')} found
                {staged.sheet && sheets.length > 1 ? ` on the sheet “${staged.sheet}”` : ''} in {file?.name}.
                {staged.headerRow ? ` Column names are on row ${staged.headerRow}.` : ''} Check which
                columns hold the phone number and name.
              </p>
              {!!staged.notices?.length && (
                <div className="notice import-notices" role="note">
                  <ul>
                    {staged.notices.map((notice) => (
                      <li key={notice}>{notice}</li>
                    ))}
                  </ul>
                </div>
              )}
              {sheets.length > 1 && (
                <>
                  <label htmlFor="sheet">Sheet</label>
                  <select
                    id="sheet"
                    value={staged.sheet}
                    disabled={busy}
                    onChange={(e) => void stage(e.target.value)}
                  >
                    {sheets.map((sheet) => (
                      <option key={sheet} value={sheet}>
                        {sheet}
                      </option>
                    ))}
                  </select>
                </>
              )}
              <label htmlFor="phone-column">Phone column</label>
              <select
                id="phone-column"
                value={phoneColumn}
                disabled={busy}
                onChange={(e) => {
                  setPhoneColumn(e.target.value);
                  void recheck(e.target.value, nameColumn, defaultCountry);
                }}
              >
                {staged.headers.map((header) => (
                  <option key={header} value={header}>
                    {header}
                  </option>
                ))}
              </select>
              <label htmlFor="name-column">Name column</label>
              <select
                id="name-column"
                value={nameColumn}
                disabled={busy}
                onChange={(e) => setNameColumn(e.target.value)}
              >
                <option value="">No name column</option>
                {staged.headers.map((header) => (
                  <option key={header} value={header}>
                    {header}
                  </option>
                ))}
              </select>
              {countrySelect('preview-country')}
              {check && (
                <div className="import-check" role="status" aria-live="polite" aria-busy={checking}>
                  <p>
                    {checking ? (
                      'Checking rows…'
                    ) : (
                      <>
                        <strong>{check.validCount.toLocaleString()}</strong> of{' '}
                        {plural(staged.rowCount, 'row')} ready to import.
                        {check.issues.length > 0 &&
                          ` ${plural(check.issues.length, 'row')} will be skipped. Fix them in your sheet and upload it again, or import the rest now.`}
                      </>
                    )}
                  </p>
                  {!checking && check.issues.length > 0 && <IssueSummary issues={check.issues} />}
                </div>
              )}
              <div className="table-scroll" style={{ marginTop: 14 }}>
                <table>
                  <thead>
                    <tr>
                      {staged.previewRows && <th>Row</th>}
                      {staged.headers.map((header) => (
                        <th key={header}>{header}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {staged.preview.map((row, index) => (
                      <tr key={index}>
                        {staged.previewRows && <td className="muted">{staged.previewRows[index]}</td>}
                        {staged.headers.map((header) => (
                          <td key={header}>{row[header]}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="action-row" style={{ marginTop: 14 }}>
                <button
                  className="btn"
                  disabled={busy || checking || !phoneColumn || check?.validCount === 0}
                  onClick={commit}
                >
                  {busy
                    ? 'Importing…'
                    : `Import ${plural(check?.validCount ?? staged.rowCount, 'contact')}`}
                </button>
                <button className="btn secondary" disabled={busy} onClick={reset}>
                  Choose another file
                </button>
              </div>
            </div>
          )}
          {report && (
            <div className="import-result" role="status">
              {report.error ? (
                <p>{report.error}</p>
              ) : (
                <>
                  <strong>{report.imported ?? 0}</strong>
                  <span>
                    contacts imported
                    {report.countries &&
                      ` (${Object.entries(report.countries)
                        .map(([lane, count]) => `${count} ${laneLabel(lane)}`)
                        .join(', ')})`}
                  </span>
                  <span>{plural(report.issues?.length ?? 0, 'row')} skipped</span>
                  {!!report.issues?.length && <IssueSummary issues={report.issues} />}
                </>
              )}
            </div>
          )}
        </section>
        <section className="card data-card">
          <div className="panel-heading">
            <h3>Contact lists</h3>
            {loaded && <span className="muted">{lists.length} total</span>}
          </div>
          {crmUsage && <CrmUsageLine usage={crmUsage} />}
          <table>
            <thead>
              <tr>
                <th>List</th>
                <th>Contacts</th>
                <th>Countries</th>
                <th>Skipped</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {lists.map((list) => (
                <tr key={list.id}>
                  <td>
                    <Link href={`/app/contacts/${list.id}`}>{list.name}</Link>
                    {countedLists.has(list.id) && (
                      <span className="crm-counted" title="A campaign used this list this month">
                        In use this month
                      </span>
                    )}
                  </td>
                  <td>{list.validCount}</td>
                  <td>
                    {Object.entries((list.countriesJson ?? {}) as Record<string, number>)
                      .map(([lane, count]) => `${laneLabel(lane)} ${count}`)
                      .join(' · ') || '—'}
                  </td>
                  <td>{list.issueCount}</td>
                  <td>
                    <div className="action-row">
                      <Link className="table-action" href={`/app/contacts/${list.id}`}>
                        View / edit
                      </Link>
                      <button className="table-action" onClick={() => removeList(list)}>
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!loaded && <TableSkeleton columns={5} />}
          {loaded && lists.length === 0 && (
            <div className="empty-state">No contact lists yet. Upload a sheet to create one.</div>
          )}
        </section>
      </div>
    </div>
  );
}
