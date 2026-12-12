'use client';

export type BusinessBrief = {
  businessName: string;
  businessDetails: string;
  audience: string;
  objective: string;
  successCriteria: string;
  handoff: string;
  instructions: string;
  useCase: string;
};

export const EMPTY_BRIEF: BusinessBrief = {
  businessName: '',
  businessDetails: '',
  audience: '',
  objective: '',
  successCriteria: '',
  handoff: '',
  instructions: '',
  useCase: 'customer_feedback',
};

export function briefComplete(brief: BusinessBrief) {
  return (
    brief.businessName.trim().length >= 2 &&
    [brief.businessDetails, brief.instructions].every((value) => value.trim().length >= 20) &&
    [brief.audience, brief.objective, brief.successCriteria, brief.handoff].every(
      (value) => value.trim().length >= 10,
    )
  );
}

export function BusinessFields({
  value,
  onChange,
  custom = false,
}: {
  value: BusinessBrief;
  onChange: (value: BusinessBrief) => void;
  custom?: boolean;
}) {
  const fields: Array<{ key: keyof BusinessBrief; label: string; hint: string; min: number }> = [
    {
      key: 'businessDetails',
      label: 'Product or service details',
      hint: 'What do you offer? Include approved facts, pricing, and limits the agent may discuss.',
      min: 20,
    },
    {
      key: 'audience',
      label: 'Who will the agent speak to?',
      hint: 'For example, customers whose order was delivered in the past week.',
      min: 10,
    },
    {
      key: 'objective',
      label: 'Call objective',
      hint: 'What should the agent accomplish during this call?',
      min: 10,
    },
    {
      key: 'successCriteria',
      label: 'Result to capture',
      hint: 'For a custom agent, enter one result per line, such as interest level or preferred callback time.',
      min: 10,
    },
    {
      key: 'handoff',
      label: 'Follow-up and unanswered questions',
      hint: 'Who should follow up, and what should the agent say when it cannot help? Requests are recorded for manual follow-up.',
      min: 10,
    },
    {
      key: 'instructions',
      label: 'Conversation instructions',
      hint: 'Write the opening approach, questions, tone, approved claims, and when to end the call.',
      min: 20,
    },
  ];
  return (
    <fieldset className="brief-fields">
      <legend>Business and call brief</legend>
      <p className="muted">
        All fields are required. These details guide the agent’s conversation.
      </p>
      {custom && (
        <>
          <label htmlFor="brief-useCase">Use case</label>
          <select
            id="brief-useCase"
            value={value.useCase}
            onChange={(event) => onChange({ ...value, useCase: event.target.value })}
          >
            <option value="custom">Custom conversation</option>
            <option value="sales">Sales follow-up</option>
            <option value="marketing">Marketing campaign</option>
          </select>
          {['sales', 'marketing'].includes(value.useCase) && (
            <p className="notice">
              You can configure and rehearse this agent. Promotional campaign delivery is not
              available in this pilot.
            </p>
          )}
        </>
      )}
      <label htmlFor="brief-businessName">Business name</label>
      <input
        id="brief-businessName"
        required
        minLength={2}
        maxLength={160}
        value={value.businessName}
        onChange={(event) => onChange({ ...value, businessName: event.target.value })}
      />
      <div className="brief-input-grid">
        {fields.map((field) => (
          <div
            key={field.key}
            className={
              field.key === 'instructions' || field.key === 'businessDetails' ? 'brief-wide' : ''
            }
          >
            <label htmlFor={`brief-${field.key}`}>{field.label}</label>
            <textarea
              id={`brief-${field.key}`}
              required
              minLength={field.min}
              maxLength={
                field.key === 'instructions' ? 8000 : field.key === 'businessDetails' ? 6000 : 2000
              }
              rows={field.key === 'instructions' ? 5 : 2}
              placeholder={field.hint}
              value={value[field.key]}
              onChange={(event) => onChange({ ...value, [field.key]: event.target.value })}
            />
          </div>
        ))}
      </div>
    </fieldset>
  );
}
