'use client';

import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../../lib/api';
import { SpecEditor } from './spec-editor';
import { SpecPreview, useSpecPreviewState } from './spec-preview';
import { LANGUAGE_LABELS, type AgentSpec, type LanguageKey, type SpecTemplate } from './spec-types';
import { DEFAULT_SPEECH, SpeechFields, type SpeechProfile } from './speech-fields';

import { AgentChat, type AgentBrief } from './agent-chat';
import { AgentFileError, readAgentMarkdown, type LegacyAgentConfiguration } from './agent-markdown';
import { BusinessFields, briefComplete } from './business-fields';

const VOICE_FOR: Record<LanguageKey, Record<'female' | 'male', string>> = {
  'en-US': { female: 'en-US-JennyNeural', male: 'en-US-GuyNeural' },
  'en-CA': { female: 'en-CA-ClaraNeural', male: 'en-CA-LiamNeural' },
  'en-IN': { female: 'simran_en_customer', male: 'sunny_en_social' },
  'hi-IN': { female: 'aparna_hi_customer', male: 'shubh_hi_customer' },
  'hinglish-IN': { female: 'simran_enhi_customer', male: 'shubh_enhi_banking' },
  'gu-IN': { female: 'pooja_gu_customer', male: 'bhavik_gu_conversation' },
};

/** Premium speech that matches the spec's starting language and persona. */
export function speechForSpec(spec: AgentSpec, current: SpeechProfile): SpeechProfile {
  if (current.stack !== 'workspace') return current;
  if (spec.languages.start === 'en-US' || spec.languages.start === 'en-CA') return { ...current, stack: 'azure', language: spec.languages.start, voice: VOICE_FOR[spec.languages.start][spec.persona.gender] };
  return {
    ...current,
    language: spec.languages.start,
    voice: VOICE_FOR[spec.languages.start][spec.persona.gender],
    pace: 0.92,
  };
}

/** Keep the spec's starting language in step with the chosen speech language. */
export function withStartLanguage(spec: AgentSpec, language: string): AgentSpec {
  const start = language as LanguageKey;
  const allowed = spec.languages.allowed.includes(start) ? spec.languages.allowed : [start, ...spec.languages.allowed];
  return { ...spec, languages: { start, allowed } };
}

