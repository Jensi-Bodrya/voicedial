'use client';

import { useState } from 'react';
import { api } from '../../../lib/api';
import { useAction, useApi } from '../../../lib/use-api';
import { TableSkeleton } from '../../components/skeleton';

export default function IntegrationsPage() {
  const list = useApi<{ subscriptions: any[] }>('/api/v1/webhook-subscriptions');
  const subscriptions = list.data?.subscriptions ?? [];
  const loaded = !list.loading;
  const [endpoint, setEndpoint] = useState('');
  const action = useAction();
  const busy = action.busy;
  const message = action.error || action.message || (list.error ? 'Sign in as an owner or admin to load webhooks.' : '');
  const [preview, setPreview] = useState<unknown>(null);
  async function create() {
    await action.run(async () => {
      await api('/api/v1/webhook-subscriptions', {
        method: 'POST',
        body: JSON.stringify({
          endpoint,
          eventTypes: ['call.completed', 'call.analyzed', 'contact.opted_out'],
        }),
      });
      await list.mutate();
    }, 'Webhook subscription added.');
  }
  async function test(id: string) {
    await action.run(async () => {
      setPreview(await api<any>(`/api/v1/webhook-subscriptions/${id}/test`, { method: 'POST', body: '{}' }));
    }, 'Signed payload preview generated. No request was sent to the endpoint.');
  }
  return (
    <div>
      <div className="page-title-row">
        <div>
          <h1>Integrations</h1>
          <p className="muted">
            Configure an endpoint and preview signed call events. Automatic delivery is not
            available yet.
          </p>
        </div>
      </div>
      {message && <p className="notice">{message}</p>}
      {preview != null && (
        <details className="card">
          <summary>Signed payload preview</summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {JSON.stringify(preview, null, 2)}
          </pre>
        </details>
      )}
      <div className="grid two-panel" style={{ marginTop: 20 }}>
        <section className="card">
          <h3>Add webhook endpoint</h3>
          <p className="muted">
            Generate a signed sample payload to check your integration code.
          </p>
          <label htmlFor="webhook-endpoint">HTTPS endpoint</label>
          <input
            id="webhook-endpoint"
            type="url"
            placeholder="https://your-domain.com/webhooks/voice"
            value={endpoint}
            onChange={(event) => setEndpoint(event.target.value)}
          />
          <button
            className="btn"
            style={{ marginTop: 14 }}
            disabled={busy || !endpoint.startsWith('https://')}
            onClick={create}
          >
            Add subscription
          </button>
        </section>
        <section className="card data-card">
          <div className="panel-heading">
            <h3>Subscriptions</h3>
            {loaded && <span className="muted">{subscriptions.length}</span>}
          </div>
          {subscriptions.map((subscription) => (
            <div className="subscription-row" key={subscription.id}>
              <div>
                <strong>{subscription.endpoint}</strong>
                <span>{(subscription.eventTypesJson ?? []).join(', ')}</span>
              </div>
              <button
                className="table-action"
                disabled={busy}
                onClick={() => test(subscription.id)}
              >
                Preview payload
              </button>
            </div>
          ))}
          {!loaded && <TableSkeleton rows={2} columns={2} />}
          {loaded && subscriptions.length === 0 && (
            <div className="empty-state">No webhook subscriptions configured.</div>
          )}
        </section>
      </div>
    </div>
  );
}
