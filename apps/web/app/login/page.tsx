'use client';

import { useState } from 'react';
import { SignIn } from '@clerk/nextjs';
import { api } from '../../lib/api';
import { VoiceDialBrand } from '../components/brand';
import { ThemeToggle } from '../components/theme-toggle';
import { VoiceOrb } from '../components/voice-orb';

export default function LoginPage() {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const data = Object.fromEntries(new FormData(e.currentTarget).entries());
    try {
      await api('/api/v1/auth/login', { method: 'POST', body: JSON.stringify(data) });
      window.location.href = '/app';
    } catch {
      setError('Those credentials did not match a VoiceDial account.');
      setBusy(false);
    }
  }
  const clerkEnabled = Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY);
  return (
    <main className="auth-page">
      <section className="auth-visual">
        <div className="auth-visual-copy">
          <VoiceDialBrand />
        </div>
        <figure className="auth-animation">
          <VoiceOrb />
          <figcaption>Customer conversations, clearly recorded.</figcaption>
        </figure>
      </section>
      <section className="auth-panel">
        <div className="auth-theme-toggle">
          <ThemeToggle />
        </div>
        <div className="auth-inner">
          <VoiceDialBrand compact />
          <h1>Console login</h1>
          <p>
            {clerkEnabled
              ? 'Sign in securely to your VoiceDial workspace.'
              : 'Use your organisation credentials.'}
          </p>
          <>
            {clerkEnabled ? (
              <SignIn routing="hash" signUpUrl="/sign-up" forceRedirectUrl="/app" />
            ) : (
              <form className="card" onSubmit={submit}>
                <label htmlFor="email">Email</label>
                <input
                  id="email"
                  name="email"
                  type="email"

                  autoComplete="email"
                  required
                />
                <label htmlFor="password">Password</label>
                <input
                  id="password"
                  name="password"
                  type="password"

                  autoComplete="current-password"
                  required
                />
                {error && (
                  <p className="notice" role="alert" style={{ marginTop: 16 }}>
                    {error}
                  </p>
                )}
                <button className="btn" type="submit" disabled={busy}>
                  {busy ? 'Signing in…' : 'Sign in'}
                </button>
              </form>
            )}
          </>
        </div>
      </section>
    </main>
  );
}
