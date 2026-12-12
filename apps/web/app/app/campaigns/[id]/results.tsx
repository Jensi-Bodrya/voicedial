'use client';

import { useDeferredValue, useMemo, useState } from 'react';
import Link from 'next/link';
import { apiResponse } from '../../../../lib/api';

export type ResultKey =
  | 'reached'
  | 'no_answer'
  | 'busy'
  | 'voicemail'
  | 'failed'
  | 'opted_out'
  | 'in_progress'
  | 'not_called'
  | 'skipped';
export type Field = { id: string; label: string; type: string };
export type Row = {
  contactId: string;
  name: string;
  phone: string;
  details: Record<string, string>;
  result: ResultKey;
  goalAchieved: boolean | null;
  attempts: number;
  lastCallId: string | null;
  durationSeconds: number | null;
  answers: Record<string, string>;
  summary: string;
  sentiment: string;
  flags: string[];
  analyzed: boolean;
};
export type ActiveCall = { contactId: string | null; callId: string; state: string };

const RESULT_LABELS: Record<ResultKey, string> = {
  reached: 'Reached',
  no_answer: 'No answer',
  busy: 'Busy',
  voicemail: 'Voicemail',
  failed: 'Failed',
  opted_out: 'User denied calling',
  in_progress: 'Calling',
  not_called: 'Not called yet',
  skipped: 'Skipped',
};
const CALL_STATE_LABELS: Record<string, string> = {
  RINGING: 'Ringing',
  ANSWERED: 'On a call',
  IN_PROGRESS: 'On a call',
  ENDING: 'Finishing',
};
const NOT_REACHED: ResultKey[] = ['no_answer', 'busy', 'voicemail', 'failed'];
const PAGE = 50;

type View = {
  key: string;
  label: string;
  matches: (row: Row) => boolean;
  /** How this view is asked for when downloading. */
  query: Record<string, string>;
};
const VIEWS: View[] = [
  { key: 'not_called', label: 'To call', matches: (r) => r.result === 'not_called', query: { result: 'not_called' } },
  { key: 'in_progress', label: 'Calling now', matches: (r) => r.result === 'in_progress', query: { result: 'in_progress' } },
  { key: 'reached', label: 'Reached', matches: (r) => r.result === 'reached', query: { result: 'reached' } },
  { key: 'not_reached', label: 'Not reached', matches: (r) => NOT_REACHED.includes(r.result), query: { result: 'not_reached' } },
  { key: 'opted_out', label: 'Opted out', matches: (r) => r.result === 'opted_out', query: { result: 'opted_out' } },
  { key: 'skipped', label: 'Skipped', matches: (r) => r.result === 'skipped', query: { result: 'skipped' } },
  { key: 'flagged', label: 'Flagged', matches: (r) => r.flags.length > 0, query: { flagged: 'yes' } },
  { key: 'goal_met', label: 'Goal met', matches: (r) => r.goalAchieved === true, query: { goal: 'yes' } },
  { key: 'goal_missed', label: 'Goal missed', matches: (r) => r.goalAchieved === false, query: { goal: 'no' } },
];

function percent(part: number, whole: number) {
  return whole ? `${Math.round((part / whole) * 100)}%` : '';
}

/** Choice-style answers are tallied; free text only counts as answered. */
function answerBreakdown(rows: Row[], fields: Field[]) {
  return fields.map((field) => {
    const answered = rows.map((r) => r.answers[field.id] ?? '').filter(Boolean);
    const counts: Record<string, number> = {};
    if (!['free_text', 'short_text', 'date'].includes(field.type))
      for (const value of answered)
        for (const part of field.type === 'multiple_choice' ? value.split(', ') : [value])
          counts[part] = (counts[part] ?? 0) + 1;
    const numbers = answered.map(Number).filter((n) => Number.isFinite(n));
    return {
      ...field,
      answered: answered.length,
      entries: Object.entries(counts).sort((a, b) => b[1] - a[1]),
      average:
        ['rating', 'number'].includes(field.type) && numbers.length
          ? numbers.reduce((a, b) => a + b, 0) / numbers.length
          : null,
    };
  });
}

