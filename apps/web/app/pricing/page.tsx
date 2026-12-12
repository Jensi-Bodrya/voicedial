import Link from 'next/link';
import { MarketingFooter, MarketingHeader } from '../components/marketing-shell';

// Mirrors the API: 1 credit is ₹1 or $0.01, calls use 5 credits a minute, a number uses 300 once.
const RATES = [
  ['A minute of calling', '5 credits', '₹5', '$0.05'],
  ['A calling number', '300 credits once', '₹300', '$3'],
  ['Unanswered calls', 'Nothing', '₹0', '$0'],
];
const PACKS = [300, 1000, 2500, 5000];

const FAQ = [
  ['What is a credit?', 'Credits pay for everything in VoiceDial. One credit is ₹1 in India or $0.01 in the US and Canada.'],
  ['Do credits expire?', 'No. Credits stay in your balance while your workspace is open.'],
  ['Is there a monthly fee?', 'No. You pay only for the credits you buy, from 300 credits at a time.'],
  ['What happens when I run out?', 'Running campaigns pause and continue as soon as you add credits. Before each call we hold enough for the longest call and return the rest.'],
  ['Which countries can I call?', 'The US, Canada and India. US and Canadian numbers are ready in a moment; Indian numbers are set up within 24 hours after business verification.'],
];

export default function Page() {
  return (
    <div className="marketing-root">
      <MarketingHeader />
      <main className="pricing-page">
        <section className="container pricing-intro">
          <h1>Pay only for the calls you make.</h1>
          <p>
            No monthly fee and no tiers. Buy credits when you need them; every workspace gets AI agent building, all
            languages, call recordings, transcripts and results export.
          </p>
        </section>

        <section className="container pricing-rates" aria-label="Rates">
          <div className="usage-sheet">
            <header>
              <div>
                <h2>Rates</h2>
                <p>One credit is ₹1 in India or $0.01 in the US and Canada</p>
              </div>
            </header>
            <div className="rate-row rate-head" aria-hidden="true">
              <span>What you use</span>
              <span>Credits</span>
              <span>India</span>
              <span>US / Canada</span>
            </div>
            {RATES.map(([item, credits, inr, usd]) => (
              <div className="rate-row" key={item}>
                <strong>{item}</strong>
                <span>{credits}</span>
                <span>{inr}</span>
                <span>{usd}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="container plan-grid pricing-plans" aria-label="Credit packs">
          {PACKS.map((credits) => (
            <article className="card plan-card" key={credits}>
              <h3>{credits.toLocaleString('en-IN')} credits</h3>
              <strong className="plan-price">₹{credits.toLocaleString('en-IN')}</strong>
              <span className="muted">
                ${(credits / 100).toLocaleString('en-US')} in the US and Canada · about {credits / 5} call minutes
              </span>
            </article>
          ))}
        </section>
        <section className="container pricing-cta">
          <Link className="btn" href="/sign-up">
            Create account
          </Link>
          <p className="muted">Or enter any amount in steps of 100 credits, up to 100,000 at a time.</p>
        </section>

        <section className="container pricing-faq">
          <h2>Questions</h2>
          <dl>
            {FAQ.map(([question, answer]) => (
              <div key={question}>
                <dt>{question}</dt>
                <dd>{answer}</dd>
              </div>
            ))}
          </dl>
          <p className="muted">
            Need custom languages or a dedicated setup?{' '}
            <Link className="text-link" href="/request-pilot">
              Talk to us
            </Link>
            .
          </p>
        </section>
      </main>
      <MarketingFooter />
    </div>
  );
}
