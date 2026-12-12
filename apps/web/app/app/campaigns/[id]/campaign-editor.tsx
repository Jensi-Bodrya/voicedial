'use client';

import { useState } from 'react';
import { api } from '../../../../lib/api';
import { useAction, useApi } from '../../../../lib/use-api';
import { CallingTimezone } from '../calling-timezone';
import { ScheduleFields } from '../schedule-fields';

type Setup = {
  agents: Array<{ id: string; name: string; versionId: string }>;
  lists: Array<{ id: string; name: string; validCount: number }>;
  maxLines: number;
};

export function CampaignEditor({
  campaign,
  onSaved,
}: {
  campaign: {
    id: string;
    name: string;
    concurrency: number;
    agentVersionId: string | null;
    contactListId: string | null;
    scheduleJson?: { startHour?: number; endHour?: number; timezoneOverride?: string };
  };
  onSaved: () => Promise<void>;
}) {
  const [name, setName] = useState(campaign.name);
  const [agentVersionId, setAgentVersionId] = useState(campaign.agentVersionId ?? '');
  const [contactListId, setContactListId] = useState(campaign.contactListId ?? '');
  const [startHour, setStartHour] = useState(campaign.scheduleJson?.startHour ?? 10);
  const [endHour, setEndHour] = useState(campaign.scheduleJson?.endHour ?? 18);
  const [timezoneOverride, setTimezoneOverride] = useState(campaign.scheduleJson?.timezoneOverride ?? '');
  const [lines, setLines] = useState(campaign.concurrency);
  const setup = useApi<Setup>('/api/v1/campaigns/setup').data ?? null;
  const { busy, error, run } = useAction();

  const hasCurrentAgent = setup?.agents.some((a) => a.versionId === agentVersionId);
  const hasCurrentList = setup?.lists.some((l) => l.id === contactListId);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    await run(async () => {
      const body: Record<string, unknown> = { name, concurrency: lines };
      if (agentVersionId !== campaign.agentVersionId) body.agentVersionId = agentVersionId;
      if (contactListId !== campaign.contactListId) body.contactListId = contactListId;
      if (
        startHour !== (campaign.scheduleJson?.startHour ?? 10) ||
        endHour !== (campaign.scheduleJson?.endHour ?? 18) ||
        timezoneOverride !== (campaign.scheduleJson?.timezoneOverride ?? '')
      ) {
        body.schedule = { ...campaign.scheduleJson, startHour, endHour, timezoneOverride: timezoneOverride || undefined };
      }
      await api(`/api/v1/campaigns/${campaign.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      await onSaved();
    });
  }

  return (
    <form className="card setup-form" onSubmit={save}>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      <label htmlFor="edit-name">Campaign name</label>
      <input id="edit-name" required value={name} onChange={(e) => setName(e.target.value)} />
      <label htmlFor="edit-list">Who to call</label>
      <select id="edit-list" value={contactListId} onChange={(e) => setContactListId(e.target.value)}>
        {!hasCurrentList && <option value={contactListId}>Current list</option>}
        {setup?.lists.map((l) => (
          <option key={l.id} value={l.id}>
            {l.name} ({l.validCount} contacts)
          </option>
        ))}
      </select>
      <label htmlFor="edit-agent">Agent</label>
      <select id="edit-agent" value={agentVersionId} onChange={(e) => setAgentVersionId(e.target.value)}>
        {!hasCurrentAgent && <option value={agentVersionId}>Current agent</option>}
        {setup?.agents.map((a) => (
          <option key={a.id} value={a.versionId}>
            {a.name}
          </option>
        ))}
      </select>
      <CallingTimezone id="edit-timezone" value={timezoneOverride} onChange={setTimezoneOverride} />
      <ScheduleFields
        idPrefix="edit"
        startHour={startHour}
        endHour={endHour}
        onChange={(start, end) => {
          setStartHour(start);
          setEndHour(end);
        }}
      />
      {(setup?.maxLines ?? 1) > 1 && (
        <>
          <label htmlFor="edit-lines">Calls at the same time</label>
          <select id="edit-lines" value={lines} onChange={(e) => setLines(Number(e.target.value))}>
            {Array.from({ length: setup!.maxLines }, (_, i) => i + 1).map((count) => (
              <option key={count} value={count}>
                {count === 1 ? 'One at a time' : `${count} at a time`}
              </option>
            ))}
          </select>
        </>
      )}
      <button className="btn" style={{ marginTop: 16 }} disabled={busy}>
        {busy ? 'Saving…' : 'Save changes'}
      </button>
    </form>
  );
}
