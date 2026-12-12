'use client';

import { useState } from 'react';
import Link from 'next/link';
import { api } from '../../../lib/api';
import { useAction, useApi, useLoadMore } from '../../../lib/use-api';
import { callFailureMessage } from '../../../lib/customer-message';
import { TableSkeleton } from '../../components/skeleton';

export default function CallsPage() {
  const callList = useApi<{ calls: any[]; nextCursor?: string | null }>('/api/v1/calls');
  const more = useLoadMore<any>('/api/v1/calls', 'calls', callList.data);
  const agentList = useApi<{ agents: any[] }>('/api/v1/agents');
  const calls = [...(callList.data?.calls ?? []), ...more.items];
  const loaded = !callList.loading;
  const agents = (agentList.data?.agents ?? []).filter((agent) => agent.publishedVersionId);
  const [toE164, setToE164] = useState('');
  const [agentId, setAgentId] = useState('');
  const action = useAction();
  const busy = action.busy;
  const message =
    action.error.replaceAll('_', ' ') ||
    action.message ||
    (callList.error ? 'Sign in to load calls.' : '');

  async function placeTest() {
    await action.run(async () => {
      await api<any>('/api/v1/calls/test', {
        method: 'POST',
        body: JSON.stringify({ toE164, agentId: agentId || undefined, languageProfile: 'en-IN' }),
      });
      await callList.mutate();
    }, 'Test call started. Open its call record to follow the result.');
  }

  return (
    <div>
      <div className="page-title-row">
        <div>
          <h1>Calls</h1>
          <p className="muted">
            Place an allowlisted live test call or inspect evidence returned by campaigns.
          </p>
        </div>
      </div>
      <div className="grid two-panel call-layout">
        <section className="card">
          <div className="panel-heading">
            <h3>Place a live test call</h3>
            <span className="pill">billed</span>
          </div>
          <p className="muted">
            This places a billed call through your workspace calling service. Placeholder and
            non-allowlisted numbers are blocked.
          </p>
          <label htmlFor="test-phone">Phone number</label>
          <input
            id="test-phone"
            value={toE164}
            onChange={(e) => setToE164(e.target.value)}
            placeholder="+91XXXXXXXXXX"
            inputMode="tel"
          />
          <label htmlFor="test-agent">Published agent</label>
          <select id="test-agent" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
            <option value="">Choose an agent</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
          </select>
          <button
            className="btn"
            disabled={busy || !toE164 || !agentId}
            onClick={placeTest}
            style={{ marginTop: 14 }}
          >
            {busy ? 'Placing call…' : 'Place live test call'}
          </button>
          {message && (
            <p className="notice" style={{ marginTop: 16 }}>
              {message}
            </p>
          )}
        </section>
        <section className="card data-card">
          <div className="panel-heading">
            <h3>Call history</h3>
            {loaded && (
              <span className="muted">
                {calls.length}
                {more.hasMore ? '+' : ''} total
              </span>
            )}
          </div>
          <table>
            <thead>
              <tr>
                <th>Call</th>
                <th>State</th>
                <th>Outcome</th>
                <th>Duration</th>
              </tr>
            </thead>
            <tbody>
              {calls.map((call) => (
                <tr key={call.id}>
                  <td>
                    <Link href={`/app/calls/${call.id}`}>{call.id}</Link>
                  </td>
                  <td>
                    <span className="pill">{String(call.state).toLowerCase()}</span>
                  </td>
                  <td>
                    {call.outcome ??
                      (call.state === 'FAILED'
                        ? callFailureMessage(call.failureReason)
                        : 'Pending')}
                  </td>
                  <td>{call.durationSeconds ?? 0}s</td>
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
          {!loaded && <TableSkeleton />}
          {loaded && calls.length === 0 && (
            <div className="empty-state">
              No calls yet. Place a test call after publishing an agent and configuring a caller ID.
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
