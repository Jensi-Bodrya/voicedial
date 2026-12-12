'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { CRM_FEE_CREDITS, CRM_FEE_FREE_LISTS, crmMonthName } from '@voice/contracts';
import { api } from '../../../lib/api';
import { useApi } from '../../../lib/use-api';
import { readCheckoutReturn, reconcileCheckout } from '../../../lib/checkout';
import { useLivePoll } from '../../../lib/use-live-poll';
import { formatMoney, type Currency } from '../../../lib/money';
import { PageSkeleton, TableSkeleton } from '../../components/skeleton';
import { CreditTopUp } from '../../components/credit-top-up';

type NumberOption = { id?: string; e164: string; city: string };
type Lane = 'US_CA' | 'IN';
const LANES: Array<{ id: Lane; label: string; hint: string; areaLabel: string; example: string }> = [
  { id: 'US_CA', label: 'US / Canada', hint: 'For contacts on +1 numbers.', areaLabel: 'Area code', example: '415' },
  { id: 'IN', label: 'India', hint: 'For contacts on +91 numbers.', areaLabel: 'Starts with', example: '9180' },
];
type Purchase = { id: string; e164: string; status: string; credits: number };
type NumberRequest = {
  id: string;
  country: Lane;
  preference: string | null;
  status: string;
  credits: number;
  createdAt: string;
};
type Billing = {
  country: string;
  currency: Currency;
  creditsPerPack: number;
  packPriceMinor: number;
  numberPriceMinor: number;
  minutePriceMinor: number;
  packs: Array<{ credits: number; amountMinor: number }>;
  maxCredits: number;
  checkoutEnabled: boolean;
};
type CreditOrder = {
  id: string;
  credits: number;
  credited: number | null;
  currency: Currency;
  amountMinor: number;
  status: string;
  createdAt: string;
};
type Plan = {
  billing?: Billing;
  creditOrders?: CreditOrder[];
  crmFees?: Array<{ month: string; credits: number; chargedAt: string }>;
  balance: number;
  numberCredits: number;
  callCreditsPerMinute: number;
  callUsage?: Array<{
    callId: string;
    durationSeconds: number | null;
    credits: number;
    status: string;
  }>;
  lanes?: Record<Lane, { pool: number; purchase: boolean }>;
  purchases: Purchase[];
  numbers?: Array<{ id: string; e164: string; provider: string }>;
  requests?: NumberRequest[];
};

const credits = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 2 });
const laneName = (id: Lane) => LANES.find((lane) => lane.id === id)!.label;

