import { MarketingPage } from '../components/marketing-shell';

export default function ProductPage() {
  return (
    <MarketingPage
      title="From live speech to a reviewed call record."
      intro="VoiceDial connects campaign controls, the live conversation, and the final call record with transcript evidence and review history."
    >
      <div className="content-grid">
        <article className="content-block">
          <h3>Campaign setup</h3>
          <p>
            Manage organisations, agents, consented contacts, approved campaigns, review, and
            analytics in one workspace.
          </p>
        </article>
        <article className="content-block">
          <h3>Live conversation</h3>
          <p>
            Speak with customers in English, Hindi, or Hinglish, with disclosure and opt-out
            handling.
          </p>
        </article>
        <article className="content-block">
          <h3>Evidence record</h3>
          <p>
            Verbatim transcripts, extracted answers, confidence, and usage remain attached to the
            call.
          </p>
        </article>
        <article className="content-block">
          <h3>Human correction</h3>
          <p>
            Reviewers can correct unclear extraction through append-only events with a history of
            the original and corrected answer.
          </p>
        </article>
      </div>
    </MarketingPage>
  );
}
