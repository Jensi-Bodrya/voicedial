'use client';

import { useState } from 'react';
import Link from 'next/link';
import { api } from '../../lib/api';
import { formatCredits } from '../../lib/credits';

const STEP = 100;
const SMALLEST_PACK = 300;

/** Credits to buy so the balance covers `needed`, rounded up to what checkout sells. */
export function topUpAmount(needed: number) {
  return Math.max(SMALLEST_PACK, Math.ceil(Math.max(0, needed) / STEP) * STEP);
}

/**
 * One button from "not enough credits" to checkout and back to the same task. `prepare` runs first
 * (for example saving a campaign) and returns the page to come back to.
 */
export function CreditTopUp({
  shortBy,
  returnPath,
  prepare,
  label,
  className = 'btn btn-small',
}: {
  shortBy: number;
  returnPath?: string;
  prepare?: () => Promise<string>;
  label?: string;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const credits = topUpAmount(shortBy);
  async function go() {
    setBusy(true);
    setError('');
    try {
      const back = prepare ? await prepare() : (returnPath ?? window.location.pathname + window.location.search);
      const { checkoutUrl } = await api<{ checkoutUrl: string }>('/api/v1/billing/checkout', {
        method: 'POST',
        body: JSON.stringify({ credits, returnPath: back }),
      });
      window.location.assign(checkoutUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Checkout could not be started.');
      setBusy(false);
    }
  }
  return (
    <span className="top-up">
      <button type="button" className={className} disabled={busy} onClick={go}>
        {busy ? 'Opening checkout…' : (label ?? `Add ${formatCredits(credits)} credits`)}
      </button>
      {error && (
        <span className="field-note" role="alert">
          {error} <Link href="/app/plan">Other ways to add credits</Link>
        </span>
      )}
    </span>
  );
}