export default function PlanPage() {
  // Cached across visits so the page shows its last plan at once while it checks for changes.
  const planQuery = useApi<Plan>('/api/v1/plan');
  const plan = planQuery.data ?? null;
  const setPlan = (next: Plan) => void planQuery.mutate(next, { revalidate: false });
  const [confirmed, setConfirmed] = useState(false);
  const loaded = confirmed && !planQuery.isLoading;
  const [numbers, setNumbers] = useState<NumberOption[]>([]);
  const [lane, setLane] = useState<Lane>('US_CA');
  const [pattern, setPattern] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [preference, setPreference] = useState('');
  const [confirmingRequest, setConfirmingRequest] = useState(false);
  // Each message sits next to what it is about, not in one banner at the top of the page.
  const [message, setMessage] = useState(''); // Page-level only: access problems.
  const [creditMessage, setCreditMessage] = useState('');
  const [checkoutError, setCheckoutError] = useState('');
  const [numberNotice, setNumberNotice] = useState<{ tone: 'success' | 'info' | 'error'; text: string; e164?: string } | null>(null);
  const [buyError, setBuyError] = useState<{ e164: string; text: string } | null>(null);
  const [requestError, setRequestError] = useState('');
  const [searchError, setSearchError] = useState('');
  const noticeRef = useRef<HTMLDivElement>(null);
  const [buyCredits, setBuyCredits] = useState(1000);
  const [checkingOut, setCheckingOut] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const laneChosen = useRef(false);
  const resumePick = useRef<string | null>(null);
  const resumeRequest = useRef(false);
  const keys = useRef(new Map<string, string>());
  const keyFor = (name: string) => {
    if (!keys.current.has(name)) keys.current.set(name, crypto.randomUUID());
    return keys.current.get(name)!;
  };

  async function refresh() {
    setPlan(await api<Plan>('/api/v1/plan'));
  }
  // Start on the workspace's own country; the user can still switch.
  useEffect(() => {
    if (laneChosen.current || !plan?.billing) return;
    laneChosen.current = true;
    setLane(plan.billing.country === 'IN' ? 'IN' : 'US_CA');
  }, [plan]);
  useEffect(() => {
    if (planQuery.error) setMessage('Owner or admin access is required to manage numbers.');
  }, [planQuery.error]);
  useEffect(() => {
    // Returning from checkout: Dodo appends payment_id and status to our return URL.
    const params = new URLSearchParams(window.location.search);
    const returned = readCheckoutReturn(params);
    // Back from a top-up started on a number: pick that number up again.
    const pick = params.get('pick');
    const askedLane = params.get('lane');
    if (askedLane === 'IN' || askedLane === 'US_CA') {
      laneChosen.current = true;
      setLane(askedLane);
    }
    if (pick && /^\+\d{11,13}$/.test(pick)) resumePick.current = pick;
    if (params.get('request') === '1') resumeRequest.current = true;
    if (returned || pick || askedLane || params.get('request')) {
      window.history.replaceState(null, '', window.location.pathname);
    }
    if (returned) {
      // Back from checkout: show the payment they just made.
      setHistoryOpen(true);
    }
    const confirm = returned
      ? reconcileCheckout<CreditOrder>(returned)
          .then(({ outcome, creditsAdded }) =>
            setCreditMessage(
              outcome === 'paid'
                ? `Payment received. ${credits(creditsAdded)} credits were added to your workspace.`
                : outcome === 'failed'
                  ? 'The payment did not go through. No credits were added.'
                  : 'Your payment is being confirmed. Credits appear here as soon as it completes.',
            ),
          )
          .catch((error) => setCreditMessage(error instanceof Error ? error.message : 'Could not confirm the payment.'))
      : Promise.resolve();
    // The hook loads the plan; after a checkout, load it again once the payment is settled.
    confirm
      .then(() => (returned ? refresh() : undefined))
      .catch(() => setMessage('Owner or admin access is required to manage numbers.'))
      .finally(() => setConfirmed(true));
  }, []);

  async function checkout(event: React.FormEvent) {
    event.preventDefault();
    setCheckingOut(true);
    setCheckoutError('');
    try {
      const result = await api<{ checkoutUrl: string }>('/api/v1/billing/checkout', {
        method: 'POST',
        body: JSON.stringify({ credits: buyCredits }),
      });
      window.location.assign(result.checkoutUrl);
    } catch (error) {
      setCheckoutError(error instanceof Error ? error.message : 'Checkout could not be started.');
      setCheckingOut(false);
    }
  }

  const laneInfo = plan?.lanes?.[lane];
  const canBuy = Boolean(laneInfo && (laneInfo.pool > 0 || laneInfo.purchase));
  const needed = plan?.numberCredits ?? 300;
  const billing = plan?.billing;
  const money = (minor: number) => (billing ? formatMoney(minor, billing.currency) : '');
  const withPrice = (minor: number) => (billing ? ` (${money(minor)})` : '');
  const step = billing?.creditsPerPack ?? 100;
  const maxCredits = billing?.maxCredits ?? 100000;
  const validCredits = buyCredits >= step && buyCredits <= maxCredits && buyCredits % step === 0;
  const short = plan ? plan.balance < needed : false;
  const pending = plan?.purchases.filter((p) => p.status === 'pending') ?? [];
  const openRequests = plan?.requests?.filter((r) => r.status === 'pending') ?? [];

  async function search(prefix = pattern) {
    setSearching(true);
    setSearchFailed(false);
    setSearchError('');
    setSelected(null);
    setBuyError(null);
    try {
      const result = await api<{ numbers: NumberOption[] }>(
        `/api/v1/phone-numbers/available?country=${lane}&pattern=${encodeURIComponent(prefix)}`,
      );
      setNumbers(result.numbers);
    } catch (error) {
      setNumbers([]);
      setSearchFailed(true);
      setSearchError(error instanceof Error ? error.message : 'Numbers could not be loaded.');
    } finally {
      setSearching(false);
    }
  }
  // The list loads with the country, so nobody has to press search to see what is on offer.
  useEffect(() => {
    setNumbers([]);
    setPattern('');
    setSelected(null);
    setConfirmingRequest(false);
    setSearchFailed(false);
    if (!canBuy) return;
    const picked = resumePick.current;
    resumePick.current = null;
    void search('').then(() => {
      if (!picked) return;
      setNumbers((current) =>
        current.some((n) => n.e164 === picked) ? current : [{ e164: picked, city: 'Your chosen number' }, ...current],
      );
      setSelected(picked);
    });
  }, [lane, canBuy]);

  useEffect(() => {
    if (!plan || !resumeRequest.current) return;
    resumeRequest.current = false;
    setConfirmingRequest(true);
  }, [plan]);

  // A number can take a moment to activate. Keep checking so nobody has to come back and ask.
  useLivePoll(
    async () => {
      for (const purchase of pending)
        await api(`/api/v1/phone-numbers/purchases/${purchase.id}/reconcile`, { method: 'POST', body: '{}' });
      const next = await api<Plan>('/api/v1/plan');
      setPlan(next);
      const done = pending
        .map((p) => next.purchases.find((n) => n.id === p.id))
        .filter((p): p is Purchase => Boolean(p && p.status !== 'pending'));
      const last = done.at(-1);
      if (last)
        setNumberNotice(
          last.status === 'succeeded'
            ? { tone: 'success', text: `${last.e164} is ready. New campaigns will use it automatically.`, e164: last.e164 }
            : { tone: 'error', text: `${last.e164} could not be activated. Your ${last.credits} credits were returned.` },
        );
      return done.length > 0;
    },
    pending.length > 0,
    { fastMs: 4000, slowMs: 20_000 },
  );

  async function buy(number: NumberOption) {
    if (!plan) return;
    setBusy(true);
    setBuyError(null);
    setNumberNotice(null);
    try {
      // Pool numbers are already owned by VoiceDial and are claimed; others are bought from the provider.
      const result = await api<{ purchase: Purchase; message?: string }>(
        number.id ? '/api/v1/phone-numbers/claims' : '/api/v1/phone-numbers/purchases',
        {
          method: 'POST',
          body: JSON.stringify({
            ...(number.id ? { poolId: number.id } : { e164: number.e164 }),
            idempotencyKey: keyFor(number.e164),
            confirmCredits: plan.numberCredits,
          }),
        },
      );
      if (result.purchase.status === 'failed') {
        setBuyError({ e164: number.e164, text: 'That number could not be bought. Your credits were returned. Choose another number.' });
        return;
      }
      setNumberNotice(
        result.purchase.status === 'succeeded'
          ? { tone: 'success', text: `${number.e164} is yours. New campaigns will use it automatically.`, e164: number.e164 }
          : { tone: 'info', text: `${number.e164} is being activated. This usually takes under a minute, and this page updates by itself.`, e164: number.e164 },
      );
      setNumbers((current) => current.filter((n) => n.e164 !== number.e164));
      setSelected(null);
      // The number now sits in the list above; bring it and its message into view.
      requestAnimationFrame(() => noticeRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
    } catch (error) {
      if (error instanceof Error && error.message.includes('credits were returned'))
        keys.current.delete(number.e164);
      setBuyError({ e164: number.e164, text: error instanceof Error ? error.message : 'That number could not be bought.' });
    } finally {
      await refresh().catch(() => {});
      setBusy(false);
    }
  }

  async function requestNumber() {
    if (!plan) return;
    setBusy(true);
    setRequestError('');
    setNumberNotice(null);
    const key = `request:${lane}:${plan.requests?.length ?? 0}`;
    try {
      await api('/api/v1/phone-numbers/requests', {
        method: 'POST',
        body: JSON.stringify({
          country: lane,
          ...(preference.trim() ? { preference: preference.trim() } : {}),
          idempotencyKey: keyFor(key),
          confirmCredits: plan.numberCredits,
        }),
      });
      setNumberNotice({ tone: 'success', text: `Request received. Your ${laneName(lane)} number will be ready within 24 hours.` });
      requestAnimationFrame(() => noticeRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
      setPreference('');
      setConfirmingRequest(false);
      keys.current.delete(key);
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : 'The request could not be sent.');
    } finally {
      await refresh().catch(() => {});
      setBusy(false);
    }
  }

  const showRequest = Boolean(plan?.lanes) && (!canBuy || searchFailed || (!searching && !numbers.length && !pattern));
  const laneDetails = LANES.find((option) => option.id === lane)!;

  if (!loaded) return <PageSkeleton title="Numbers & credits" />;
  return (
    <div className="numbers-page">
      <h1>Numbers & credits</h1>
      {message && (
        <p className="notice" role="status">
          {message}
        </p>
      )}

      <div className="numbers-columns">
        <section className="card numbers-card" aria-labelledby="credits-heading">
          <h2 id="credits-heading">Credits</h2>
          {creditMessage && <InlineMessage tone={creditMessage.startsWith('Payment received') ? 'success' : 'info'} text={creditMessage} />}
          {plan && (
            <>
              <strong className="kpi">{credits(Math.floor(plan.balance))}</strong>
              <p className="muted">
                credits left, enough for about {credits(Math.floor(plan.balance / plan.callCreditsPerMinute))} minutes
                of calls. Calls use {plan.callCreditsPerMinute} credits a minute
                {billing ? withPrice(billing.minutePriceMinor) : ''}. A number uses {needed}
                {billing ? withPrice(billing.numberPriceMinor) : ''}.
              </p>
            </>
          )}

          <h3 id="buy-credits">Buy credits</h3>
          {billing && !billing.checkoutEnabled ? (
            <p className="muted">
              Online payment is not available for this workspace yet. Ask your administrator to add credits.
            </p>
          ) : (
            <form onSubmit={checkout}>
              <div className="segmented" role="radiogroup" aria-label="Credit pack">
                {billing?.packs.map((pack) => (
                  <button
                    key={pack.credits}
                    type="button"
                    role="radio"
                    aria-checked={buyCredits === pack.credits}
                    className={buyCredits === pack.credits ? 'btn btn-small' : 'btn btn-small secondary'}
                    onClick={() => setBuyCredits(pack.credits)}
                  >
                    {credits(pack.credits)} credits · {money(pack.amountMinor)}
                  </button>
                ))}
              </div>
              <label htmlFor="credit-amount">Or enter credits (steps of {step})</label>
              <input
                id="credit-amount"
                type="number"
                inputMode="numeric"
                min={step}
                max={maxCredits}
                step={step}
                value={buyCredits || ''}
                onChange={(event) => setBuyCredits(Math.floor(Number(event.target.value) || 0))}
              />
              {!validCredits && (
                <p className="field-note">
                  Enter a multiple of {step}, up to {credits(maxCredits)}.
                </p>
              )}
              <button className="btn btn-small" style={{ marginTop: 14 }} disabled={checkingOut || !billing || !validCredits}>
                {checkingOut
                  ? 'Opening checkout…'
                  : billing && validCredits
                    ? `Buy ${credits(buyCredits)} credits — ${money((buyCredits / step) * billing.packPriceMinor)}`
                    : 'Buy credits'}
              </button>
              {checkoutError && <InlineMessage tone="error" text={checkoutError} />}
              {billing && (
                <p className="field-note">
                  You pay in {billing.currency} on a secure checkout page. Taxes may apply.{' '}
                  <Link className="text-link" href="/app/settings">
                    Change location
                  </Link>
                </p>
              )}
            </form>
          )}

          <details
            className="more-options"
            open={historyOpen}
            onToggle={(event) => setHistoryOpen(event.currentTarget.open)}
          >
            <summary>Payments and recent usage</summary>
            {plan?.creditOrders?.map((order) => (
              <div className="number-row" key={order.id}>
                <strong>
                  {credits(order.credited ?? order.credits)} credits · {formatMoney(order.amountMinor, order.currency)}
                </strong>
                <span className="muted">
                  {order.status === 'paid'
                    ? 'Paid, credits added'
                    : order.status === 'failed'
                      ? 'Not completed, no credits added'
                      : 'Awaiting payment'}{' '}
                  · {new Date(order.createdAt).toLocaleDateString()}
                </span>
              </div>
            ))}
            {plan?.crmFees?.map((fee) => (
              <div className="number-row" key={fee.month}>
                <span>CRM management fee · {crmMonthName(fee.month)} {fee.month.slice(0, 4)}</span>
                <span className="muted">
                  {credits(fee.credits)} credits used · {new Date(fee.chargedAt).toLocaleDateString()}
                </span>
              </div>
            ))}
            {plan?.callUsage?.map((usage) => (
              <div className="number-row" key={usage.callId}>
                <span>{usage.status === 'settled' ? `${usage.durationSeconds} second call` : 'Call in progress'}</span>
                <span className="muted">
                  {credits(usage.credits)} credits {usage.status === 'reserved' ? 'held' : 'used'}
                </span>
              </div>
            ))}
            {plan && !plan.callUsage?.length && <p className="muted">Usage appears here after your first call.</p>}
            <p className="field-note">
              Before each call we hold enough credits for the longest possible call, and return what it did not use
              when it ends. Once campaigns use more than {CRM_FEE_FREE_LISTS} contact lists in a month, a {credits(CRM_FEE_CREDITS)}-credit CRM
              management fee is deducted once for that month.
            </p>
          </details>
        </section>

        <section
          className="card numbers-card"
          aria-labelledby="numbers-heading"
          // Someone without a number came here for one, so it goes first.
          style={plan && !plan.numbers?.length ? { order: -1 } : undefined}
        >
          <h2 id="numbers-heading">Numbers</h2>
          {plan?.numbers?.map((number) => (
            <div className={`number-row ${numberNotice?.e164 === number.e164 ? 'number-row-fresh' : ''}`} key={number.id}>
              <strong>{number.e164}</strong>
              <span className="muted">Ready for campaigns</span>
            </div>
          ))}
          {pending.map((purchase) => (
            <div
              className={`number-row ${numberNotice?.e164 === purchase.e164 ? 'number-row-fresh' : ''}`}
              key={purchase.id}
            >
              <strong>{purchase.e164}</strong>
              <span className="muted">
                <span className="activating-dot" aria-hidden="true" />
                Activating. {purchase.credits} credits are held until it is confirmed.
              </span>
            </div>
          ))}
          {openRequests.map((request) => (
            <div className="number-row" key={request.id}>
              <strong>{laneName(request.country)} number requested</strong>
              <span className="muted">
                Ready by{' '}
                {new Date(new Date(request.createdAt).getTime() + 86_400_000).toLocaleString(undefined, {
                  weekday: 'short',
                  hour: 'numeric',
                  minute: '2-digit',
                })}
              </span>
            </div>
          ))}
          {plan && !plan.numbers?.length && !pending.length && !openRequests.length && (
            <p className="muted">You have no numbers yet. Get one below to start calling.</p>
          )}
          <div ref={noticeRef} aria-live="polite">
            {numberNotice && <InlineMessage tone={numberNotice.tone} text={numberNotice.text} onDismiss={() => setNumberNotice(null)} />}
          </div>

          <h3>Get a number</h3>
          <div className="segmented" role="radiogroup" aria-label="Country">
            {LANES.map((option) => (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={lane === option.id}
                className={lane === option.id ? 'btn btn-small' : 'btn btn-small secondary'}
                onClick={() => {
                  laneChosen.current = true;
                  setLane(option.id);
                }}
              >
                {option.label}
              </button>
            ))}
          </div>
          <p className="field-note">{laneDetails.hint}</p>
          {short && canBuy && (
            <p className="field-note">
              A number uses {needed} credits and you have {credits(Math.floor(plan!.balance))}. Pick one below and
              you can add the credits in one step.
            </p>
          )}
          {canBuy && (
            <form
              className="number-search"
              onSubmit={(event) => {
                event.preventDefault();
                void search();
              }}
            >
              <label htmlFor="number-prefix">{laneDetails.areaLabel}</label>
              <input
                id="number-prefix"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={12}
                value={pattern}
                onChange={(event) => setPattern(event.target.value.replace(/\D/g, ''))}
                placeholder={laneDetails.example}
              />
              <button className="btn btn-small secondary" disabled={searching}>
                {searching ? 'Searching…' : 'Search'}
              </button>
            </form>
          )}
          {canBuy && !searching && pattern && !numbers.length && !searchFailed && (
            <p className="muted">No numbers start with {pattern}. Try another, or clear it to see everything.</p>
          )}
          {searchError && <InlineMessage tone="error" text={searchError} />}
          <div className="number-list">
            {searching && <TableSkeleton rows={3} columns={2} />}
            {!searching &&
              numbers.map((number) => (
                <div className={`number-option ${selected === number.e164 ? 'selected' : ''}`} key={number.e164}>
                  <div className="number-row">
                    <div>
                      <strong>{number.e164}</strong>
                      <span className="muted">{number.city}</span>
                    </div>
                    {selected !== number.e164 && (
                      <button
                        className="btn btn-small secondary"
                        disabled={busy}
                        onClick={() => {
                          setSelected(number.e164);
                          setBuyError(null);
                        }}
                      >
                        Get this number
                      </button>
                    )}
                  </div>
                  {selected === number.e164 && short && plan && (
                    <div className="number-confirm">
                      <span>
                        This number uses {needed} credits and you have {credits(Math.floor(plan.balance))}. Add credits
                        and we bring you straight back here to finish.
                      </span>
                      <span className="action-row">
                        {billing?.checkoutEnabled ? (
                          <CreditTopUp
                            shortBy={needed - plan.balance}
                            returnPath={`/app/plan?lane=${lane}&pick=${encodeURIComponent(number.e164)}`}
                            label={`Add credits and get this number`}
                          />
                        ) : (
                          <span className="muted">Ask your administrator to add credits.</span>
                        )}
                        <button className="table-action" onClick={() => setSelected(null)}>
                          Cancel
                        </button>
                      </span>
                    </div>
                  )}
                  {selected === number.e164 && !short && (
                    <div className="number-confirm">
                      <span>
                        This uses {needed} credits{billing ? withPrice(billing.numberPriceMinor) : ''} from your
                        balance.
                      </span>
                      <span className="action-row">
                        <button className="btn btn-small" disabled={busy} onClick={() => buy(number)}>
                          {busy ? 'Getting number…' : `Use ${needed} credits`}
                        </button>
                        <button
                          className="table-action"
                          disabled={busy}
                          onClick={() => {
                            setSelected(null);
                            setBuyError(null);
                          }}
                        >
                          Cancel
                        </button>
                      </span>
                      {buyError?.e164 === number.e164 && <InlineMessage tone="error" text={buyError.text} />}
                    </div>
                  )}
                </div>
              ))}
          </div>
          {showRequest && (
            <div className="number-request">
              <h3>Request {lane === 'IN' ? 'an India' : 'a US / Canada'} number</h3>
              <p className="muted">
                {lane === 'IN'
                  ? 'Indian numbers need your business verified first, so our team sets one up for you within 24 hours.'
                  : 'No numbers are available to buy right now, so our team will find one for you within 24 hours.'}{' '}
                It uses {needed} credits{billing ? withPrice(billing.numberPriceMinor) : ''}.
              </p>
              <label htmlFor="number-preference">City or area you would like (optional)</label>
              <input
                id="number-preference"
                maxLength={120}
                value={preference}
                onChange={(event) => setPreference(event.target.value)}
                placeholder={lane === 'IN' ? 'Bengaluru' : 'San Francisco'}
              />
              {short && plan ? (
                <div className="number-confirm">
                  <span>
                    A number uses {needed} credits and you have {credits(Math.floor(plan.balance))}.
                  </span>
                  {billing?.checkoutEnabled ? (
                    <CreditTopUp
                      shortBy={needed - plan.balance}
                      returnPath={`/app/plan?lane=${lane}&request=1`}
                      label="Add credits and request a number"
                    />
                  ) : (
                    <span className="muted">Ask your administrator to add credits.</span>
                  )}
                </div>
              ) : confirmingRequest ? (
                <div className="number-confirm">
                  <span>
                    This uses {needed} credits{billing ? withPrice(billing.numberPriceMinor) : ''} from your balance.
                  </span>
                  <span className="action-row">
                    <button className="btn btn-small" disabled={busy} onClick={requestNumber}>
                      {busy ? 'Sending…' : `Use ${needed} credits`}
                    </button>
                    <button className="table-action" disabled={busy} onClick={() => setConfirmingRequest(false)}>
                      Cancel
                    </button>
                  </span>
                  {requestError && <InlineMessage tone="error" text={requestError} />}
                </div>
              ) : (
                <button
                  className="btn btn-small"
                  style={{ marginTop: 14 }}
                  disabled={busy}
                  onClick={() => setConfirmingRequest(true)}
                >
                  Request a number
                </button>
              )}
            </div>
          )}
        </section>
      </div>

    </div>
  );
}

function InlineMessage({
  tone,
  text,
  onDismiss,
}: {
  tone: 'success' | 'info' | 'error';
  text: string;
  onDismiss?: () => void;
}) {
  return (
    <div className={`inline-message inline-message-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <span>{text}</span>
      {onDismiss && (
        <button type="button" className="inline-message-close" aria-label="Dismiss" onClick={onDismiss}>
          ×
        </button>
      )}
    </div>
  );
}
