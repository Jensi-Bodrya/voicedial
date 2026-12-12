'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useApi } from '../../../lib/use-api';
import { STATUS_LABELS } from '../../../lib/labels';
import { NewCampaign } from './new-campaign';
import { TableSkeleton } from '../../components/skeleton';

type Campaign = {
  id: string;
  name: string;
  status: string;
  pauseReason: string | null;
  createdAt: string;
  progress: { total: number; finished: number; live: number; reached: number };
};

function progressText({ status, progress }: Campaign) {
  if (!progress.total) return 'Not started';
  const reached = `${progress.reached} reached`;
  if (status === 'COMPLETED') return `${progress.total} contacts, ${reached}`;
  return `${progress.finished} of ${progress.total} done, ${reached}`;
}

export default function CampaignsPage() {
  const [creating, setCreating] = useState(false);
  // While a campaign is calling, its progress moves on its own; SWR pauses this while the tab is hidden.
  const { data, error, loading } = useApi<{ campaigns: Campaign[] }>('/api/v1/campaigns', {
    refreshInterval: (latest) => (latest?.campaigns.some((c) => c.status === 'RUNNING') ? 4000 : 0),
  });
  const campaigns = data?.campaigns ?? [];
  const message = error ? 'Campaigns could not be loaded. Refresh to try again.' : '';
  useEffect(() => {
    // The setup guide links here with ?new=1 to open the form straight away.
    if (new URLSearchParams(window.location.search).get('new') === '1') {
      setCreating(true);
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  return (
    <div>
      <div className="page-title-row">
        <h1>Campaigns</h1>
        {!creating && (
          <button className="btn" disabled={loading} onClick={() => setCreating(true)}>
            New campaign
          </button>
        )}
      </div>
      {message && (
        <p className="notice" role="alert">
          {message}
        </p>
      )}
      {creating && <NewCampaign onClose={() => setCreating(false)} />}
      {loading && (
        <section className="card data-card">
          <TableSkeleton rows={3} />
        </section>
      )}
      {!loading && campaigns.length === 0 && !creating && !message && (
        <div className="empty-state">
          No campaigns yet. Choose a contact list and an agent, and calling starts straight away.
        </div>
      )}
      <ul className="campaign-list">
        {campaigns.map((campaign) => {
          const { total, finished, live, reached } = campaign.progress;
          return (
            <li key={campaign.id}>
              <Link href={`/app/campaigns/${campaign.id}`}>
                <span className="campaign-list-name">{campaign.name}</span>
                <span className={`campaign-status ${campaign.status.toLowerCase()}`}>
                  {STATUS_LABELS[campaign.status] ?? 'Not started'}
                </span>
                <span className="campaign-list-progress">
                  <span className="contact-strip bar" aria-hidden="true">
                    {total > 0 && (
                      <>
                        <i className="reached" style={{ width: `${(reached / total) * 100}%` }} />
                        <i className="missed" style={{ width: `${((finished - reached) / total) * 100}%` }} />
                        {live > 0 && <i className="live" style={{ width: `${(live / total) * 100}%` }} />}
                      </>
                    )}
                  </span>
                  <span className="muted">{progressText(campaign)}</span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
