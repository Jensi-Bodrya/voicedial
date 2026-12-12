'use client';

import Link from 'next/link';
import { SignOutButton } from '@clerk/nextjs';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { crmFeeChargedNotice, type CrmUsage } from '@voice/contracts';
import { api } from '../../lib/api';
import { CRM_USAGE_CHANGED } from '../../lib/crm-usage';
import { readCheckoutReturn, reconcileCheckout } from '../../lib/checkout';
import { VoiceDialBrand } from '../components/brand';
import { ThemeToggle } from '../components/theme-toggle';
import { ConfirmProvider } from '../components/confirm-dialog';
import { AssistantWidget } from './assistant-widget';

// The everyday path through the product, in the order people use it.
const LINKS = [
  ['/app', 'Overview', 'overview'],
  ['/app/agents', 'Agents', 'agents'],
  ['/app/contacts', 'Contacts', 'contacts'],
  ['/app/campaigns', 'Campaigns', 'campaigns'],
  ['/app/calls', 'Calls', 'calls'],
  ['/app/plan', 'Numbers & credits', 'numbers'],
];
const MORE_LINKS = [
  ['/app/review', 'Review queue', 'review'],
  ['/app/analytics', 'Analytics', 'analytics'],
  ['/app/integrations', 'Integrations', 'integrations'],
  ['/app/onboarding', 'Setup guide', 'onboarding'],
  ['/app/settings', 'Settings', 'settings'],
];
const ADMIN_LINK = ['/app/admin', 'Admin dashboard', 'analytics'];
type Viewer = {
  email: string;
  role: string;
  organisation?: { name: string };
  platformAdmin?: boolean;
};
const isCurrent = (path: string, href: string) =>
  path === href || (href !== '/app' && path.startsWith(href));

function NavIcon({ name }: { name: string }) {
  const paths: Record<string, React.ReactNode> = {
    overview: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <rect x="14" y="14" width="7" height="7" rx="1" />
      </>
    ),
    onboarding: <path d="M5 12h14M12 5l7 7-7 7" />,
    agents: (
      <>
        <circle cx="12" cy="8" r="3" />
        <path d="M5 21a7 7 0 0 1 14 0" />
      </>
    ),
    contacts: (
      <>
        <circle cx="8" cy="8" r="3" />
        <circle cx="17" cy="10" r="2.5" />
        <path d="M2.5 21a5.5 5.5 0 0 1 11 0M14 20a4 4 0 0 1 8 0" />
      </>
    ),
    campaigns: (
      <>
        <path d="M4 13h4l9 5V6l-9 5H4zM8 13v6" />
      </>
    ),
    calls: (
      <path d="M6.6 3.5l3 4-2.2 2.2a15 15 0 0 0 6.9 6.9l2.2-2.2 4 3c.4.3.6.8.4 1.3l-1 2.2c-.2.5-.7.8-1.2.8C9.6 20.9 3.1 14.4 2.3 5.3c0-.5.3-1 .8-1.2l2.2-1c.5-.2 1 0 1.3.4z" />
    ),
    numbers: <path d="M9 4 7 20M17 4l-2 16M4 9h17M3 15h17" />,
    review: (
      <>
        <path d="M4 4h16v16H4zM8 12l2.5 2.5L16 9" />
      </>
    ),
    analytics: <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />,
    integrations: <path d="M9 7V3M15 7V3M7 7h10v4a5 5 0 0 1-10 0zM12 16v5" />,
    settings: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M12 2v3M12 19v3M4.9 4.9L7 7M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1" />
      </>
    ),
  };
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

function NavLink({ link: [href, label, icon], path }: { link: string[]; path: string }) {
  return (
    <Link href={href!} className={`side-link ${isCurrent(path, href!) ? 'active' : ''}`}>
      <NavIcon name={icon!} />
      <span>{label}</span>
    </Link>
  );
}

function Navigation({ path, platformAdmin }: { path: string; platformAdmin: boolean }) {
  return (
    <>
      {LINKS.map((link) => (
        <NavLink key={link[0]} link={link} path={path} />
      ))}
      {platformAdmin && <NavLink link={ADMIN_LINK} path={path} />}
      <details
        className="side-more"
        open={MORE_LINKS.some(([href]) => isCurrent(path, href!)) || undefined}
      >
        <summary>More</summary>
        {MORE_LINKS.map((link) => (
          <NavLink key={link[0]} link={link} path={path} />
        ))}
      </details>
    </>
  );
}

/**
 * Back from a top-up that started outside Numbers & credits: confirm the payment with the server
 * (the webhook can be late) and say what happened, without leaving the page the person was on.
 */
