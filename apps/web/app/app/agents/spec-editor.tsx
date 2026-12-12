'use client';

import { useState } from 'react';
import {
  LANGUAGE_LABELS,
  SYSTEM_VARIABLES,
  lines,
  snakeKey,
  type AgentSpec,
  type LanguageKey,
  type LintIssue,
  type OutcomeType,
} from './spec-types';

/** A textarea edited as free text but stored as one item per line. */
function LinesField({
  id,
  label,
  hint,
  value,
  onChange,
  rows = 4,
}: {
  id: string;
  label: string;
  hint?: string;
  value: string[];
  onChange: (value: string[]) => void;
  rows?: number;
}) {
  const [text, setText] = useState(value.join('\n'));
  return (
    <div>
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        rows={rows}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          onChange(lines(event.target.value));
        }}
      />
      {hint && <span className="field-note">{hint}</span>}
    </div>
  );
}

function issuesFor(issues: LintIssue[], prefix: string) {
  return issues.filter((issue) => issue.path === prefix || issue.path.startsWith(`${prefix}.`));
}

function FieldIssues({ issues }: { issues: LintIssue[] }) {
  if (!issues.length) return null;
  return (
    <ul className="spec-issues">
      {issues.map((issue, index) => (
        <li key={index} className={issue.level}>
          {issue.message}
        </li>
      ))}
    </ul>
  );
}

const OUTCOME_TYPES: Array<{ value: OutcomeType; label: string }> = [
  { value: 'enum', label: 'One of a list' },
  { value: 'boolean', label: 'Yes or no' },
  { value: 'number', label: 'Number' },
  { value: 'date', label: 'Date' },
  { value: 'text', label: 'Free text' },
];

