'use client';

import { useState } from 'react';
import { api } from '../../lib/api';
import { MarketingFooter, MarketingHeader } from '../components/marketing-shell';

export default function Page() {
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setStatus('');
    const data = Object.fromEntries(new FormData(e.currentTarget).entries());
    try {
      await api('/api/v1/public/pilot-leads', { method: 'POST', body: JSON.stringify(data) });
      setStatus('Pilot request received. We will contact this work email.');
    } catch {
      setStatus('The request could not be saved. Please try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="marketing-root">
      <MarketingHeader />
      <main>
        <section className="page-hero container">
          <h1>Plan your next outbound campaign.</h1>
          <p className="page-lede">
            Tell us about your cold calling, marketing, or discovery campaign for the US, Canada,
            or India. We will scope your audience, languages, call volume, and desired outcomes
            with you.
          </p>
        </section>
        <section className="container page-content">
          <form className="card" onSubmit={submit} style={{ maxWidth: 720 }}>
            <label htmlFor="company">Company</label>
            <input id="company" name="company" required />
            <label htmlFor="workEmail">Work email</label>
            <input id="workEmail" name="workEmail" type="email" required />
            <label htmlFor="role">Role</label>
            <input id="role" name="role" />
            <label htmlFor="useCase">Use case</label>
            <select id="useCase" name="useCase" defaultValue="cold_calling">
              <option value="cold_calling">Cold calling</option>
              <option value="marketing_outreach">Marketing outreach</option>
              <option value="discovery">Discovery campaign</option>
              <option value="customer_feedback">Customer feedback</option>
              <option value="service_follow_up">Service follow-up</option>
            </select>
            <label htmlFor="monthlyVolumeBand">Monthly call volume</label>
            <input
              id="monthlyVolumeBand"
              name="monthlyVolumeBand"
              placeholder="For example, under 5,000"
            />
            <label htmlFor="languages">Languages</label>
            <input id="languages" name="languages" placeholder="English, Hindi, Hinglish" />
            <label htmlFor="currentSystems">Current telephony or CRM</label>
            <input id="currentSystems" name="currentSystems" />
            <p className="muted" style={{ marginTop: 18, fontSize: '.84rem' }}>
              By sending this request, you agree to be contacted about a design-partner pilot.
            </p>
            <button className="btn" type="submit" disabled={busy}>
              {busy ? 'Sending…' : 'Request a pilot'}
            </button>
            {status && (
              <p className="notice" role="status" style={{ marginTop: 18 }}>
                {status}
              </p>
            )}
          </form>
        </section>
      </main>
      <MarketingFooter />
    </div>
  );
}

