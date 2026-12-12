'use client';

import Link from 'next/link';
import { PageSkeleton } from '../../components/skeleton';
import { SetupSteps, setupSteps, useSetupProgress } from '../assistant-widget';

export default function Onboarding() {
  const progress = useSetupProgress();
  if (!progress) return <PageSkeleton title="Set up your workspace" />;
  const steps = setupSteps(progress);
  const done = steps.filter((step) => step.done).length;
  return (
    <div className="setup-page">
      <div className="page-title-row">
        <div>
          <h1>Set up your workspace</h1>
          <p className="muted">
            {progress.complete
              ? 'You are all set. Your first campaign has started.'
              : 'Five steps take you from a new account to your first live campaign.'}
          </p>
        </div>
        <span className="pill">
          {done} / {steps.length} done
        </span>
      </div>
      <div className="guide-bar" aria-hidden="true">
        <i style={{ width: `${(done / steps.length) * 100}%` }} />
      </div>
      <section className="card">
        <SetupSteps progress={progress} />
      </section>
      {progress.complete && (
        <Link className="btn" href="/app/campaigns" style={{ marginTop: 20 }}>
          Open campaigns
        </Link>
      )}
    </div>
  );
}
