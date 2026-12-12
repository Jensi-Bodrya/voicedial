'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { api } from '../../../../lib/api';
import { announceCrmUsageChange } from '../../../../lib/crm-usage';
import { NOT_STARTED_STATUSES, statusLabel } from '../../../../lib/labels';
import { useConfirm } from '../../../components/confirm-dialog';
import { useLivePoll } from '../../../../lib/use-live-poll';
import { CampaignResults, type ActiveCall, type Field, type Row } from './results';
import { CampaignEditor } from './campaign-editor';
import { PageSkeleton } from '../../../components/skeleton';
import { CreditTopUp } from '../../../components/credit-top-up';

type Campaign = {
  id: string;
  name: string;
  status: string;
  pauseReason: string | null;
  concurrency: number;
  agentVersionId: string | null;
  contactListId: string | null;
  scheduleJson?: { startHour?: number; endHour?: number; timezoneOverride?: string };
};
type Live = {
  status: string;
  pauseReason: string | null;
  active: ActiveCall[];
  rows: Row[];
  waitingFor: string | null;
  cursor: string;
};

type RerunGroup = 'no_answer' | 'voicemail' | 'failed' | 'not_heard';
type RerunCounts = Record<RerunGroup, number>;
const RERUN_LABELS: Record<RerunGroup, string> = {
  no_answer: 'Did not pick up or were busy',
  voicemail: 'Went to voicemail',
  failed: 'Call failed to connect',
  not_heard: 'Picked up but could not be heard',
};
const RERUN_ORDER = Object.keys(RERUN_LABELS) as RerunGroup[];


/** Summaries arrive shortly after a call ends. Past this, stop asking until the page is reopened. */
const SUMMARY_WAIT_MS = 5 * 60_000;
/** Beyond this many contacts a tick each stops being readable, so the strip becomes a plain bar. */
const MAX_TICKS = 400;
const REACHED = ['reached'];
const NOT_REACHED = ['no_answer', 'busy', 'voicemail', 'failed', 'opted_out', 'skipped'];

function ContactStrip({ rows, total }: { rows: Row[]; total: number }) {
  const count = (keys: string[]) => rows.filter((r) => keys.includes(r.result)).length;
  const reached = count(REACHED);
  const missed = count(NOT_REACHED);
  const label = `${reached + missed} of ${total} contacts done, ${reached} reached`;
  if (!rows.length) return <div className="contact-strip empty" role="img" aria-label={label} />;
  if (rows.length > MAX_TICKS)
    return (
      <div className="contact-strip bar" role="img" aria-label={label}>
        <i className="reached" style={{ width: `${(reached / total) * 100}%` }} />
        <i className="missed" style={{ width: `${(missed / total) * 100}%` }} />
      </div>
    );
  return (
    <div className="contact-strip" role="img" aria-label={label}>
      {rows.map((r) => (
        <i
          key={r.contactId}
          className={
            REACHED.includes(r.result)
              ? 'reached'
              : NOT_REACHED.includes(r.result)
                ? 'missed'
                : r.result === 'in_progress'
                  ? 'live'
                  : undefined
          }
        />
      ))}
    </div>
  );
}

function statusLine(
  campaign: Campaign,
  rows: Row[],
  active: ActiveCall[],
  waitingFor: string | null,
  audience: number,
  rerun = 0,
) {
  const done = rows.filter((r) => !['not_called', 'in_progress'].includes(r.result)).length;
  const summaries = rows.filter((r) => r.result === 'reached' && !r.analyzed).length;
  switch (campaign.status) {
    case 'RUNNING': {
      if (active.length === 1) {
        const person = rows.find((r) => r.contactId === active[0]!.contactId);
        const who = person?.name || person?.phone || 'the next contact';
        return ['ANSWERED', 'IN_PROGRESS'].includes(active[0]!.state) ? `On a call with ${who}` : `Calling ${who}`;
      }
      if (active.length > 1) return `${active.length} calls in progress`;
      if (waitingFor)
        return `Waiting for calling hours. The next call goes out around ${new Date(waitingFor).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`;
      return 'Placing the next call';
    }
    case 'PAUSED':
      if (active.length) return `Paused. ${active.length} call${active.length === 1 ? '' : 's'} still finishing.`;
      return campaign.pauseReason && campaign.pauseReason !== 'operator' ? campaign.pauseReason : 'Paused. No new calls will start.';
    case 'COMPLETED':
      return summaries
        ? `All ${rows.length} contacts done. Writing ${summaries} summar${summaries === 1 ? 'y' : 'ies'}.`
        : `All ${rows.length} contacts done.${rerun ? ` ${rerun} could not be reached; you can call them again.` : ''}`;
    case 'CANCELLED':
      return `Stopped after ${done} of ${rows.length} contacts.`;
    default:
      return `Ready to call ${audience} contact${audience === 1 ? '' : 's'}.`;
  }
}

