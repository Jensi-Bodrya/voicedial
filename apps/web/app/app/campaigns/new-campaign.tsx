'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { api } from '../../../lib/api';
import { useApi } from '../../../lib/use-api';
import { CardSkeleton } from '../../components/skeleton';
import { CallingTimezone } from './calling-timezone';
import { hourLabel, ScheduleFields } from './schedule-fields';
import { CreditTopUp } from '../../components/credit-top-up';

// A rough length for planning credits; most answered calls are shorter, unanswered ones cost nothing.
const ESTIMATED_MINUTES_PER_CONTACT = 1.5;

type Setup = {
  agents: Array<{ id: string; name: string; versionId: string }>;
  lists: Array<{ id: string; name: string; validCount: number; countries: Record<string, number> | null }>;
  numbers: Array<{ id: string; e164: string; provider: string }>;
  credits: number;
  callCreditsPerMinute: number;
  maxLines: number;
};

const LANES = [
  { lane: 'US_CA', provider: 'telnyx', prefix: '+1', name: 'US / Canada', legalStart: 8, legalEnd: 21 },
  { lane: 'IN', provider: 'plivo', prefix: '+91', name: 'India', legalStart: 9, legalEnd: 21 },
] as const;

export function NewCampaign({ onClose }: { onClose: () => void }) {
  const { data: loadedSetup, error: setupError } = useApi<Setup>('/api/v1/campaigns/setup');
  const setup = loadedSetup ?? null;
  const [listId, setListId] = useState('');
  const [versionId, setVersionId] = useState('');
  const [name, setName] = useState('');
  const [startHour, setStartHour] = useState(10);
  const [endHour, setEndHour] = useState(18);
  const [timezoneOverride, setTimezoneOverride] = useState('');
  const [lines, setLines] = useState(1);
  const [callers, setCallers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const savedId = useRef<string | null>(null);

  // With only one list or one agent there is nothing to choose.
  const onlyList = setup?.lists.length === 1 ? setup.lists[0]!.id : '';
  const onlyAgent = setup?.agents.length === 1 ? setup.agents[0]!.versionId : '';
  useEffect(() => {
    if (onlyList) setListId((current) => current || onlyList);
  }, [onlyList]);
  useEffect(() => {
    if (onlyAgent) setVersionId((current) => current || onlyAgent);
  }, [onlyAgent]);
  useEffect(() => {
    if (setupError) setMessage('The campaign form could not be loaded. Refresh to try again.');
  }, [setupError]);

  const list = setup?.lists.find((l) => l.id === listId);
  const countries = list?.countries ?? {};
  // A list without country counts could hold anyone, so it needs both numbers checked at the server.
  const lanes = useMemo(() => {
    const present = LANES.filter((l) => countries[l.lane]);
    return present.length ? present : list ? LANES : [];
  }, [list]);
  const numbersFor = (provider: string) => setup?.numbers.filter((n) => n.provider === provider) ?? [];
  const callerFor = (provider: string) => callers[provider] || numbersFor(provider)[0]?.id || '';
  const missingLanes = LANES.filter((l) => countries[l.lane] && !numbersFor(l.provider).length);
  const noNumber = Boolean(list) && !lanes.some((l) => numbersFor(l.provider).length);
  const choiceOfNumbers = lanes.filter((l) => numbersFor(l.provider).length > 1);
  const hours = lanes.map((l) => {
    const start = Math.max(startHour, l.legalStart);
    const end = Math.min(endHour, l.legalEnd);
    return {
      ...l,
      open: start < end,
      limited: start !== startHour || end !== endHour,
      text: `${hourLabel(start)}–${hourLabel(end)}`,
    };
  });
  const noHours = !timezoneOverride && hours.some((h) => !h.open);
  const defaultName = list
    ? `${list.name}, ${new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`
    : '';
  const canSubmit = Boolean(listId && versionId && !missingLanes.length && !noNumber && !noHours && !busy);
  const estimate = list
    ? Math.ceil(list.validCount * ESTIMATED_MINUTES_PER_CONTACT * (setup?.callCreditsPerMinute ?? 5))
    : 0;
  const noCredits = Boolean(setup && setup.credits < setup.callCreditsPerMinute);
  const shortForList = Boolean(setup && list && !noCredits && setup.credits < estimate);

  async function save(): Promise<string> {
    if (savedId.current) return savedId.current;
    const telnyx = lanes.some((l) => l.provider === 'telnyx') ? callerFor('telnyx') : '';
    const plivo = lanes.some((l) => l.provider === 'plivo') ? callerFor('plivo') : '';
    const { id } = await api<{ id: string }>('/api/v1/campaigns', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim() || defaultName,
          agentVersionId: versionId,
          contactListId: listId,
          phoneNumberId: telnyx || plivo,
          callerIds: { ...(telnyx ? { telnyx } : {}), ...(plivo ? { plivo } : {}) },
          schedule: {
            daysOfWeek: [1, 2, 3, 4, 5, 6],
            startHour,
            endHour,
            timezoneOverride: timezoneOverride || undefined,
          },
          concurrency: lines,
        }),
      });
    savedId.current = id;
    return id;
  }

  async function submit(start: boolean) {
    setBusy(start ? 'start' : 'save');
    setMessage('');
    try {
      const id = await save();
      let startError = '';
      if (start) {
        await api(`/api/v1/campaigns/${id}/start`, { method: 'POST', body: '{}' }).catch((error: Error) => {
          startError = error.message;
        });
      }
      window.location.href = `/app/campaigns/${id}${startError ? `?startError=${encodeURIComponent(startError)}` : ''}`;
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The campaign could not be created.');
      setBusy('');
    }
  }

  if (!setup)
    return message ? <div className="card setup-form muted">{message}</div> : <CardSkeleton lines={5} />;
  const nothingToCall = !setup.lists.length;
  const noAgent = !setup.agents.length;
  return (
    <form
      className="card setup-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(true);
      }}
    >
      <label htmlFor="campaign-list">Who should we call?</label>
      {nothingToCall ? (
        <p className="field-note">
          <Link href="/app/contacts">Upload a contact list</Link> first.
        </p>
      ) : (
        <select id="campaign-list" required value={listId} onChange={(e) => setListId(e.target.value)}>
          <option value="">Choose a contact list</option>
          {setup.lists.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name} ({l.validCount} contacts)
            </option>
          ))}
        </select>
      )}
      <label htmlFor="campaign-agent">Which agent should call them?</label>
      {noAgent ? (
        <p className="field-note">
          <Link href="/app/agents">Publish an agent</Link> first.
        </p>
      ) : (
        <select id="campaign-agent" required value={versionId} onChange={(e) => setVersionId(e.target.value)}>
          <option value="">Choose an agent</option>
          {setup.agents.map((a) => (
            <option key={a.id} value={a.versionId}>
              {a.name}
            </option>
          ))}
        </select>
      )}
      {missingLanes.map((l) => (
        <p className="notice setup-notice" role="alert" key={l.lane}>
          This list has {countries[l.lane]} {l.name} contact{countries[l.lane] === 1 ? '' : 's'}.{' '}
          <Link href="/app/plan">Get a {l.prefix} number</Link> to call them.
        </p>
      ))}
      {noNumber && !missingLanes.length && (
        <p className="notice setup-notice" role="alert">
          <Link href="/app/plan">Get a calling number</Link> to call this list.
        </p>
      )}
      {list &&
        !missingLanes.length &&
        lanes
          .filter((l) => numbersFor(l.provider).length)
          .map((l) => (
            <p className="field-note" key={l.lane}>
              {l.name} calls come from {numbersFor(l.provider).find((n) => n.id === callerFor(l.provider))?.e164}.
            </p>
          ))}
      <CallingTimezone id="campaign-timezone" value={timezoneOverride} onChange={setTimezoneOverride} />
      <div className="campaign-options">
        <label htmlFor="campaign-name">Campaign name</label>
        <input
          id="campaign-name"
          maxLength={160}
          value={name}
          placeholder={defaultName || 'Named after the list'}
          onChange={(e) => setName(e.target.value)}
        />
        <ScheduleFields
          idPrefix="campaign"
          startHour={startHour}
          endHour={endHour}
          onChange={(start, end) => {
            setStartHour(start);
            setEndHour(end);
          }}
        />
        {timezoneOverride && (
          <p className="field-note">
            Calling hours are {hourLabel(startHour)}–{hourLabel(endHour)} in {timezoneOverride.replaceAll('_', ' ')},
            Monday to Saturday, when each contact’s local calling limits also allow it.
          </p>
        )}
        {!timezoneOverride && hours.map((h) =>
          h.open ? (
            <p className="field-note" key={h.lane}>
              {h.name} contacts are called {h.text} their local time, Monday to Saturday
              {h.limited ? `. The law allows ${hourLabel(h.legalStart)}–${hourLabel(h.legalEnd)}` : ''}.
            </p>
          ) : (
            <p className="notice setup-notice" role="alert" key={h.lane}>
              {h.name} contacts can only be called {hourLabel(h.legalStart)}–{hourLabel(h.legalEnd)} their local time.
              Choose hours that overlap it.
            </p>
          ),
        )}
        {setup.maxLines > 1 && (
          <>
            <label htmlFor="campaign-lines">Calls at the same time</label>
            <select id="campaign-lines" value={lines} onChange={(e) => setLines(Number(e.target.value))}>
              {Array.from({ length: setup.maxLines }, (_, i) => i + 1).map((count) => (
                <option key={count} value={count}>
                  {count === 1 ? 'One at a time' : `${count} at a time`}
                </option>
              ))}
            </select>
            {lines > 1 && (
              <p className="field-note">Calls spread across your numbers when you have more than one.</p>
            )}
          </>
        )}
        {choiceOfNumbers.map((l) => (
          <div key={l.lane}>
            <label htmlFor={`campaign-number-${l.lane}`}>{l.name} calling number</label>
            <select
              id={`campaign-number-${l.lane}`}
              value={callerFor(l.provider)}
              onChange={(e) => setCallers({ ...callers, [l.provider]: e.target.value })}
            >
              {numbersFor(l.provider).map((n) => (
                <option key={n.id} value={n.id}>
                  {n.e164}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
      {list && (
        <div className={`credit-estimate ${noCredits ? 'short' : ''}`}>
          <p>
            Calling {list.validCount.toLocaleString()} contact{list.validCount === 1 ? '' : 's'} uses about{' '}
            <strong>{estimate.toLocaleString()} credits</strong> (about {ESTIMATED_MINUTES_PER_CONTACT} minutes each at{' '}
            {setup.callCreditsPerMinute} credits a minute). You have{' '}
            <strong>{Math.floor(setup.credits).toLocaleString()}</strong>.
          </p>
          {noCredits ? (
            <p className="field-note">You need credits before calls can start. Add them now and we save this campaign for you.</p>
          ) : shortForList ? (
            <p className="field-note">
              Calls pause when your credits run out and continue once you add more.
            </p>
          ) : null}
          {(noCredits || shortForList) && (
            <CreditTopUp
              shortBy={estimate - setup.credits}
              className={noCredits ? 'btn btn-small' : 'btn btn-small secondary'}
              prepare={async () => `/app/campaigns/${await save()}`}
              label={noCredits ? 'Save and add credits' : undefined}
            />
          )}
        </div>
      )}
      {message && (
        <p className="notice setup-notice" role="alert">
          {message}
        </p>
      )}
      <div className="form-actions">
        <button className="btn" type="submit" disabled={!canSubmit || noCredits} title={noCredits ? 'Add credits to start calling' : undefined}>
          {busy === 'start' ? 'Starting…' : 'Start calling'}
        </button>
        <button className="btn secondary" type="button" disabled={!canSubmit} onClick={() => submit(false)}>
          {busy === 'save' ? 'Saving…' : 'Save for later'}
        </button>
        <button className="table-action" type="button" onClick={onClose}>
          Cancel
        </button>
        <span className="form-credits muted">
          {setup.credits.toLocaleString()} credits left, {setup.callCreditsPerMinute} a minute
        </span>
      </div>
    </form>
  );
}
