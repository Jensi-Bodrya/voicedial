import Link from 'next/link';
import { VoiceDialBrand } from './brand';
import { MarketingNavLinks } from './marketing-nav-links';
import { ThemeToggle } from './theme-toggle';

export function MarketingHeader() {
  return (
    <header className="site-header">
      <div className="site-header-inner">
        <VoiceDialBrand />
        <nav className="desktop-nav" aria-label="Main navigation">
          <MarketingNavLinks />
        </nav>
        <div className="header-actions">
          <ThemeToggle />
          <Link className="text-link desktop-only" href="/login">
            Sign in
          </Link>
          <Link className="btn btn-small header-pilot" href="/request-pilot">
            Request a pilot
          </Link>
          <details className="mobile-menu">
            <summary aria-label="Open navigation">
              <span />
              <span />
            </summary>
            <nav aria-label="Mobile navigation">
              <MarketingNavLinks />
              <Link href="/login">Sign in</Link>
              <Link href="/request-pilot">Request a pilot</Link>
            </nav>
          </details>
        </div>
      </div>
    </header>
  );
}

export function MarketingFooter() {
  return (
    <footer className="site-footer">
      <div className="container footer-grid">
        <div>
          <VoiceDialBrand compact />
          <p>AI-powered outbound campaigns for the US, Canada, and India.</p>
        </div>
        <div className="footer-links">
          <Link href="/languages">Languages</Link>
          <Link href="/security-and-compliance">Compliance</Link>
          <Link href="/playground">Playground</Link>
          <Link href="/pricing">Pricing</Link>
          <Link href="/login">Console</Link>
        </div>
      </div>
    </footer>
  );
}

export function MarketingPage({
  title,
  intro,
  children,
}: {
  title: string;
  intro: string;
  children: React.ReactNode;
}) {
  return (
    <div className="marketing-root">
      <MarketingHeader />
      <main>
        <section className="page-hero container">
          <h1>{title}</h1>
          <p className="page-lede">{intro}</p>
        </section>
        <section className="container page-content">{children}</section>
      </main>
      <MarketingFooter />
    </div>
  );
}

