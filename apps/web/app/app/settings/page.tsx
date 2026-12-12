'use client';

import { useState } from 'react';
import { api } from '../../../lib/api';
import { useAction, useApi } from '../../../lib/use-api';
import { laneLabel } from '../../../lib/labels';
import { currencyFor, WORKSPACE_LOCATIONS, type WorkspaceCountry } from '../../../lib/money';
import Link from 'next/link';
import { PageSkeleton } from '../../components/skeleton';

export default function SettingsPage() {
  const account = useApi<any>('/api/v1/me');
  const providerStatus = useApi<any>('/api/v1/service-status');
  const numberData = useApi<{ numbers: Array<{ id: string; e164: string; lane: 'IN' | 'US_CA' }> }>(
    '/api/v1/caller-ids',
  );
  const speechOptions = useApi<{ freeSpeech: { ready: boolean; reason: string } }>('/api/v1/speech-options');
  const me = account.data ?? null;
  const status = providerStatus.data ?? null;
  const speech = speechOptions.data ?? null;
  const numbers = numberData.data?.numbers ?? [];
  const sources = [account, providerStatus, numberData, speechOptions];
  const loaded = sources.every((source) => !source.loading);
  const loadError = sources.some((source) => source.error)
    ? 'Owner or admin access is required for workspace settings.' : '';
  const [probe, setProbe] = useState<any>(null);
  const probeAction = useAction();
  const locationAction = useAction();
  const busy = probeAction.busy;
  const savingLocation = locationAction.busy;
  const message = locationAction.error || locationAction.message || probeAction.error || loadError;
  const [chosenCountry, setCountry] = useState<WorkspaceCountry | null>(null);
  const savedCountry: WorkspaceCountry = me?.organisation?.country ?? 'IN';
  const country = chosenCountry ?? savedCountry;
  async function saveLocation(event: React.FormEvent) {
    event.preventDefault();
    if (!me?.organisation?.id) return;
    probeAction.setError('');
    const org = await locationAction.run(
      async () => {
        const saved = await api<{ country: WorkspaceCountry }>(`/api/v1/organisations/${me.organisation.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ country }),
        });
        await account.mutate({ ...me, organisation: { ...me.organisation, ...saved } }, { revalidate: false });
        return saved;
      },
      (saved) => `Workspace location saved. Prices are now shown in ${currencyFor(saved.country)}.`,
    );
    setCountry(org ? null : savedCountry);
  }
  async function runProbe() {
    locationAction.setError('');
    locationAction.setMessage('');
    await probeAction.run(async () => setProbe(await api('/api/v1/service-status/probe', { method: 'POST', body: '{}' })));
  }
  if (!loaded) return <PageSkeleton title="Settings" />;
  return (
    <div>
      <div className="page-title-row">
        <div>
          <h1>Settings</h1>
          <p className="muted">Manage your calling numbers and voice service availability.</p>
        </div>
      </div>
      {message && <p className="notice">{message}</p>}
      <div className="grid two-panel" style={{ marginTop: 20 }}>
        <section className="card">
          <div className="panel-heading">
            <h3>Voice services</h3>
            <button className="table-action" disabled={busy || !status} onClick={runProbe}>
              {busy ? 'Checking…' : 'Check connection'}
            </button>
          </div>
          {status ? (
            status.services.map((service: { name: string; configured: boolean }) => (
              <div className="record-row" key={service.name}>
                <span>{service.name}</span>
                <span>{service.configured ? 'Configured' : 'Setup required'}</span>
              </div>
            ))
          ) : (
            <div className="empty-state">Service availability is unavailable.</div>
          )}
          {probe?.probes?.map((item: { name: string; ok: boolean; detail: string }) => (
            <div className="record-row" key={item.name}>
              <span>{item.name}</span>
              <span>{item.ok ? 'Connected' : 'Connection unavailable'}</span>
            </div>
          ))}
        </section>
        <section className="card">
          <div className="panel-heading">
            <h3>Calling numbers</h3>
            <span className="muted">{numbers.length}</span>
          </div>
          <p className="muted">
            VoiceDial provides your calling numbers: a +1 number for US and Canada contacts and a +91
            number for Indian contacts.
          </p>
          {numbers.map((number) => (
            <div className="record-row" key={number.id}>
              <span>{number.e164}</span>
              <span>{laneLabel(number.lane)}</span>
            </div>
          ))}
          {!numbers.length && <div className="empty-state">No calling numbers yet.</div>}
          <Link className="text-link" href="/app/plan">
            Get a calling number
          </Link>
        </section>
        <section className="card">
          <h3>Free speech option</h3>
          <p className="muted">
            An alternative speech option for your workspace. Hosting, language model use, and phone
            calls are billed separately.
          </p>
          <p className="field-note">
            {speech?.freeSpeech.ready
              ? 'Configured on this workspace.'
              : speech
                ? 'This speech option is not available yet.'
                : 'Checking service availability…'}
          </p>
          <Link className="text-link" href="/app/agents">
            Configure or edit an agent
          </Link>
        </section>
        <section className="card">
          <h3>Workspace location</h3>
          <p className="muted">
            Sets your billing currency. India workspaces see prices and pay in rupees (INR); United
            States and Canada workspaces see prices and pay in US dollars (USD).
          </p>
          <form onSubmit={saveLocation}>
            <label htmlFor="workspace-location">Location</label>
            <select
              id="workspace-location"
              value={country}
              disabled={!me?.organisation || savingLocation}
              onChange={(event) => setCountry(event.target.value as WorkspaceCountry)}
            >
              {WORKSPACE_LOCATIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label} ({option.currency})
                </option>
              ))}
            </select>
            <p className="field-note">Currency: {currencyFor(country)}</p>
            <button
              className="btn secondary"
              disabled={
                !me?.organisation || savingLocation || country === (me.organisation.country ?? 'IN')
              }
            >
              {savingLocation ? 'Saving…' : 'Save location'}
            </button>
          </form>
        </section>
        <section className="card account-settings">
          <div className="panel-heading">
            <h3>Workspace</h3>
            <span className="pill">{me?.role ? String(me.role).toLowerCase() : 'not loaded'}</span>
          </div>
          <div className="record-row">
            <span>Organisation</span>
            <span>{me?.organisation?.name ?? 'Not available'}</span>
          </div>
          <div className="record-row">
            <span>User</span>
            <span>{me?.name ?? me?.email ?? 'Not available'}</span>
          </div>
          <div className="record-row">
            <span>Onboarding</span>
            <span>{me?.onboarding?.currentStep?.replaceAll('_', ' ') ?? 'not started'}</span>
          </div>
        </section>
      </div>
    </div>
  );
}