export function SpecEditor({
  value,
  onChange,
  issues = [],
  factsHint,
}: {
  value: AgentSpec;
  onChange: (value: AgentSpec) => void;
  issues?: LintIssue[];
  factsHint?: string;
}) {
  const spec = value;
  const set = (patch: Partial<AgentSpec>) => onChange({ ...spec, ...patch });
  const variableKeys = [...SYSTEM_VARIABLES, ...spec.variables.map((v) => v.key)];

  return (
    <div className="spec-editor">
      <section className="spec-section">
        <h3>Who is calling</h3>
        <p className="muted">Callers trust a named person with a clear role. Describe how they sound, not just adjectives.</p>
        <div className="brief-input-grid">
          <div>
            <label htmlFor="spec-business">Business name</label>
            <input id="spec-business" value={spec.business_name} onChange={(e) => set({ business_name: e.target.value })} />
            <FieldIssues issues={issuesFor(issues, 'business_name')} />
          </div>
          <div>
            <label htmlFor="spec-persona-name">Agent’s spoken name</label>
            <input
              id="spec-persona-name"
              value={spec.persona.name}
              onChange={(e) => set({ persona: { ...spec.persona, name: e.target.value } })}
            />
          </div>
          <div>
            <label htmlFor="spec-persona-gender">Voice persona</label>
            <select
              id="spec-persona-gender"
              value={spec.persona.gender}
              onChange={(e) => set({ persona: { ...spec.persona, gender: e.target.value as 'female' | 'male' } })}
            >
              <option value="female">Female (बोल रही हूँ)</option>
              <option value="male">Male (बोल रहा हूँ)</option>
            </select>
            <span className="field-note">Pick a matching voice under Speech so Hindi verb forms agree.</span>
          </div>
          <div>
            <label htmlFor="spec-persona-role">Role</label>
            <input
              id="spec-persona-role"
              placeholder="an order confirmation executive"
              value={spec.persona.role}
              onChange={(e) => set({ persona: { ...spec.persona, role: e.target.value } })}
            />
          </div>
          <div className="brief-wide">
            <label htmlFor="spec-personality">How they sound</label>
            <textarea
              id="spec-personality"
              rows={2}
              placeholder="Warm and unhurried. Listens fully and reflects back what she heard in a few words."
              value={spec.persona.personality}
              onChange={(e) => set({ persona: { ...spec.persona, personality: e.target.value } })}
            />
          </div>
          <div className="brief-wide">
            <label htmlFor="spec-tone">Tone</label>
            <input
              id="spec-tone"
              placeholder="Friendly and respectful; uses आप and जी."
              value={spec.tone}
              onChange={(e) => set({ tone: e.target.value })}
            />
          </div>
        </div>
      </section>

      <section className="spec-section">
        <h3>The call</h3>
        <p className="muted">One goal per agent. Describe what to achieve, not exact lines; the agent words it naturally.</p>
        <label htmlFor="spec-direction">Who dials</label>
        <select
          id="spec-direction"
          value={spec.direction}
          onChange={(e) => set({ direction: e.target.value as AgentSpec['direction'] })}
        >
          <option value="outbound">The agent calls the customer</option>
          <option value="inbound">Customers call the agent</option>
        </select>
        <label htmlFor="spec-context">Who they are talking to, and why</label>
        <textarea id="spec-context" rows={3} value={spec.context} onChange={(e) => set({ context: e.target.value })} />
        <FieldIssues issues={issuesFor(issues, 'context')} />
        <div className="brief-input-grid">
          <div>
            <label htmlFor="spec-goal">Goal</label>
            <textarea id="spec-goal" rows={2} value={spec.goal} onChange={(e) => set({ goal: e.target.value })} />
            <FieldIssues issues={issuesFor(issues, 'goal')} />
          </div>
          <div>
            <label htmlFor="spec-done">Done when</label>
            <textarea id="spec-done" rows={2} value={spec.done_when} onChange={(e) => set({ done_when: e.target.value })} />
            <FieldIssues issues={issuesFor(issues, 'done_when')} />
          </div>
        </div>
        <LinesField
          id="spec-steps"
          label="Steps (one per line)"
          hint="3 to 6 steps work best. Say what to achieve and what to confirm."
          value={spec.steps}
          onChange={(steps) => set({ steps })}
          rows={5}
        />
        <FieldIssues issues={issuesFor(issues, 'steps')} />
      </section>

      <section className="spec-section">
        <h3>Opening line</h3>
        <p className="muted">
          Introduce {'{{agent_name}}'} from {'{{business_name}}'}, say why you are calling, and ask one question. Calls
          open with the person&rsquo;s first name and a good morning, afternoon or evening in their time. Write Hindi
          words in Devanagari and English words in English, as people actually speak.
        </p>
        <div className="checkbox-row" role="group" aria-label="Languages the agent can speak">
          {(Object.keys(LANGUAGE_LABELS) as LanguageKey[]).map((lang) => (
            <label key={lang} className="checkbox-label">
              <input
                type="checkbox"
                checked={spec.languages.allowed.includes(lang)}
                disabled={lang === spec.languages.start}
                onChange={(e) => {
                  const allowed = e.target.checked
                    ? [...spec.languages.allowed, lang]
                    : spec.languages.allowed.filter((item) => item !== lang);
                  set({ languages: { ...spec.languages, allowed } });
                }}
              />
              {LANGUAGE_LABELS[lang]}
            </label>
          ))}
        </div>
        <span className="field-note">The call starts in the speech language you chose above; the agent switches when the caller does.</span>
        {spec.languages.allowed.map((lang) => (
          <div key={lang}>
            <label htmlFor={`spec-greeting-${lang}`}>Opening in {LANGUAGE_LABELS[lang]}</label>
            <textarea
              id={`spec-greeting-${lang}`}
              rows={2}
              value={spec.greeting[lang] ?? ''}
              onChange={(e) => set({ greeting: { ...spec.greeting, [lang]: e.target.value } })}
            />
            <FieldIssues issues={issuesFor(issues, `greeting.${lang}`)} />
          </div>
        ))}
      </section>

      <section className="spec-section">
        <h3>What the agent knows</h3>
        <label htmlFor="spec-facts">Facts it may share</label>
        <textarea
          id="spec-facts"
          rows={4}
          placeholder={factsHint || 'Prices, timings, policies. The agent never states facts that are not written here.'}
          value={spec.facts}
          onChange={(e) => set({ facts: e.target.value })}
        />
        <FieldIssues issues={issuesFor(issues, 'facts')} />
        <div className="brief-input-grid">
          {(
            [
              ['busy', 'If it’s a bad time', 'Ask when to call back, note it, and close politely.'],
              ['not_interested', 'If they’re not interested', 'Acknowledge once without pushing, thank them and close.'],
              ['wrong_person', 'If it’s the wrong person', 'Apologise and end the call.'],
              ['unknown_question', 'If they ask something you can’t answer', 'Say the team will follow up, and continue.'],
            ] as const
          ).map(([key, label, placeholder]) => (
            <div key={key}>
              <label htmlFor={`spec-unhappy-${key}`}>{label}</label>
              <input
                id={`spec-unhappy-${key}`}
                placeholder={placeholder}
                value={spec.unhappy_paths[key]}
                onChange={(e) => set({ unhappy_paths: { ...spec.unhappy_paths, [key]: e.target.value } })}
              />
            </div>
          ))}
        </div>
        <LinesField
          id="spec-guardrails"
          label="Rules (one per line)"
          hint="Keep it short and positive. Honesty, opt-out and no-markdown rules are always on."
          value={spec.guardrails}
          onChange={(guardrails) => set({ guardrails })}
        />
        <FieldIssues issues={issuesFor(issues, 'guardrails')} />
      </section>

      <section className="spec-section">
        <div className="panel-heading">
          <h3>What to capture</h3>
          <button
            type="button"
            className="btn secondary btn-small"
            onClick={() =>
              set({ outcomes: [...spec.outcomes, { id: `outcome_${spec.outcomes.length + 1}`, label: '', type: 'text' }] })
            }
          >
            Add outcome
          </button>
        </div>
        {spec.outcomes.map((outcome, index) => {
          const update = (patch: Partial<typeof outcome>) =>
            set({ outcomes: spec.outcomes.map((item, i) => (i === index ? { ...item, ...patch } : item)) });
          return (
            <div className="outcome-row" key={index}>
              <input
                aria-label={`Outcome ${index + 1} label`}
                placeholder="Order decision"
                value={outcome.label}
                onChange={(e) => update({ label: e.target.value, id: snakeKey(e.target.value) })}
              />
              <select
                aria-label={`Outcome ${index + 1} type`}
                value={outcome.type}
                onChange={(e) => update({ type: e.target.value as OutcomeType })}
              >
                {OUTCOME_TYPES.map((type) => (
                  <option key={type.value} value={type.value}>
                    {type.label}
                  </option>
                ))}
              </select>
              {outcome.type === 'enum' ? (
                <input
                  aria-label={`Outcome ${index + 1} options`}
                  placeholder="confirmed, cancelled"
                  value={(outcome.options ?? []).join(', ')}
                  onChange={(e) =>
                    update({ options: e.target.value.split(',').map((o) => o.trim()).filter(Boolean) })
                  }
                />
              ) : (
                <span />
              )}
              <label className="checkbox-label">
                <input type="checkbox" checked={Boolean(outcome.confirm)} onChange={(e) => update({ confirm: e.target.checked })} />
                Read back
              </label>
              <button
                type="button"
                className="text-link"
                onClick={() => set({ outcomes: spec.outcomes.filter((_, i) => i !== index) })}
              >
                Remove
              </button>
            </div>
          );
        })}
        <FieldIssues issues={issuesFor(issues, 'outcomes')} />
        {spec.outcomes.length > 0 && (
          <div className="brief-input-grid">
            <div>
              <label htmlFor="spec-success-outcome">A call succeeds when</label>
              <select
                id="spec-success-outcome"
                value={spec.success_rule?.outcome ?? ''}
                onChange={(e) =>
                  set({
                    success_rule: e.target.value
                      ? { outcome: e.target.value, op: spec.success_rule?.op ?? 'is_set', value: spec.success_rule?.value }
                      : undefined,
                  })
                }
              >
                <option value="">Not set</option>
                {spec.outcomes.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label || o.id}
                  </option>
                ))}
              </select>
            </div>
            {spec.success_rule && (
              <div>
                <label htmlFor="spec-success-value">Is</label>
                <input
                  id="spec-success-value"
                  placeholder="any value"
                  value={
                    spec.success_rule.op === 'is_set'
                      ? ''
                      : Array.isArray(spec.success_rule.value)
                        ? spec.success_rule.value.join(', ')
                        : String(spec.success_rule.value ?? '')
                  }
                  onChange={(e) => {
                    const values = e.target.value.split(',').map((v) => v.trim()).filter(Boolean);
                    set({
                      success_rule: {
                        outcome: spec.success_rule!.outcome,
                        op: values.length === 0 ? 'is_set' : values.length === 1 ? 'equals' : 'in',
                        value: values.length === 0 ? undefined : values.length === 1 ? values[0] : values,
                      },
                    });
                  }}
                />
              </div>
            )}
          </div>
        )}
        <FieldIssues issues={issuesFor(issues, 'success_rule')} />
      </section>

      <section className="spec-section">
        <div className="panel-heading">
          <h3>Per-contact details</h3>
          <button
            type="button"
            className="btn secondary btn-small"
            onClick={() => set({ variables: [...spec.variables, { key: '', label: '', required: false }] })}
          >
            Add detail
          </button>
        </div>
        <p className="muted">
          Use these as placeholders anywhere above. Campaign contact columns with the same name fill them in.
        </p>
        <div className="tag-list">
          {variableKeys.map((key) => (
            <code className="var-chip" key={key}>{`{{${key}}}`}</code>
          ))}
        </div>
        {spec.variables.map((variable, index) => {
          const update = (patch: Partial<typeof variable>) =>
            set({ variables: spec.variables.map((item, i) => (i === index ? { ...item, ...patch } : item)) });
          return (
            <div className="outcome-row" key={index}>
              <input
                aria-label={`Detail ${index + 1} label`}
                placeholder="Customer name"
                value={variable.label}
                onChange={(e) =>
                  update({ label: e.target.value, key: variable.key && variable.key !== snakeKey(variable.label) ? variable.key : snakeKey(e.target.value) })
                }
              />
              <input
                aria-label={`Detail ${index + 1} placeholder`}
                value={variable.key}
                onChange={(e) => update({ key: snakeKey(e.target.value) })}
              />
              <input
                aria-label={`Detail ${index + 1} default`}
                placeholder="Default if missing"
                value={variable.default ?? ''}
                onChange={(e) => update({ default: e.target.value || undefined })}
              />
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={Boolean(variable.required)}
                  onChange={(e) => update({ required: e.target.checked })}
                />
                Required
              </label>
              <button
                type="button"
                className="text-link"
                onClick={() => set({ variables: spec.variables.filter((_, i) => i !== index) })}
              >
                Remove
              </button>
            </div>
          );
        })}
        <FieldIssues issues={issuesFor(issues, 'variables')} />
      </section>

      <section className="spec-section">
        <h3>Being an AI</h3>
        <p className="muted">
          The agent never claims to be human. If a caller sincerely asks, it says it is an AI assistant in one natural
          sentence and carries on.
        </p>
        <label className="checkbox-label">
          <input
            type="radio"
            name="spec-disclosure"
            checked={spec.disclosure.mode === 'on_ask'}
            onChange={() => set({ disclosure: { ...spec.disclosure, mode: 'on_ask' } })}
          />
          Answer honestly when asked (recommended)
        </label>
        <label className="checkbox-label">
          <input
            type="radio"
            name="spec-disclosure"
            checked={spec.disclosure.mode === 'upfront'}
            onChange={() => set({ disclosure: { ...spec.disclosure, mode: 'upfront' } })}
          />
          Also say so in the opening line (use for collections and regulated calls)
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={spec.disclosure.recording_notice}
            onChange={(e) => set({ disclosure: { ...spec.disclosure, recording_notice: e.target.checked } })}
          />
          Mention that the call may be recorded
        </label>
      </section>
    </div>
  );
}
