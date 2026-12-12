import Link from 'next/link';
import { MarketingFooter, MarketingHeader } from './components/marketing-shell';
import { VoiceOrb } from './components/voice-orb';

const USE_CASES = [
  [
    'Cold calling',
    'Introduce your offer, ask the first qualifying questions, and find out who wants to hear more. Give your sales team context for the next conversation.',
  ],
  [
    'Marketing outreach',
    'Bring a product launch, promotion, or event to your audience through a two-way conversation. Capture interest, questions, and requests for follow-up.',
  ],
  [
    'Discovery campaigns',
    'Learn what prospects need, how they work today, and what matters to their buying decision. Turn their answers into a record your team can act on.',
  ],
];

const PROCESS = [
  [
    'Define your campaign',
    'Choose your audience, target market, and call objective. Shape the introduction, discovery questions, and answers you want to capture.',
  ],
  [
    'Test the conversation',
    'Rehearse with your agent, review the language and tone, and test the call flow before approving a campaign for delivery.',
  ],
  [
    'Launch, review, refine',
    'Start or pause your campaign, inspect conversations and captured responses, and use the results to plan your next round of outreach.',
  ],
];

const CAPABILITIES = [
  [
    'Conversations around your offer',
    'Build an agent around your business, campaign goal, and qualification questions. Keep the message focused while giving people room to respond.',
  ],
  [
    'Campaigns you can control',
    'Bring your contact list, test your agent, approve the campaign, and manage delivery from one workspace.',
  ],
  [
    'Answers your team can use',
    'Review transcripts alongside extracted responses and confidence. Check unclear answers before using them for follow-up.',
  ],
  [
    'A view of every campaign',
    'Track answer rates, captured responses, language mix, and estimated call costs to understand how your outreach is performing.',
  ],
];

export default function MarketingHome() {
  return (
    <div className="marketing-root">
      <MarketingHeader />
      <main>
        <section className="home-hero">
          <div className="container hero-grid">
            <div className="hero-copy">
              <h1>AI voice agents for outbound campaigns.</h1>
              <p className="hero-lede">
                Handle cold calling, marketing outreach, and discovery conversations with
                VoiceDial. Built for teams reaching prospects across the US, Canada, and India.
              </p>
              <div className="hero-actions">
                <Link className="btn" href="/request-pilot">
                  Plan your campaign
                </Link>
                <Link className="btn secondary" href="/playground">
                  Try the playground
                </Link>
              </div>
              <p className="hero-note">
                Start with a focused pilot shaped around your audience, market, and campaign goal.
              </p>
            </div>
            <VoiceOrb />
          </div>
        </section>

        <section className="signal-strip" aria-label="Markets and languages">
          <div className="container signal-strip-inner">
            <div className="signal-item">
              <strong>US &amp; Canada</strong>
              <p>English-language outreach for sales, marketing, and discovery campaigns.</p>
            </div>
            <div className="signal-item">
              <strong>India</strong>
              <p>Reach your audience in English, Hindi, and Hinglish.</p>
            </div>
            <div className="signal-item">
              <strong>One campaign workspace</strong>
              <p>Keep agents, contacts, conversations, and campaign results together.</p>
            </div>
          </div>
        </section>

        <section className="home-section" id="campaigns">
          <div className="container">
            <div className="section-heading">
              <div>
                <h2>Give every campaign a clear purpose.</h2>
                <p className="section-copy">
                  From the first introduction to deeper discovery, VoiceDial helps your team
                  understand who is interested and what to do next.
                </p>
              </div>
            </div>
            <div className="process-list">
              {USE_CASES.map(([title, copy], index) => (
                <article className="process-row" key={title}>
                  <span className="step">0{index + 1}</span>
                  <h3>{title}</h3>
                  <p>{copy}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="home-section" id="how">
          <div className="container">
            <div className="section-heading">
              <div>
                <h2>From your campaign brief to the next conversation.</h2>
                <p className="section-copy">
                  Set the objective, test the agent, and launch a focused outbound pilot.
                  Review what people actually said before deciding your next move.
                </p>
              </div>
            </div>
            <div className="process-list">
              {PROCESS.map(([title, copy], index) => (
                <div className="process-row" key={title}>
                  <span className="step">0{index + 1}</span>
                  <h3>{title}</h3>
                  <p>{copy}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="home-section">
          <div className="container">
            <div className="section-heading">
              <div>
                <h2>Built for the work behind every outbound call.</h2>
                <p className="section-copy">
                  Keep your message, delivery, and follow-up context connected, so your team can
                  spend more time on the conversations that deserve a personal response.
                </p>
              </div>
            </div>
            <div className="capability-grid">
              {CAPABILITIES.map(([title, copy], index) => (
                <article className="capability" key={title}>
                  <span className="capability-index">0{index + 1}</span>
                  <h3>{title}</h3>
                  <p>{copy}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="home-section compliance-band" id="compliance">
          <div className="container compliance-layout">
            <div className="compliance-copy">
              <h2>Your campaign. Clear boundaries.</h2>
              <p>
                Keep outreach accountable with AI disclosure, opt-out handling, local calling
                hours, and a reviewable conversation record. We scope each pilot around its
                audience and destination market.
              </p>
              <Link className="text-link" href="/security-and-compliance">
                Explore campaign controls
              </Link>
            </div>
            <div className="check-list">
              {[
                'AI disclosure built into the conversation',
                'Opt-outs suppress future call attempts',
                'Delivery respects local calling hours',
                'Transcripts and human corrections stay reviewable',
              ].map((item) => (
                <div className="check-row" key={item}>
                  <span aria-hidden="true">✓</span>
                  <span>{item}</span>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="closing-section container">
          <h2>What should your next campaign discover?</h2>
          <p>
            Tell us who you want to reach in the US, Canada, or India, what you want to say,
            and what a useful outcome looks like. Let’s plan your first outbound pilot.
          </p>
          <Link className="btn" href="/request-pilot">
            Plan your campaign
          </Link>
        </section>
      </main>
      <MarketingFooter />
    </div>
  );
}