export default function CampaignDetail() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const confirm = useConfirm();
  const [editing, setEditing] = useState(false);
  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [audience, setAudience] = useState(0);
  const [rerunCount, setRerunCount] = useState(0);
  const [rerunCounts, setRerunCounts] = useState<RerunCounts | null>(null);
  // Which groups to call again; null while the picker is closed.
  const [picked, setPicked] = useState<RerunGroup[] | null>(null);
  const [listName, setListName] = useState<string | null>(null);
  const [fields, setFields] = useState<Field[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [active, setActive] = useState<ActiveCall[]>([]);
  const [waitingFor, setWaitingFor] = useState<string | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const cursor = useRef('');
  const lastChange = useRef(Date.now());
  // Re-renders the page when the wait for summaries runs out, so polling can stop.
  const [, setSummaryDeadline] = useState(0);

  async function load() {
    // Anything that changes while this loads is picked up by the first live request.
    cursor.current = new Date(Date.now() - 5000).toISOString();
    const [detail, results] = await Promise.all([
      api<{
        campaign: Campaign;
        audienceCount: number;
        contactListName: string | null;
        rerunCount: number;
        rerun: RerunCounts | null;
      }>(
        `/api/v1/campaigns/${id}`,
      ),
      api<{ fields: Field[]; rows: Row[] }>(`/api/v1/campaigns/${id}/results`),
    ]);
    setCampaign(detail.campaign);
    setAudience(detail.audienceCount);
    setRerunCount(detail.rerunCount ?? 0);
    setRerunCounts(detail.rerun ?? null);
    setListName(detail.contactListName);
    setFields(results.fields);
    setRows(results.rows);
  }
  useEffect(() => {
    load().catch(() => setMessage('The campaign could not be loaded.'));
    const startError = new URLSearchParams(window.location.search).get('startError');
    if (startError) setMessage(startError);
  }, [id]);

  // When a run finishes on this page, find out who it could not reach.
  // Only a status change seen here counts; a campaign that loads already completed has these counts.
  const campaignStatus = campaign?.status;
  const seenStatus = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = seenStatus.current;
    seenStatus.current = campaignStatus;
    if (campaignStatus !== 'COMPLETED' || !previous || previous === 'COMPLETED') return;
    api<{ rerunCount: number; rerun: RerunCounts | null }>(`/api/v1/campaigns/${id}`)
      .then((detail) => {
        setRerunCount(detail.rerunCount ?? 0);
        setRerunCounts(detail.rerun ?? null);
      })
      .catch(() => undefined);
  }, [campaignStatus, id]);

  const waitingOnSummaries =
    rows.some((r) => r.result === 'reached' && !r.analyzed) && Date.now() - lastChange.current < SUMMARY_WAIT_MS;
  const watching = Boolean(campaign) && (campaign?.status === 'RUNNING' || active.length > 0 || waitingOnSummaries);

  useLivePoll(async () => {
    const live = await api<Live>(`/api/v1/campaigns/${id}/live?since=${encodeURIComponent(cursor.current)}`);
    cursor.current = live.cursor;
    const signature = (calls: ActiveCall[]) => calls.map((c) => `${c.callId}:${c.state}`).join();
    let changed = live.rows.length > 0;
    setActive((current) => {
      if (signature(current) !== signature(live.active)) changed = true;
      return signature(current) === signature(live.active) ? current : live.active;
    });
    setWaitingFor(live.waitingFor);
    setCampaign((current) => {
      if (!current || (current.status === live.status && current.pauseReason === live.pauseReason)) return current;
      changed = true;
      return { ...current, status: live.status, pauseReason: live.pauseReason };
    });
    if (live.rows.length) {
      lastChange.current = Date.now();
      setRows((current) => {
        const changedRows = new Map(live.rows.map((row) => [row.contactId, row]));
        const merged = current.map((row) => changedRows.get(row.contactId) ?? row);
        const known = new Set(current.map((row) => row.contactId));
        const added = live.rows.filter((row) => !known.has(row.contactId));
        // Everything is new the moment a campaign starts, which is not worth highlighting.
        setFresh(new Set(known.size ? live.rows.map((row) => row.contactId) : []));
        return added.length ? [...merged, ...added] : merged;
      });
    }
    else setFresh((current) => (current.size ? new Set() : current));
    if (!changed && Date.now() - lastChange.current >= SUMMARY_WAIT_MS) setSummaryDeadline(Date.now());
    return changed;
  }, watching, { fastMs: 2000, slowMs: 5000 });

  async function act(action: 'start' | 'pause' | 'resume' | 'cancel') {
    if (
      action === 'cancel' &&
      !(await confirm(
        'Stop calling? Contacts not called yet will not be called. Calls in progress finish first.',
        'Stop calling',
      ))
    )
      return;
    if (!campaign) return;
    const previous = campaign;
    setBusy(action);
    setMessage('');
    // The page answers the click right away; the server confirms behind it.
    const optimistic = { start: 'RUNNING', resume: 'RUNNING', pause: 'PAUSED', cancel: 'CANCELLED' }[action];
    setCampaign({ ...campaign, status: optimistic, pauseReason: action === 'pause' ? 'operator' : null });
    if (action === 'start') cursor.current = new Date(Date.now() - 5000).toISOString();
    lastChange.current = Date.now();
    try {
      await api(`/api/v1/campaigns/${id}/${action}`, { method: 'POST', body: '{}' });
      if (action === 'start' || action === 'resume') announceCrmUsageChange();
    } catch (error) {
      setCampaign(previous);
      setMessage(error instanceof Error ? error.message.replaceAll('_', ' ') : 'That did not go through. Try again.');
    } finally {
      setBusy('');
    }
  }
  const pickedCount = (picked ?? []).reduce((sum, group) => sum + (rerunCounts?.[group] ?? 0), 0);
  async function rerun() {
    if (!campaign || !picked?.length) return;
    setBusy('rerun');
    setMessage('');
    cursor.current = new Date(Date.now() - 5000).toISOString();
    lastChange.current = Date.now();
    try {
      await api(`/api/v1/campaigns/${id}/rerun`, { method: 'POST', body: JSON.stringify({ groups: picked }) });
      announceCrmUsageChange();
      setCampaign({ ...campaign, status: 'RUNNING', pauseReason: null });
      setRerunCount(0);
      setRerunCounts(null);
      setPicked(null);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The second run could not start. Try again.');
    } finally {
      setBusy('');
    }
  }
  async function remove() {
    if (!(await confirm('Delete this campaign? Its call records are kept.', 'Delete campaign'))) return;
    setBusy('delete');
    try {
      await api(`/api/v1/campaigns/${id}`, { method: 'DELETE' });
      router.push('/app/campaigns');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The campaign could not be deleted.');
      setBusy('');
    }
  }

  if (!campaign)
    return (
      <div>
        <Link className="back-link" href="/app/campaigns">
          Campaigns
        </Link>
        <PageSkeleton title="Campaign" message={message} />
      </div>
    );
  const { status } = campaign;
  const notStarted = NOT_STARTED_STATUSES.includes(status);
  const total = rows.length || audience;
  const done = rows.filter((r) => !['not_called', 'in_progress'].includes(r.result)).length;
  const needsCredits = /credits/i.test(campaign.pauseReason ?? '') || /credits/i.test(message);
  const line = statusLine(campaign, rows, active, waitingFor, audience, rerunCount);

  return (
    <div>
      <Link className="back-link" href="/app/campaigns">
        Campaigns
      </Link>
      <div className="page-title-row campaign-title">
        <div>
          <h1>{campaign.name}</h1>
          {listName && <p className="muted">{listName}</p>}
        </div>
        <div className="action-row">
          {notStarted && (
            <button className="btn" disabled={Boolean(busy)} onClick={() => act('start')}>
              Start calling
            </button>
          )}
          {status === 'RUNNING' && (
            <button className="btn secondary" disabled={Boolean(busy)} onClick={() => act('pause')}>
              Pause
            </button>
          )}
          {status === 'PAUSED' && (
            <button className="btn" disabled={Boolean(busy)} onClick={() => act('resume')}>
              Resume
            </button>
          )}
          {status === 'COMPLETED' && rerunCount > 0 && (
            <button
              className="btn"
              disabled={Boolean(busy) || picked !== null}
              onClick={() => setPicked(RERUN_ORDER.filter((group) => (rerunCounts?.[group] ?? 0) > 0))}
            >
              Call {rerunCount} again…
            </button>
          )}
          {['RUNNING', 'PAUSED', 'SCHEDULED'].includes(status) && (
            <button className="btn danger" disabled={Boolean(busy)} onClick={() => act('cancel')}>
              Stop calling
            </button>
          )}
          {notStarted && (
            <button className="btn secondary" disabled={Boolean(busy)} onClick={() => setEditing(!editing)}>
              {editing ? 'Close' : 'Edit'}
            </button>
          )}
          {!['SCHEDULED', 'RUNNING', 'PAUSED'].includes(status) && (
            <button className="btn danger" disabled={Boolean(busy)} onClick={remove}>
              Delete
            </button>
          )}
        </div>
      </div>
      {status === 'COMPLETED' && picked && rerunCounts && (
        <section className="rerun-picker" aria-label="Who to call again">
          <strong>Who should be called again?</strong>
          <div className="rerun-groups">
            {RERUN_ORDER.filter((group) => rerunCounts[group] > 0).map((group) => (
              <label key={group} className="checkbox-label">
                <input
                  type="checkbox"
                  checked={picked.includes(group)}
                  onChange={(e) =>
                    setPicked(e.target.checked ? [...picked, group] : picked.filter((item) => item !== group))
                  }
                />
                {RERUN_LABELS[group]} <span className="muted">{rerunCounts[group]}</span>
              </label>
            ))}
          </div>
          <p className="muted">Their results update when the new calls finish. Opted-out numbers are never called.</p>
          <div className="action-row">
            <button className="btn secondary btn-small" disabled={busy === 'rerun'} onClick={() => setPicked(null)}>
              Cancel
            </button>
            <button className="btn btn-small" disabled={Boolean(busy) || !pickedCount} onClick={rerun}>
              {busy === 'rerun'
                ? 'Starting…'
                : `Call ${pickedCount} ${pickedCount === 1 ? 'person' : 'people'} again`}
            </button>
          </div>
        </section>
      )}
      {message && (
        <p className="notice" role="alert">
          {message}
          {needsCredits && (
            <>
              {' '}
              <CreditTopUp shortBy={1000} returnPath={`/app/campaigns/${id}`} label="Add 1,000 credits" />
            </>
          )}
        </p>
      )}
      {editing && (
        <CampaignEditor
          campaign={campaign}
          onSaved={async () => {
            setEditing(false);
            announceCrmUsageChange();
            await load();
            setMessage('Campaign saved.');
          }}
        />
      )}
      <section className="campaign-live" aria-live="polite">
        <div className="campaign-live-head">
          <span className={`campaign-status ${status.toLowerCase()}`}>{statusLabel(status)}</span>
          <strong className="campaign-line">{line}</strong>
          <span className="campaign-count">
            {done} of {total} done
          </span>
        </div>
        <ContactStrip rows={rows} total={total} />
        {status === 'PAUSED' && needsCredits && !message && (
          <p className="field-note">
            Calls paused because credits ran out. Add credits, then resume.{' '}
            <CreditTopUp shortBy={1000} returnPath={`/app/campaigns/${id}`} label="Add 1,000 credits" />
          </p>
        )}
      </section>
      <CampaignResults id={id} fields={fields} rows={rows} active={active} fresh={fresh} />
    </div>
  );
}
