'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '../../../lib/api';
import { useAction, useApi } from '../../../lib/use-api';
import { useConfirm } from '../../components/confirm-dialog';
import { AgentStarter } from './agent-starter';
import { TableSkeleton } from '../../components/skeleton';

type Agent = { id: string; name: string; status: string; templateKey: string };

export default function AgentsPage() {
  const confirm = useConfirm();
  const [showForm, setShowForm] = useState(false);
  const { data, error, loading, mutate } = useApi<{ agents: Agent[] }>('/api/v1/agents', {
    onSuccess: (r) => {
      if (!r.agents.length) setShowForm(true);
    },
  });
  const agents = data?.agents ?? [];
  const action = useAction();
  const message = action.error || (error ? 'Agents could not be loaded. Refresh to try again.' : '');
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('type') === 'custom') setShowForm(true);
  }, []);

  async function remove(agent: Agent) {
    if (!(await confirm(`Delete "${agent.name}"? Past call records are kept.`, 'Delete agent'))) return;
    await action.run(async () => {
      await api(`/api/v1/agents/${agent.id}`, { method: 'DELETE' });
      await mutate((current) => current && { agents: current.agents.filter((a) => a.id !== agent.id) }, { revalidate: false });
    });
  }

  return (
    <div>
      <div className="page-title-row">
        <div>
          <h1>Agents</h1>
          <p className="muted">
            Answer a few questions, review and edit your agent, then try it in the playground.
          </p>
        </div>
        <button className="btn" onClick={() => setShowForm(!showForm)}>
          {showForm ? 'Close setup' : 'New agent'}
        </button>
      </div>
      {message && (
        <p className="notice" role="alert">
          {message}
        </p>
      )}
      <div>
        {showForm && <AgentStarter />}
        <section className="card data-card" style={{ marginTop: 20 }}>
          <div className="panel-heading">
            <h3>Published and draft agents</h3>
            {!loading && <span className="muted">{agents.length} total</span>}
          </div>
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Template</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((agent) => (
                <tr key={agent.id}>
                  <td>
                    <Link href={`/app/agents/${agent.id}`}>{agent.name}</Link>
                  </td>
                  <td>
                    {agent.templateKey === 'open_conversation'
                      ? 'Custom agent'
                      : agent.templateKey.replaceAll('_', ' ')}
                  </td>
                  <td>
                    <span className="pill">{agent.status.toLowerCase()}</span>
                  </td>
                  <td>
                    <div className="action-row">
                      <Link className="table-action" href={`/app/agents/${agent.id}`}>
                        Edit
                      </Link>
                      <button className="table-action" onClick={() => remove(agent)}>
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {loading && <TableSkeleton />}
          {!loading && agents.length === 0 && !message && (
            <div className="empty-state">
              No agents yet. Describe your first agent above to get started.
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
