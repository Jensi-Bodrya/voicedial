'use client';

import { useApi } from '../../../lib/use-api';
import { formatCredits } from '../../../lib/credits';
import { PageSkeleton } from '../../components/skeleton';

type AnalyticsOverview = {
  attempts: number;
  answerRate: number;
  usableCompletionRate: number;
  creditUsage?: { calls: number; numbers: number; crm?: number; total: number };
};

export default function AnalyticsPage() {
  const overviewData = useApi<AnalyticsOverview>('/api/v1/analytics/overview');
  const qualityData = useApi<any>('/api/v1/analytics/conversation-quality');
  const languageData = useApi<{ counts: Record<string, number> }>('/api/v1/analytics/languages');
  const overview = overviewData.data && qualityData.data && languageData.data ? overviewData.data : null;
  const quality = qualityData.data ?? null;
  const languages = languageData.data?.counts ?? {};
  const error = overviewData.error || qualityData.error || languageData.error
    ? 'Analytics could not be loaded for this workspace.' : '';
  if (!overview) return <PageSkeleton title="Analytics" message={error} />;
  const totalTurns = Object.values(languages).reduce((sum, value) => sum + value, 0);
  const usage = overview.creditUsage;
  return (
    <div>
      <div className="page-title-row">
        <div>
          <h1>Analytics</h1>
          <p className="muted">Call outcomes, language use, review needs, and credit usage.</p>
        </div>
      </div>
      <div className="grid kpi-grid">
        <div className="card kpi-card">
          <span className="kpi-label">Attempts</span>
          <strong className="kpi">{overview.attempts}</strong>
          <span className="kpi-note">all calls</span>
        </div>
        <div className="card kpi-card">
          <span className="kpi-label">Answered</span>
          <strong className="kpi">{Math.round(overview.answerRate * 100)}%</strong>
          <span className="kpi-note">answer rate</span>
        </div>
        <div className="card kpi-card">
          <span className="kpi-label">Usable answers</span>
          <strong className="kpi">{Math.round(overview.usableCompletionRate * 100)}%</strong>
          <span className="kpi-note">of answered calls</span>
        </div>
        <div className="card kpi-card">
          <span className="kpi-label">Review rate</span>
          <strong className="kpi">{Math.round((quality?.reviewRate ?? 0) * 100)}%</strong>
          <span className="kpi-note">{quality?.samples ?? 0} quality samples</span>
        </div>
      </div>
      <div className="grid two-panel" style={{ marginTop: 14 }}>
        <section className="card">
          <div className="panel-heading">
            <h3>Language mix</h3>
            <span className="muted">{totalTurns} turns</span>
          </div>
          {Object.entries(languages)
            .sort((a, b) => b[1] - a[1])
            .map(([language, count]) => {
              const percent = totalTurns ? Math.round((count / totalTurns) * 100) : 0;
              return (
                <div className="language-row" key={language}>
                  <div className="language-row-header">
                    <span>{language}</span>
                    <span>
                      {count} turns, {percent}%
                    </span>
                  </div>
                  <div className="language-track">
                    <i style={{ width: `${percent}%` }} />
                  </div>
                </div>
              );
            })}
          {!totalTurns && (
            <div className="empty-state">
              Language mix appears after transcript turns are stored.
            </div>
          )}
        </section>
        <section className="card">
          <div className="panel-heading">
            <h3>Credit usage</h3>
            {usage && <span className="muted">{formatCredits(usage.total)} credits total</span>}
          </div>
          {usage ? (
            <>
              <div className="record-row">
                <span>Calls</span>
                <span>{formatCredits(usage.calls)} credits</span>
              </div>
              <div className="record-row">
                <span>Phone numbers</span>
                <span>{formatCredits(usage.numbers)} credits</span>
              </div>
              {!!usage.crm && (
                <div className="record-row">
                  <span>CRM management</span>
                  <span>{formatCredits(usage.crm)} credits</span>
                </div>
              )}
            </>
          ) : (
            <p className="empty-state">Credit usage is unavailable.</p>
          )}
          <div className="record-row">
            <span>p95 end-of-speech to audio</span>
            <span>{quality?.p95Latency ? `${quality.p95Latency} ms` : 'No samples'}</span>
          </div>
        </section>
      </div>
    </div>
  );
}
