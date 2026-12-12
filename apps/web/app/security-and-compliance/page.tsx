import { MarketingPage } from '../components/marketing-shell';

export default function Page() {
  return (
    <MarketingPage
      title="Permission is part of the call path."
      intro="VoiceDial keeps AI disclosure on, honours opt-outs, and calls contacts in their local hours."
    >
      <div className="content-grid">
        <article className="content-block">
          <h3>Disclosure stays on</h3>
          <p>
            Every supported India call begins with required AI disclosure. Operators cannot disable
            it.
          </p>
        </article>
        <article className="content-block">
          <h3>Opt-out ends the path</h3>
          <p>A caller can stop the call and enter the organisation suppression list immediately.</p>
        </article>
        <article className="content-block">
          <h3>Evidence stays auditable</h3>
          <p>
            Phone numbers are encrypted. Access to call records, recordings and human corrections is
            limited to the workspace. Recordings stay with the calling provider; automated
            retention is not available in this pilot.
          </p>
        </article>
      </div>
    </MarketingPage>
  );
}
