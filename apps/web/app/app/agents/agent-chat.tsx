'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { LANGUAGE_LABELS, type LanguageKey, type SpecTemplate } from './spec-types';

export type AgentBrief = {
  description: string;
  businessName: string;
  audience: string;
  languages: LanguageKey[];
  facts: string;
};

const QUESTIONS = [
  { label: 'Agent purpose', question: 'What would you like your agent to do?', hint: 'For example: call new leads, understand what they need, and book a demo with our team. Say what a successful call looks like.', min: 15, max: 2000 },
  { label: 'Business name', question: 'What is your business called?', hint: 'The agent will use this name when introducing itself.', min: 2, max: 160 },
  { label: 'Audience', question: 'Who will the agent speak with, and why are they being contacted?', hint: 'For example: shop owners who filled in the enquiry form on our website this week. Say whether they already know you.', min: 10, max: 1500 },
  { label: 'Languages', question: 'Which languages should your agent speak?', hint: 'Choose the starting language first. You can add more languages below.', min: 0, max: 0 },
  { label: 'Business facts', question: 'What should the agent know before making a call?', hint: 'What you offer and its main benefits, approved prices, timings and policies, and how you answer common objections. You can skip this and add them during review.', min: 0, max: 6000 },
];

export function AgentChat({ busy, templates, onDraft, onTemplate, upload }: {
  busy: boolean;
  templates: SpecTemplate[];
  onDraft: (brief: AgentBrief) => void;
  onTemplate: (template: SpecTemplate) => void;
  upload: ReactNode;
}) {
  const [answers, setAnswers] = useState(['', '', '', '', '']);
  const [languages, setLanguages] = useState<LanguageKey[]>(['hinglish-IN', 'hi-IN', 'en-IN']);
  const [step, setStep] = useState(0);
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const languageInput = useRef<HTMLSelectElement>(null);
  const question = QUESTIONS[step];
  useEffect(() => {
    if (step === 3) languageInput.current?.focus();
    else input.current?.focus();
  }, [step]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (step !== 3 && answers[step].trim().length < question.min) {
      setError(`Please add a little more detail (at least ${question.min} characters).`);
      return;
    }
    setError('');
    if (step < QUESTIONS.length - 1) setStep(step + 1);
    else onDraft({ description: answers[0].trim(), businessName: answers[1].trim(), audience: answers[2].trim(), languages, facts: answers[4].trim() });
  }

  return (
    <section className="card agent-chat" aria-label="Agent setup conversation" aria-busy={busy}>
      <div className="panel-heading">
        <div><h2>Let’s build your agent</h2><p className="muted">A few questions, then a draft you can edit.</p></div>
        <div className="action-row">
          {upload}
          <span className="pill">{step + 1} of {QUESTIONS.length}</span>
        </div>
      </div>
      <ol className="agent-chat-history" aria-label="Your answers">
        {QUESTIONS.slice(0, step).map((item, index) => (
          <li key={item.label}>
            <p className="agent-chat-question">{item.question}</p>
            <div className="agent-chat-answer">
              <span>{index === 3 ? languages.map((language) => LANGUAGE_LABELS[language]).join(', ') : answers[index] || 'I’ll add this during review.'}</span>
              <button type="button" className="text-link" disabled={busy} aria-label={`Edit ${item.label.toLowerCase()} answer`}
                onClick={() => { setStep(index); setError(''); }}>Edit</button>
            </div>
          </li>
        ))}
      </ol>
      <form onSubmit={submit} className="agent-chat-composer" noValidate>
        <fieldset disabled={busy}>
          <legend>{question.question}</legend>
          <p id="agent-answer-hint" className="muted">{question.hint}</p>
          {step === 3 ? (
            <>
              <label htmlFor="chat-start-language">Starting language</label>
              <select ref={languageInput} id="chat-start-language" value={languages[0]} onChange={(event) => {
                const first = event.target.value as LanguageKey;
                setLanguages([first, ...languages.filter((language) => language !== first)]);
              }}>
                {Object.entries(LANGUAGE_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
              <div className="checkbox-row" role="group" aria-label="Additional languages">
                {(Object.keys(LANGUAGE_LABELS) as LanguageKey[]).filter((language) => language !== languages[0]).map((language) => (
                  <label className="checkbox-label" key={language}>
                    <input type="checkbox" checked={languages.includes(language)} onChange={(event) =>
                      setLanguages(event.target.checked ? [...languages, language] : languages.filter((item) => item !== language))} />
                    {LANGUAGE_LABELS[language]}
                  </label>
                ))}
              </div>
            </>
          ) : (
            <>
              <label className="sr-only" htmlFor="agent-chat-answer">{question.label}</label>
              <textarea ref={input} id="agent-chat-answer" rows={step === 1 ? 2 : 4} value={answers[step]}
                maxLength={question.max} aria-describedby="agent-answer-hint" aria-invalid={Boolean(error)}
                onChange={(event) => { setAnswers(answers.map((answer, index) => index === step ? event.target.value : answer)); setError(''); }} />
            </>
          )}
          {error && <p className="notice" role="alert">{error}</p>}
          <div className="agent-chat-actions">
            {step > 0 && <button type="button" className="btn secondary" onClick={() => { setStep(step - 1); setError(''); }}>Back</button>}
            <button className="btn" type="submit">{busy ? 'Preparing your draft…' : step === 4 ? 'Review my agent' : 'Continue'}</button>
          </div>
        </fieldset>
      </form>
      {busy && <p className="notice" role="status">Preparing your agent’s opening, instructions and outcomes. This can take up to a minute.</p>}
      {step === 0 && templates.length > 0 && <details className="agent-chat-templates">
        <summary>Prefer a starting template?</summary>
        <div className="template-grid">{templates.map((template) => <button type="button" className="template-card" disabled={busy} key={template.key} onClick={() => onTemplate(template)}>
          <strong>{template.title}</strong><span className="muted">{template.summary}</span>
        </button>)}</div>
      </details>}
    </section>
  );
}
