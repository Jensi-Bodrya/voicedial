'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '../../../lib/api';
import { useApi, useLoadMore } from '../../../lib/use-api';
import { displayValue } from '../../../lib/labels';
import { TableSkeleton } from '../../components/skeleton';

type Decision = 'accept' | 'correct';
type Draft = { decision?: Decision; value: string; notes: string };

function parseValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function label(reason: string | undefined) {
  return String(reason ?? 'MANUAL_REVIEW')
    .replaceAll('_', ' ')
    .toLowerCase();
}

export default function ReviewPage() {
  const list = useApi<{ tasks: any[]; nextCursor?: string | null }>('/api/v1/review-tasks');
  const more = useLoadMore<any>('/api/v1/review-tasks', 'tasks', list.data);
  const tasks = [...(list.data?.tasks ?? []), ...more.items];
  const loaded = !list.loading;
  const [selected, setSelected] = useState<any>(null);
  const [callData, setCallData] = useState<any>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState('');

  useEffect(() => {
    if (list.error) setMessage('Sign in to load review work.');
  }, [list.error]);

  async function openReview(task: any) {
    setBusy(true);
    setOpening(task.id);
    setMessage('');
    try {
      const detail = await api<any>(`/api/v1/calls/${task.callId}`);
      setSelected(task);
      setCallData(detail);
      setDrafts({});
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not open call evidence.');
    } finally {
      setBusy(false);
      setOpening('');
    }
  }

  function close() {
    setSelected(null);
    setCallData(null);
    setDrafts({});
  }

  function updateDraft(fieldId: string, patch: Partial<Draft>, current: unknown) {
    setDrafts((prev) => {
      const base = prev[fieldId] ?? {
        value: current === undefined || current === null ? '' : displayValue(current),
        notes: '',
      };
      return { ...prev, [fieldId]: { ...base, ...patch } };
    });
  }

  const fields: any[] = callData?.fields ?? [];
  const flaggedIds: string[] = selected
    ? selected.fieldIdsJson?.length
      ? selected.fieldIdsJson
      : fields.map((f) => f.fieldId)
    : [];
  const reasons: Record<string, string> = selected?.reasonsJson ?? {};
  const otherFields = fields.filter((f) => !flaggedIds.includes(f.fieldId));
  const ready = Object.entries(drafts).filter(
    ([, d]) => d.decision === 'accept' || (d.decision === 'correct' && d.value.trim()),
  );

  async function save() {
    if (!selected || ready.length === 0) return;
    setBusy(true);
    setMessage('');
    try {
      if (selected.status === 'open') {
        await api(`/api/v1/review-tasks/${selected.id}/claim`, { method: 'POST', body: '{}' });
      }
      const result = await api<{ completed: boolean; remainingFieldIds: string[] }>(
        `/api/v1/review-tasks/${selected.id}/complete`,
        {
          method: 'POST',
          body: JSON.stringify({
            corrections: ready.map(([fieldId, d]) => ({
              fieldId,
              decision: d.decision,
              correctedValue: d.decision === 'correct' ? parseValue(d.value) : undefined,
              notes: d.notes || undefined,
            })),
          }),
        },
      );
      if (result.completed) {
        close();
        setMessage('Review complete. Each answer was saved as its own review event.');
      } else {
        setSelected({ ...selected, status: 'claimed' });
        setDrafts({});
        setMessage(`Saved. Still to review: ${result.remainingFieldIds.join(', ')}.`);
      }
      await list.mutate();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save the review.');
    } finally {
      setBusy(false);
    }
  }

  function renderField(fieldId: string, flagged: boolean) {
    const row = fields.find((f) => f.fieldId === fieldId);
    const evidence = (callData?.evidence as any[] | undefined)?.find(
      (e) => e.fieldResultId === row?.id,
    );
    const draft = drafts[fieldId];
    return (
      <div className="review-field" key={fieldId}>
        <div className="review-field-head">
          <strong>{fieldId}</strong>
          {flagged && <span className="pill">{label(reasons[fieldId] ?? selected?.reason)}</span>}
        </div>
        <div className="review-field-value">
          <span>{displayValue(row?.valueJson)}</span>
          {row && <small>{Math.round(Number(row.confidence ?? 0) * 100)}% confidence</small>}
        </div>
        {evidence?.verbatimQuote ? (
          <blockquote className="review-quote">
            “{evidence.verbatimQuote}”
            {evidence.turnId ? (
              <Link href={`/app/calls/${selected.callId}#turn-${evidence.turnId}`}>
                Open in transcript
              </Link>
            ) : (
              <small>Not found in the transcript</small>
            )}
          </blockquote>
        ) : (
          <p className="muted review-quote-missing">
            No quote from the caller supports this value.
          </p>
        )}
        <div className="action-row">
          <button
            className={`btn btn-small ${draft?.decision === 'accept' ? '' : 'secondary'}`}
            disabled={busy || !row}
            onClick={() => updateDraft(fieldId, { decision: 'accept' }, row?.valueJson)}
          >
            Correct
          </button>
          <button
            className={`btn btn-small ${draft?.decision === 'correct' ? '' : 'secondary'}`}
            disabled={busy}
            onClick={() => updateDraft(fieldId, { decision: 'correct' }, row?.valueJson)}
          >
            Fix
          </button>
        </div>
        {draft?.decision === 'correct' && (
          <>
            <label htmlFor={`value-${fieldId}`}>Corrected value</label>
            <input
              id={`value-${fieldId}`}
              value={draft.value}
              onChange={(event) =>
                updateDraft(fieldId, { value: event.target.value }, row?.valueJson)
              }
            />
          </>
        )}
        {draft?.decision && (
          <>
            <label htmlFor={`notes-${fieldId}`}>Note</label>
            <input
              id={`notes-${fieldId}`}
              value={draft.notes}
              placeholder="What in the call supports this?"
              onChange={(event) =>
                updateDraft(fieldId, { notes: event.target.value }, row?.valueJson)
              }
            />
          </>
        )}
      </div>
    );
  }

  const openCount = tasks.filter((task) => task.status !== 'completed').length;
  return (
    <div>
      <div className="page-title-row">
        <div>
          <h1>Review queue</h1>
          <p className="muted">
            Check each flagged answer against what the caller said, then mark it correct or fix it.
          </p>
        </div>
        <span className="pill">{openCount} open</span>
      </div>
      {message && <p className="notice">{message}</p>}
      {selected && (
        <section className="card review-editor">
          <div className="panel-heading">
            <div>
              <h3>Review {selected.callId}</h3>
              <p className="muted">
                {flaggedIds.length} flagged {flaggedIds.length === 1 ? 'answer' : 'answers'}.{' '}
                <Link href={`/app/calls/${selected.callId}`}>Open call evidence</Link>
              </p>
            </div>
            <button className="btn secondary" onClick={close}>
              Close
            </button>
          </div>
          {flaggedIds.length ? (
            flaggedIds.map((fieldId) => renderField(fieldId, true))
          ) : (
            <div className="empty-state">
              This call has no extracted fields to review.{' '}
              <Link href={`/app/calls/${selected.callId}`}>Inspect the call</Link>.
            </div>
          )}
          {otherFields.length > 0 && (
            <details className="review-other">
              <summary>
                {otherFields.length} other {otherFields.length === 1 ? 'answer' : 'answers'} (not
                flagged)
              </summary>
              {otherFields.map((f) => renderField(f.fieldId, false))}
            </details>
          )}
          <div className="action-row" style={{ marginTop: 14 }}>
            <button className="btn" disabled={busy || ready.length === 0} onClick={save}>
              {busy
                ? 'Saving…'
                : ready.length
                  ? `Save ${ready.length} ${ready.length === 1 ? 'answer' : 'answers'}`
                  : 'Save'}
            </button>
          </div>
        </section>
      )}
      <section className="card data-card" style={{ marginTop: 20 }}>
        <div className="panel-heading">
          <h3>Tasks</h3>
          {loaded && (
            <span className="muted">
              {tasks.length}
              {more.hasMore ? '+' : ''} total
            </span>
          )}
        </div>
        <table>
          <thead>
            <tr>
              <th>Call</th>
              <th>Flagged answers</th>
              <th>Reason</th>
              <th>Priority</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => (
              <tr key={task.id}>
                <td>
                  <Link href={`/app/calls/${task.callId}`}>{task.callId}</Link>
                </td>
                <td>{task.fieldIdsJson?.length ? task.fieldIdsJson.join(', ') : '—'}</td>
                <td>{label(task.reason)}</td>
                <td>{task.priority}</td>
                <td>
                  <span className="pill">{task.status}</span>
                </td>
                <td>
                  {task.status !== 'completed' && (
                    <button
                      className="table-action"
                      disabled={busy}
                      onClick={() => openReview(task)}
                    >
                      {opening === task.id ? 'Opening…' : 'Review'}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {more.hasMore && (
          <button
            className="btn secondary"
            type="button"
            disabled={more.busy}
            onClick={() => void more.loadMore().catch(() => undefined)}
          >
            {more.busy ? 'Loading…' : 'Load more'}
          </button>
        )}
        {!loaded && <TableSkeleton columns={6} />}
        {loaded && tasks.length === 0 && (
          <div className="empty-state">The queue is clear. Flagged answers will appear here.</div>
        )}
      </section>
    </div>
  );
}
