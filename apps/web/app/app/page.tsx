'use client';

import Link from 'next/link';
import { useApi } from '../../lib/use-api';
import { formatCredits } from '../../lib/credits';
import { PageSkeleton } from '../components/skeleton';

type OverviewData = {
  attempts: number;
  answerRate: number;
  usableCompletionRate: number;
  creditUsage?: { total: number };
};

export default function Overview() {
  const overview = useApi<OverviewData>('/api/v1/analytics/overview');
  const callList = useApi<{ calls: any[] }>('/api/v1/calls?limit=5');
  const languageData = useApi<{ counts: Record<string, number> }>('/api/v1/analytics/languages');
  const data = overview.data && callList.data && languageData.data ? overview.data : null;
  const calls = callList.data?.calls.slice(0, 5) ?? [];
  const languages = languageData.data?.counts ?? {};
  const err = overview.error || callList.error || languageData.error
    ? 'Your workspace is still loading. This can take a moment for a new account.' : '';
  const retry = () => {
    void overview.mutate();
    void callList.mutate();
    void languageData.mutate();
  };

  if (err)
    return (
      <div>
        <h1>Feedback operations</h1>
        <p className="muted">{err}</p>
        <button
          className="btn"
          onClick={retry}
        >
          Try again
        </button>
      </div>
    );
  if (!data) return <PageSkeleton title="Feedback operations" />;

  const totalLanguageTurns = Object.values(languages).reduce((sum, value) => sum + value, 0);
  const languageRows = Object.entries(languages)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4);
  const kpis = [
    ['Attempts', data.attempts.toLocaleString('en-IN'), 'all recorded attempts'],
    ['Answer rate', `${Math.round((data.answerRate ?? 0) * 100)}%`, 'answered calls'],
    [
      'Usable answers',
      `${Math.round((data.usableCompletionRate ?? 0) * 100)}%`,
      'usable evidence records',
    ],
    [
      'Credits used',
      data.creditUsage ? formatCredits(data.creditUsage.total) : '—',
      'all-time calls and phone numbers',
    ],
  ];

  return (
    <div>
      <div className="page-title-row">
        <div>
          <h1>Feedback operations</h1>
          <p className="muted">Call outcomes, answers ready to use, and credit usage.</p>
        </div>
        <Link className="btn" href="/app/campaigns">
          Set up campaign
        </Link>
      </div>
      <div className="grid kpi-grid">
        {kpis.map(([label, value, note]) => (
          <div className="card kpi-card" key={label}>
            <span className="kpi-label">{label}</span>
            <strong className="kpi">{value}</strong>
            <span className="kpi-note">{note}</span>
          </div>
        ))}
      </div>
      <div className="grid overview-lower">
        <section className="card">
          <div className="panel-heading">
            <h3>Recent calls</h3>
            <Link href="/app/calls">View all</Link>
          </div>
          {calls.map((call) => (
            <div className="activity-row" key={call.id}>
              <Link href={`/app/calls/${call.id}`}>{call.id}</Link>
              <span>{String(call.state ?? 'unknown').toLowerCase()}</span>
              <span>{call.durationSeconds ?? 0}s</span>
            </div>
          ))}
          {calls.length === 0 && (
            <div className="empty-state">
              No calls yet. Place a test call or start an approved campaign.
            </div>
          )}
        </section>
        <section className="card">
          <div className="panel-heading">
            <h3>Language mix</h3>
            <Link href="/app/analytics">Analytics</Link>
          </div>
          {languageRows.map(([language, count]) => {
            const percent = totalLanguageTurns ? Math.round((count / totalLanguageTurns) * 100) : 0;
            return (
              <div className="language-row" key={language}>
                <div className="language-row-header">
                  <span>{language}</span>
                  <span>{percent}%</span>
                </div>
                <div className="language-track">
                  <i style={{ width: `${percent}%` }} />
                </div>
              </div>
            );
          })}
          {languageRows.length === 0 && (
            <div className="empty-state">
              Language distribution appears after recorded conversations.
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
