import { MarketingPage } from '../../components/marketing-shell';

export default function Page() {
  return (
    <MarketingPage
      title="Confirm resolution without losing the customer’s words."
      intro="Use the same governed VoiceDial call path to confirm whether a service issue was resolved, collect satisfaction, and record a callback request."
    >
      <ul className="plain-list">
        <li>
          <span>Purpose</span>
          <span>
            Service-only campaign controls prevent the call from drifting into unapproved promotion.
          </span>
        </li>
        <li>
          <span>Outcome</span>
          <span>
            Resolution status and satisfaction stay attached to the exact transcript evidence.
          </span>
        </li>
        <li>
          <span>Escalation</span>
          <span>
            Unknown questions and follow-up needs become review or callback work rather than
            invented answers.
          </span>
        </li>
      </ul>
    </MarketingPage>
  );
}
