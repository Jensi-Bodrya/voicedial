import { MarketingPage } from '../components/marketing-shell';

export default function Page() {
  return (
    <MarketingPage
      title="Meet customers in the language they use."
      intro="VoiceDial preserves the original words, including code-mixed conversations, so reviewers can verify what the record says."
    >
      <ul className="plain-list">
        <li>
          <span>English, India</span>
          <span>Live with the general-availability speech path.</span>
        </li>
        <li>
          <span>Hindi</span>
          <span>Live for recognition and voice response.</span>
        </li>
        <li>
          <span>Hinglish</span>
          <span>Live with code-mixed speech kept verbatim in the evidence record.</span>
        </li>
        <li>
          <span>Gujarati</span>
          <span>Beta until a native reviewer completes sign-off.</span>
        </li>
      </ul>
    </MarketingPage>
  );
}
