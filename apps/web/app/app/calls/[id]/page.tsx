'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { errorMessage, useApi } from '../../../../lib/use-api';
import { api } from '../../../../lib/api';
import { displayValue } from '../../../../lib/labels';
import { callFailureMessage, customerMessage } from '../../../../lib/customer-message';
import { PageSkeleton } from '../../../components/skeleton';

export default function CallDetail() {
  const { id } = useParams<{ id: string }>();
  const { data, error: loadError } = useApi<any>(`/api/v1/calls/${id}`);
  const [jump, setJump] = useState<number | null>(null);
  const [focusTurnId, setFocusTurnId] = useState<string | null>(null);
  const error = loadError ? 'The call evidence could not be loaded.' : '';
  // Review links point at #turn-<id>; the rows only exist after the fetch, so scroll once they render.
  useEffect(() => {
    if (!data) return;
    const turnId = window.location.hash.startsWith('#turn-') ? window.location.hash.slice(6) : null;
    if (!turnId) return;
    setFocusTurnId(turnId);
    document.getElementById(`turn-${turnId}`)?.scrollIntoView({ block: 'center' });
  }, [data]);
  if (!data) return <PageSkeleton title="Call evidence" message={error} />;
  const latency = data.quality?.latencyJson ?? {};
  const usageTotal = (data.usage ?? []).reduce(
    (sum: number, item: any) => sum + Number(item.cost ?? 0),
    0,
  );
  return (
    <div>
      <Link className="back-link" href="/app/calls">
        ← Calls
      </Link>
      <div className="page-title-row">
        <div>
          <h1>Call evidence</h1>
          <p>
            <span className="pill">{String(data.call.state).toLowerCase()}</span>{' '}
            <span className="muted">
              {data.call.outcome ??
                (data.call.state === 'FAILED'
                  ? callFailureMessage(data.call.failureReason)
                  : 'Outcome pending')}, {data.call.durationSeconds ?? 0}s
            </span>
          </p>
        </div>
      </div>
      <section className="card" style={{ marginBottom: 20 }}>
        <h3>Call record</h3>
        <div className="record-row">
          <span>Started</span>
          <span>
            {new Date(data.call.startedAt ?? data.call.createdAt).toLocaleString('en-IN')}
          </span>
        </div>
        <div className="record-row">
          <span>Calling service</span>
          <span>VoiceDial voice</span>
        </div>
        <div className="record-row">
          <span>Agent version</span>
          <span>
            {data.agentVersion ? `Version ${data.agentVersion.versionNo}` : 'Draft or legacy agent'}
          </span>
        </div>
        {data.agentVersion?.business && (
          <>
            <div className="record-row">
              <span>Business</span>
              <span>{data.agentVersion.business.businessName}</span>
            </div>
            <div className="record-row">
              <span>Call objective</span>
              <span>{data.agentVersion.business.objective}</span>
            </div>
          </>
        )}
        <div className="record-row">
          <span>Analysis</span>
          <span>{data.feedback?.status?.toLowerCase() ?? 'Pending'}</span>
        </div>
        {data.feedback?.summary && <p>{data.feedback.summary}</p>}
        {data.recordingPlaybackAvailable ? (
          <CallRecording callId={id} />
        ) : (
          <p className="field-note">
            {['COMPLETED', 'FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED'].includes(data.call.state)
              ? 'No recording was saved for this call. The transcript and extracted answers are below.'
              : 'The recording appears here a minute or so after the call ends.'}
          </p>
        )}
      </section>
      <div className="grid evidence-grid">
        <section className="card transcript-card">
          <div className="panel-heading">
            <h3>Verbatim transcript</h3>
            <span className="muted">{data.turns.length} turns</span>
          </div>
          <div className="transcript-list">
            {(data.turns as any[]).map((turn) => (
              <div
                key={turn.id}
                id={`turn-${turn.id}`}
                className={`transcript-row ${
                  focusTurnId === turn.id || (jump !== null && jump === turn.startMs)
                    ? 'selected'
                    : ''
                }`}
              >
                <span>
                  {turn.speaker}, {turn.language ?? 'language pending'}
                </span>
                <p>{turn.verbatimText}</p>
                {turn.translatedText && <small>{turn.translatedText}</small>}
                {turn.interrupted && <span className="pill">interrupted</span>}
              </div>
            ))}
          </div>
          {data.turns.length === 0 && (
            <div className="empty-state">
              Transcript turns appear as the realtime session returns them.
            </div>
          )}
        </section>
        <div className="grid evidence-side">
          <section className="card">
            <div className="panel-heading">
              <h3>Extracted fields</h3>
              <span className="muted">{data.fields.length}</span>
            </div>
            {(data.fields as any[]).map((field) => (
              <button
                key={field.id}
                className="evidence-field"
                onClick={() => {
                  const evidence = (data.evidence as any[]).find(
                    (item) => item.fieldResultId === field.id,
                  );
                  setJump(evidence?.audioStartMs ?? null);
                  setFocusTurnId(evidence?.turnId ?? null);
                  if (evidence?.turnId) {
                    document
                      .getElementById(`turn-${evidence.turnId}`)
                      ?.scrollIntoView({ block: 'center' });
                  }
                }}
              >
                <span>{field.fieldId.replaceAll('_', ' ')}</span>
                <strong>
                  {typeof field.valueJson === 'boolean'
                    ? field.valueJson
                      ? 'Yes'
                      : 'No'
                    : displayValue(field.valueJson)}
                </strong>
                <small>{Math.round(Number(field.confidence ?? 0) * 100)}% confidence</small>
              </button>
            ))}
            {data.fields.length === 0 && (
              <div className="empty-state">No structured result was extracted from this call.</div>
            )}
          </section>
          <section className="card">
            <div className="panel-heading">
              <h3>Latency and estimated cost</h3>
              <span className="muted">usage estimates</span>
            </div>
            {Object.entries(latency).map(([key, value]) => (
              <div className="record-row" key={key}>
                <span>{customerMessage(key.replaceAll('_', ' '), 'Response timing')}</span>
                <span>
                  {Number.isFinite(Number(value)) ? `${Number(value)} ms` : 'Not recorded'}
                </span>
              </div>
            ))}
            {(data.usage as any[]).map((item) => (
              <div className="record-row" key={item.id}>
                <span>{customerMessage(item.category, 'Voice usage')}</span>
                <span>₹{Number(item.cost ?? 0).toFixed(2)}</span>
              </div>
            ))}
            <div className="record-row total">
              <span>Total</span>
              <span>{data.usage.length ? `₹${usageTotal.toFixed(2)}` : 'Not recorded'}</span>
            </div>
          </section>
          <section className="card">
            <div className="panel-heading">
              <h3>Call activity</h3>
              <span className="muted">{data.traces?.length ?? 0}</span>
            </div>
            {(data.traces as any[] | undefined)?.map((trace) => (
              <details className="trace" key={trace.id}>
                <summary>
                  <span>Voice service</span>
                  <span>
                    {customerMessage(String(trace.event).replaceAll('_', ' '), 'Call update')}
                  </span>
                </summary>
                <p className="muted">{new Date(trace.createdAt).toLocaleString('en-IN')}</p>
              </details>
            ))}
            {!data.traces?.length && (
              <div className="empty-state">Activity appears after the live call begins.</div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

/**
 * The link is asked for only when someone presses play: some providers' links expire within
 * minutes, so one fetched with the page would often be dead by the time it is used.
 */
function CallRecording({ callId }: { callId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  async function load() {
    setLoading(true);
    setError('');
    try {
      const res = await api<{ url: string }>(`/api/v1/calls/${callId}/recording-url`);
      setUrl(res.url);
    } catch (err) {
      setError(errorMessage(err, 'The recording could not be loaded. Please try again.'));
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="call-recording">
      <div className="record-row">
        <span>Recording</span>
        {url ? (
          <audio
            src={url}
            controls
            autoPlay
            preload="auto"
            aria-label="Call recording"
            // An expired link fails to load; asking again gets a fresh one.
            onError={() => {
              setUrl(null);
              setError('The recording link expired. Press play to load it again.');
            }}
          />
        ) : (
          <button className="btn btn-small secondary" onClick={load} disabled={loading}>
            {loading ? 'Loading…' : 'Play recording'}
          </button>
        )}
      </div>
      {error && <p className="field-note">{error}</p>}
    </div>
  );
}