export function AgentStarter() {
  const [templates, setTemplates] = useState<SpecTemplate[]>([]);
  const [spec, setSpec] = useState<AgentSpec | null>(null);
  const [legacy, setLegacy] = useState<LegacyAgentConfiguration | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [factsHint, setFactsHint] = useState('');
  const [followUps, setFollowUps] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [speech, setSpeech] = useState<SpeechProfile>({ ...DEFAULT_SPEECH });
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [details, setDetails] = useState<string[]>([]);
  const [draftNotice, setDraftNotice] = useState('');
  const feedbackRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const reviewing = Boolean(spec || legacy);
  const review = useSpecPreviewState(spec);
  const preview = review.preview;
  useEffect(() => {
    if (!message) return;
    feedbackRef.current?.focus({ preventScroll: true });
    feedbackRef.current?.scrollIntoView({ block: 'center', behavior: 'instant' });
  }, [message]);
  useEffect(() => {
    if (!reviewing) return;
    headingRef.current?.focus({ preventScroll: true });
    headingRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, [reviewing]);

  useEffect(() => {
    let active = true;
    api<{ templates: SpecTemplate[] }>('/api/v1/agent-templates')
      .then((result) => { if (active) setTemplates(result.templates); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  function open(next: AgentSpec | null, title: string, hint = '', importedSpeech?: SpeechProfile) {
    setSpec(next);
    setLegacy(null);
    setEditorKey((key) => key + 1);
    setFactsHint(hint);
    setSpeech(importedSpeech ?? (next ? speechForSpec(next, DEFAULT_SPEECH) : DEFAULT_SPEECH));
    setName(title);
    setMessage('');
    setDetails([]);
    setFollowUps([]);
    setDraftNotice('');
  }

  function showError(error: unknown, fallback: string) {
    setMessage(error instanceof Error && error.name === 'TimeoutError'
      ? fallback
      : error instanceof Error && error.name !== 'TypeError' ? error.message : fallback);
    setDetails(error instanceof ApiError || error instanceof AgentFileError ? error.details : []);
  }

  async function upload(file: File) {
    if (busy) return;
    setBusy('upload');
    setMessage('');
    setDetails([]);
    try {
      const configuration = await readAgentMarkdown(file);
      if ('spec' in configuration) {
        const template = templates.find((item) => item.key === configuration.spec.use_case);
        open(configuration.spec, configuration.name, template?.factsHint, configuration.speech);
      } else {
        open(null, configuration.name, '', configuration.speech);
        setLegacy(configuration);
      }
    } catch (error) {
      showError(error, 'The agent Markdown file could not be read.');
    } finally {
      setBusy('');
    }
  }

  async function draft(brief: AgentBrief) {
    if (busy) return;
    setBusy('draft');
    setMessage('');
    setDetails([]);
    try {
      const result = await api<{ spec: AgentSpec; followUps: string[]; generated: boolean }>(
        '/api/v1/agents/generate', {
          method: 'POST',
          signal: AbortSignal.timeout(65000),
          body: JSON.stringify({
            description: `${brief.description}\nAudience: ${brief.audience}`,
            businessName: brief.businessName,
            businessText: brief.facts,
            languages: brief.languages,
            startLanguage: brief.languages[0],
          }),
        },
      );
      const template = templates.find((item) => item.key === result.spec.use_case);
      open(result.spec, `${brief.businessName} assistant`, template?.factsHint);
      setFollowUps(result.followUps);
      if (!result.generated) setDraftNotice('We prepared a template-based draft from your answers. Review and customise the details before creating it.');
    } catch (error) {
      showError(error, 'Your draft could not be prepared. Your answers are still here; check your connection and try again.');
    } finally {
      setBusy('');
    }
  }

  async function create() {
    if ((!spec && !legacy) || busy) return;
    setMessage('');
    setDetails([]);
    if (!name.trim()) { setMessage('Enter an agent name before creating your agent.'); return; }
    if (legacy && (!briefComplete(legacy.business) || !legacy.identity.trim())) {
      setMessage('Complete the spoken name and business brief before creating your agent.');
      return;
    }
    const errors = preview?.lint.filter((issue) => issue.level === 'error') ?? [];
    if (errors.length) {
      setMessage('Review the highlighted details before creating your agent.');
      setDetails(errors.map((issue) => `${issue.path}: ${issue.message}`));
      return;
    }
    setBusy('create');
    try {
      const result = await api<{ id: string }>('/api/v1/agents', {
        method: 'POST',
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ ...(spec ? { spec } : legacy), name: name.trim(), speech }),
      });
      if (!result.id) throw new Error('The server did not confirm creation. Check your agent list before retrying.');
      window.location.href = `/app/agents/${encodeURIComponent(result.id)}`;
    } catch (error) {
      showError(error, 'Could not confirm creation. Your draft is preserved. Check your connection and agent list before retrying.');
      setBusy('');
    }
  }

  const errors = preview?.lint.filter((issue) => issue.level === 'error') ?? [];
  const feedback = message && <div ref={feedbackRef} className="notice" role="alert" tabIndex={-1}>
    <strong>{message}</strong>
    {details.length > 0 && <ul>{details.map((detail, index) => <li key={index}>{detail}</li>)}</ul>}
  </div>;
  return (
    <>
      <div hidden={reviewing}>
        <AgentChat busy={busy === 'draft'} templates={templates} onDraft={(brief) => void draft(brief)}
          onTemplate={(template) => {
            if (!busy) open(template.spec, template.title, template.factsHint);
          }}
          upload={<>
            <input ref={uploadRef} type="file" accept=".md,.markdown,.txt,.json,text/markdown,text/plain,application/json" aria-label="Agent Markdown file" hidden
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void upload(file);
              }} />
            <button type="button" className="btn secondary btn-small" disabled={Boolean(busy)}
              onClick={() => uploadRef.current?.click()}>
              {busy === 'upload' ? 'Reading Markdown…' : 'Upload Markdown'}
            </button>
          </>} />
        {!reviewing && feedback}
      </div>
      {reviewing && <div className={spec ? 'spec-layout' : undefined}>
        <form className={spec ? 'card' : 'card setup-form'} noValidate onSubmit={(event) => { event.preventDefault(); void create(); }} aria-busy={busy === 'create'}>
          <div className="panel-heading">
            <div><h2 ref={headingRef} tabIndex={-1}>Review your agent</h2><p className="muted">Everything below is editable. Creating saves a draft; it does not start calls.</p></div>
            <button type="button" className="text-link" disabled={Boolean(busy)} onClick={() => { setSpec(null); setLegacy(null); setMessage(''); setDetails([]); }}>Back to conversation</button>
          </div>
          {feedback}
          {draftNotice && <p className="notice" role="status">{draftNotice}</p>}
          {spec && <dl className="agent-review-summary">
            <div><dt>Business</dt><dd>{spec.business_name}</dd></div>
            <div><dt>Agent</dt><dd>{spec.persona.name} · {spec.persona.role}</dd></div>
            <div><dt>Goal</dt><dd>{spec.goal}</dd></div>
            <div><dt>Starting language</dt><dd>{LANGUAGE_LABELS[spec.languages.start]}</dd></div>
          </dl>}
          {followUps.length > 0 && <details open><summary>Answer these for a more natural agent</summary><ul>{followUps.map((question) => <li key={question}>{question}</li>)}</ul><p className="muted">Add these in the editable instructions and facts below.</p></details>}
          <fieldset disabled={Boolean(busy)} className="agent-review-fields">
            <label htmlFor="agent-name">Agent name</label>
            <input id="agent-name" maxLength={160} value={name} onChange={(event) => setName(event.target.value)} required />
            <SpeechFields value={speech} onChange={(value) => {
              setSpeech(value);
              setSpec((current) => current ? withStartLanguage(current, value.language) : current);
            }} />
            {spec && <SpecEditor key={editorKey} value={spec} onChange={setSpec} issues={preview?.lint} factsHint={factsHint} />}
            {legacy && <>
              <label htmlFor="imported-agent-identity">Spoken name</label>
              <input id="imported-agent-identity" required value={legacy.identity}
                onChange={(event) => setLegacy({ ...legacy, identity: event.target.value })} />
              <BusinessFields value={legacy.business} custom={legacy.templateKey === 'open_conversation'}
                onChange={(business) => setLegacy({ ...legacy, business })} />
            </>}
          </fieldset>
          <div className="agent-create-action">
            {review.pending && <p className="muted" role="status">Checking your latest changes… You can still submit; the server checks the draft too.</p>}
            {review.error && <div className="notice" role="status"><p>{review.error}</p><button type="button" className="text-link" onClick={review.retry}>Retry preview</button></div>}
            {errors.length > 0 && <div className="notice" role="alert"><strong>Fix these details to continue:</strong><ul>{errors.map((issue, index) => <li key={index}>{issue.path}: {issue.message}</li>)}</ul></div>}
            {!name.trim() && <p className="field-note">Enter an agent name above to continue.</p>}
            <button className="btn" type="submit" disabled={Boolean(busy)}>{busy === 'create' ? 'Creating your agent…' : 'Create agent'}</button>
            <p className="field-note">Your agent will be saved as a draft for testing and publishing.</p>
          </div>
        </form>
        {spec && <aside className="card spec-preview-card">
          {review.error ? <p className="notice" role="status">Preview unavailable. Your draft is still editable.</p> : <SpecPreview preview={preview} />}
        </aside>}
      </div>}
    </>
  );
}
