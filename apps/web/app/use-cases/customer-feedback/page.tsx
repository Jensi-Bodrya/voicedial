import { MarketingPage } from '../../components/marketing-shell';

export default function Page() {
  return (
    <MarketingPage
      title="Ask a focused question. Keep the answer and its source."
      intro="Collect structured feedback from known customers who have agreed to a call, with a transcript for each answer."
    >
      <ul className="plain-list">
        <li>
          <span>Before</span>
          <span>
            Publish the agent, upload your contacts, and choose a calling number.
          </span>
        </li>
        <li>
          <span>During</span>
          <span>
            Preserve verbatim speech, interruptions, language, and the approved conversation goal.
          </span>
        </li>
        <li>
          <span>After</span>
          <span>
            Return extracted answers, confidence, transcript evidence, cost, and any required review
            task.
          </span>
        </li>
      </ul>
    </MarketingPage>
  );
}