function useCheckoutReturn(path: string) {
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (path === '/app/plan') return;
    const params = new URLSearchParams(window.location.search);
    const returned = readCheckoutReturn(params);
    if (!returned) return;
    for (const key of ['credit_order', 'payment_id', 'status']) params.delete(key);
    const rest = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : ''));
    reconcileCheckout(returned)
      .then(({ outcome, creditsAdded }) =>
        setNotice(
          outcome === 'paid'
            ? `Payment received. ${creditsAdded.toLocaleString()} credits were added.`
            : outcome === 'failed'
              ? 'The payment did not go through. No credits were added.'
              : 'Your payment is being confirmed. Credits appear as soon as it completes.',
        ),
      )
      .catch(() => setNotice('We could not confirm the payment yet. Check Numbers & credits in a moment.'));
  }, [path]);
  return [notice, () => setNotice('')] as const;
}

const crmNoticeKey = (month: string) => `crm-fee-notice-dismissed:${month}`;

/** Once this month's CRM management fee is deducted, say so until the viewer dismisses it. */
function useCrmFeeNotice() {
  const [usage, setUsage] = useState<CrmUsage | null>(null);
  useEffect(() => {
    const load = () =>
      api<CrmUsage>('/api/v1/crm-usage')
        .then((next) => {
          let dismissed = false;
          try {
            dismissed = window.localStorage.getItem(crmNoticeKey(next.month)) === '1';
          } catch {
            // Storage can be blocked; the notice then shows until dismissed in this visit.
          }
          setUsage(next.charged && !dismissed ? next : null);
        })
        .catch(() => undefined);
    void load();
    window.addEventListener(CRM_USAGE_CHANGED, load);
    return () => window.removeEventListener(CRM_USAGE_CHANGED, load);
  }, []);
  function dismiss() {
    if (usage) {
      try {
        window.localStorage.setItem(crmNoticeKey(usage.month), '1');
      } catch {
        // Nothing to remember it in; hiding it for this visit is enough.
      }
    }
    setUsage(null);
  }
  return [usage ? crmFeeChargedNotice(usage) : '', dismiss] as const;
}

export function AppFrame({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const [checkoutNotice, clearCheckoutNotice] = useCheckoutReturn(path);
  const [crmNotice, dismissCrmNotice] = useCrmFeeNotice();
  const [me, setMe] = useState<Viewer | null>(null);
  useEffect(() => {
    api<Viewer>('/api/v1/me')
      .then(setMe)
      .catch(() => undefined);
  }, []);
  const platformAdmin = me?.platformAdmin === true;
  const current =
    [...LINKS, ...MORE_LINKS, ...(platformAdmin ? [ADMIN_LINK] : [])].find(([href]) =>
      isCurrent(path, href!),
    )?.[1] ?? 'Console';

  return (
    <div className="shell">
      <aside className="side">
        <div className="side-brand">
          <VoiceDialBrand compact />
        </div>
        <nav className="side-nav" aria-label="Console navigation">
          <Navigation path={path} platformAdmin={platformAdmin} />
        </nav>
        <div className="account-card">
          <strong>{me?.organisation?.name ?? 'VoiceDial workspace'}</strong>
          <span>{me?.email ?? 'Loading workspace…'}</span>
          {me?.role && <span>{String(me.role).toLowerCase().replace('_', ' ')}</span>}
        </div>
      </aside>
      <div className="console">
        <header className="console-topbar">
          <details className="mobile-console-nav">
            <summary aria-label="Open console navigation">≡</summary>
            <nav>
              <Navigation path={path} platformAdmin={platformAdmin} />
            </nav>
          </details>
          <span className="breadcrumb">VoiceDial / {current}</span>
          <ThemeToggle compact />
          {process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY && (
            <SignOutButton redirectUrl="/login">
              <button className="table-action">Sign out</button>
            </SignOutButton>
          )}
        </header>
        <main className="main">
          {checkoutNotice && (
            <p className="notice checkout-notice" role="status">
              {checkoutNotice}{' '}
              <button className="table-action" onClick={clearCheckoutNotice}>
                Dismiss
              </button>
            </p>
          )}
          {crmNotice && (
            <p className="notice checkout-notice" role="status">
              {crmNotice}{' '}
              <Link className="text-link" href="/app/plan">
                See credits
              </Link>
              <button className="table-action" onClick={dismissCrmNotice}>
                Dismiss
              </button>
            </p>
          )}
          <ConfirmProvider>{children}</ConfirmProvider>
        </main>
      </div>
      <AssistantWidget />
    </div>
  );
}