export function CampaignResults({
  id,
  fields,
  rows,
  active,
  fresh,
}: {
  id: string;
  fields: Field[];
  rows: Row[];
  active: ActiveCall[];
  fresh: Set<string>;
}) {
  const [view, setView] = useState('');
  const [q, setQ] = useState('');
  // Typing stays responsive on large campaigns; the table catches up a moment later.
  const deferredQ = useDeferredValue(q);
  const [answer, setAnswer] = useState<{ fieldId: string; label: string; value: string } | null>(null);
  const [page, setPage] = useState(0);
  const [downloading, setDownloading] = useState('');
  const [error, setError] = useState('');

  const callState = useMemo(() => new Map(active.map((call) => [call.contactId, call.state])), [active]);
  const counts = useMemo(
    () => VIEWS.map((v) => ({ view: v, count: rows.filter(v.matches).length })).filter((c) => c.count > 0),
    [rows],
  );
  const breakdown = useMemo(
    () => answerBreakdown(rows, fields).filter((field) => field.answered > 0),
    [rows, fields],
  );
  const selected = VIEWS.find((v) => v.key === view);
  const visible = useMemo(() => {
    const needle = deferredQ.trim().toLowerCase();
    const matching = rows.filter(
      (r) =>
        (!selected || selected.matches(r)) &&
        (!answer || (r.answers[answer.fieldId] ?? '').split(', ').includes(answer.value)) &&
        (!needle ||
          [r.name, r.phone, r.summary, ...r.flags, ...Object.values(r.details), ...Object.values(r.answers)]
            .join(' ')
            .toLowerCase()
            .includes(needle)),
    );
    // Calls in progress stay at the top, so what is happening now is always on screen.
    return [
      ...matching.filter((r) => r.result === 'in_progress'),
      ...matching.filter((r) => r.result !== 'in_progress'),
    ];
  }, [rows, selected, deferredQ, answer]);
  const filtered = visible.length !== rows.length;
  const pageRows = visible.slice(page * PAGE, page * PAGE + PAGE);

  function choose(next: string) {
    setView(next === view ? '' : next);
    setPage(0);
  }
  function clearFilters() {
    setView('');
    setQ('');
    setAnswer(null);
    setPage(0);
  }

  async function download(format: 'xlsx' | 'csv') {
    setDownloading(format);
    setError('');
    try {
      const params = new URLSearchParams({ ...selected?.query, format });
      if (q.trim()) params.set('q', q.trim());
      if (answer) params.set(`answer.${answer.fieldId}`, answer.value);
      const res = await apiResponse(`/api/v1/campaigns/${id}/results/export?${params}`);
      if (!res.ok) throw new Error();
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `campaign-results.${format}`;
      link.click();
      URL.revokeObjectURL(url);
    } catch {
      setError('The results file could not be downloaded. Try again.');
    } finally {
      setDownloading('');
    }
  }

  return (
    <section className="results">
      <div className="result-views" role="group" aria-label="Show contacts">
        <button type="button" className="result-view" aria-pressed={!view} onClick={() => choose('')}>
          <strong>{rows.length}</strong> All
        </button>
        {counts.map(({ view: option, count }) => (
          <button
            key={option.key}
            type="button"
            className="result-view"
            aria-pressed={view === option.key}
            onClick={() => choose(option.key)}
          >
            <strong>{count}</strong> {option.label}
          </button>
        ))}
      </div>

      <div className="results-tools">
        <input
          aria-label="Search contacts"
          placeholder="Search name, phone or answer"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setPage(0);
          }}
        />
        {answer && (
          <button type="button" className="table-action" onClick={() => setAnswer(null)}>
            Clear {answer.label}: {answer.value}
          </button>
        )}
        {(view || q) && (
          <button type="button" className="table-action" onClick={clearFilters}>
            Clear filters
          </button>
        )}
        <span className="results-download">
          <button className="table-action" disabled={!!downloading || !rows.length} onClick={() => download('xlsx')}>
            {downloading === 'xlsx' ? 'Preparing…' : 'Download Excel'}
          </button>
          <button className="table-action" disabled={!!downloading || !rows.length} onClick={() => download('csv')}>
            {downloading === 'csv' ? 'Preparing…' : 'Download CSV'}
          </button>
        </span>
      </div>
      {error && <p className="notice" role="alert">{error}</p>}
      {filtered && (
        <p className="muted results-count">
          {visible.length} of {rows.length} contacts. Downloads include only these.
        </p>
      )}

      <div className="table-scroll results-table">
        <table>
          <thead>
            <tr>
              <th>Contact</th>
              <th>Status</th>
              <th>Summary</th>
              <th>Flags</th>
              {fields.map((f) => (
                <th key={f.id}>{f.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((r) => (
              <tr key={r.contactId} className={fresh.has(r.contactId) ? 'row-fresh' : undefined}>
                <td>
                  {r.lastCallId ? <Link href={`/app/calls/${r.lastCallId}`}>{r.name || r.phone}</Link> : r.name || r.phone}
                  {r.name && <span className="contact-phone">{r.phone}</span>}
                </td>
                <td>
                  <span className={`call-status ${r.result}`}>
                    {r.result === 'in_progress'
                      ? (CALL_STATE_LABELS[callState.get(r.contactId) ?? ''] ?? RESULT_LABELS.in_progress)
                      : RESULT_LABELS[r.result]}
                  </span>
                  {r.goalAchieved !== null && (
                    <span className="contact-phone">{r.goalAchieved ? 'Goal met' : 'Goal missed'}</span>
                  )}
                </td>
                <td className="summary-cell">
                  {r.summary || (r.result === 'reached' && !r.analyzed ? <span className="muted">Writing summary…</span> : '')}
                </td>
                <td className="flags-cell">
                  {r.flags.map((flag) => (
                    <span className="flag" key={flag}>
                      {flag}
                    </span>
                  ))}
                </td>
                {fields.map((f) => (
                  <td key={f.id}>{r.answers[f.id]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && <div className="empty-state">Contacts appear here when the campaign starts.</div>}
      {rows.length > 0 && !visible.length && <div className="empty-state">No contacts match this filter.</div>}
      {visible.length > PAGE && (
        <div className="action-row" style={{ marginTop: 12 }}>
          <button className="table-action" disabled={page === 0} onClick={() => setPage(page - 1)}>
            Previous
          </button>
          <span className="muted">
            Page {page + 1} of {Math.ceil(visible.length / PAGE)}
          </span>
          <button
            className="table-action"
            disabled={(page + 1) * PAGE >= visible.length}
            onClick={() => setPage(page + 1)}
          >
            Next
          </button>
        </div>
      )}

      {breakdown.some((field) => field.entries.length > 0 || field.average !== null) && (
        <details className="answer-details">
          <summary>Answer breakdown</summary>
          <div className="answer-grid">
            {breakdown.map((field) => {
              const top = field.entries[0]?.[1] ?? 0;
              return (
                <div className="answer-block" key={field.id}>
                  <strong>{field.label}</strong>
                  <span className="muted">
                    {field.answered} answered
                    {field.average != null && `, average ${field.average.toFixed(1)}`}
                  </span>
                  {field.entries.slice(0, 6).map(([value, count]) => (
                    <button
                      type="button"
                      className="answer-bar"
                      key={value}
                      title={`Show contacts who answered ${value}`}
                      onClick={() => {
                        setAnswer({ fieldId: field.id, label: field.label, value });
                        setPage(0);
                      }}
                    >
                      <span className="answer-bar-label">{value}</span>
                      <span className="answer-bar-track">
                        <span style={{ width: `${(count / top) * 100}%` }} />
                      </span>
                      <span className="answer-bar-count">
                        {count}, {percent(count, field.answered)}
                      </span>
                    </button>
                  ))}
                </div>
              );
            })}
          </div>
        </details>
      )}
    </section>
  );
}
