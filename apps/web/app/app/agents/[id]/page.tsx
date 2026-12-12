'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { api } from '../../../../lib/api';
import { useApi } from '../../../../lib/use-api';
import { BusinessFields, EMPTY_BRIEF, briefComplete, type BusinessBrief } from '../business-fields';
import { SpeechFields, DEFAULT_SPEECH, loadSpeechOptions } from '../speech-fields';
import { SpecEditor } from '../spec-editor';
import { SpecPreview, useSpecPreview } from '../spec-preview';
import { withStartLanguage } from '../agent-starter';
import { downloadAgentMarkdown } from '../agent-markdown';
import { SimulationCard } from '../simulation-card';
import type { AgentSpec, LintIssue } from '../spec-types';
import { PageSkeleton } from '../../../components/skeleton';

export default function AgentEditor() {
  const { id } = useParams<{ id: string }>();
  const [turns, setTurns] = useState('');
  const [sandbox, setSandbox] = useState<any>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const [business, setBusiness] = useState<BusinessBrief>({ ...EMPTY_BRIEF });
  const [identity, setIdentity] = useState('');
  const [name, setName] = useState('');
  const [speech, setSpeech] = useState({ ...DEFAULT_SPEECH });
  const [dirty, setDirty] = useState(false);
  const [spec, setSpec] = useState<AgentSpec | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const preview = useSpecPreview(spec);
  // Cached across visits; a refresh reseeds the form only while it has no unsaved edits.
  const agentQuery = useApi<any>(`/api/v1/agents/${id}`, { revalidateOnFocus: false });
  const data = agentQuery.data ?? null;
  function seed(detail: any) {
    setName(detail.agent.name);
    setSpeech({ ...DEFAULT_SPEECH, ...detail.agent.currentDraftJson?.speech });
    setBusiness({
      ...EMPTY_BRIEF,
      useCase:
        detail.agent.templateKey === 'open_conversation' ? 'custom' : detail.agent.templateKey,
      ...detail.agent.currentDraftJson?.business,
    });
    setIdentity(detail.agent.currentDraftJson?.identity ?? detail.agent.name);
    setSpec(detail.agent.currentDraftJson?.spec ?? null);
    setEditorKey((key) => key + 1);
    setDirty(false);
  }
  async function load() {
    const detail = await agentQuery.mutate();
    if (detail) seed(detail);
  }
  useEffect(() => {
    // Voices load alongside the agent rather than after the form renders; the form handles failure.
    loadSpeechOptions().catch(() => undefined);
  }, []);
  useEffect(() => {
    if (agentQuery.data && !dirty) seed(agentQuery.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentQuery.data]);
  if (!data)
    return (
      <PageSkeleton
        title="Agent"
        message={message || (agentQuery.error ? 'The agent could not be loaded.' : '')}
      />
    );
  const draft = data.agent.currentDraftJson ?? {};
  const specErrors: LintIssue[] = preview?.lint.filter((issue) => issue.level === 'error') ?? [];
  const canSave = spec ? Boolean(name.trim()) : briefComplete(business) && Boolean(identity.trim()) && Boolean(name.trim());

  async function upgrade() {
    setBusy('upgrade');
    try {
      const result = await api<{ spec: AgentSpec }>(`/api/v1/agents/${id}/upgrade-spec`, { method: 'POST', body: '{}' });
      setSpec(result.spec);
      setEditorKey((key) => key + 1);
      setDirty(true);
      setMessage('Your brief was converted. Review each section, then save to switch this agent to the new editor.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not convert this agent.');
    } finally {
      setBusy('');
    }
  }

  async function saveDraft(event: React.FormEvent) {
    event.preventDefault();
    setBusy('save');
    try {
      await api(`/api/v1/agents/${id}/draft`, {
        method: 'PATCH',
        body: JSON.stringify(spec ? { name, spec, speech } : { name, identity, business, speech }),
      });
      await load();
      setMessage('Agent configuration saved. Publish a new version to use it in campaigns.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save draft.');
    } finally {
      setBusy('');
    }
  }
  async function validate() {
    setBusy('validate');
    try {
      const result = await api<any>(`/api/v1/agents/${id}/validate`, {
        method: 'POST',
        body: '{}',
      });
      setMessage(
        result.ok
          ? 'Agent is ready to publish.'
          : `Fix: ${result.errors.join(', ').replaceAll('_', ' ')}`,
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Validation failed.');
    } finally {
      setBusy('');
    }
  }
  async function publish() {
    setBusy('publish');
    try {
      const result = await api<any>(`/api/v1/agents/${id}/validate`, {
        method: 'POST',
        body: '{}',
      });
      if (!result.ok) throw new Error(result.errors.join(', ').replaceAll('_', ' '));
      await api(`/api/v1/agents/${id}/publish`, { method: 'POST', body: '{}' });
      await load();
      setMessage('Agent version published with this business brief.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not publish agent.');
    } finally {
      setBusy('');
    }
  }
  async function test() {
    setBusy('test');
    setSandbox(null);
    try {
      setSandbox(
        await api('/api/v1/agents/' + id + '/test-sessions', {
          method: 'POST',
          body: JSON.stringify({ turns: turns.split('\n').filter(Boolean) }),
        }),
      );
      setMessage('Rehearsal complete.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Rehearsal failed.');
    } finally {
      setBusy('');
    }
  }

  return (
    <div>
      <Link className="back-link" href="/app/agents">
        ← Agents
      </Link>
      <div className="page-title-row">
        <div>
          <h1>{data.agent.name}</h1>
          <p>
            <span className="pill">{String(data.agent.status).toLowerCase()}</span>{' '}
            <span className="muted">
              {data.agent.templateKey === 'open_conversation'
                ? 'Custom agent'
                : data.agent.templateKey.replaceAll('_', ' ')}
              , {data.versions.length} published version{data.versions.length === 1 ? '' : 's'}
            </span>
          </p>
        </div>
        <div className="action-row">
          <button
            type="button"
            className="btn secondary"
            title="Download saved configuration as Markdown"
            onClick={() => {
              const configuration = {
                name: data.agent.name,
                speech: { ...DEFAULT_SPEECH, ...draft.speech },
              };
              downloadAgentMarkdown(draft.spec ? { ...configuration, spec: draft.spec } : {
                ...configuration,
                templateKey: data.agent.templateKey,
                identity: draft.identity ?? data.agent.name,
                business: draft.business,
              });
            }}
          >
            Export agent
          </button>
          <button className="btn secondary" disabled={Boolean(busy) || dirty} onClick={validate}>
            Validate
          </button>
          <button
            className="btn"
            disabled={Boolean(busy) || dirty || (spec ? specErrors.length > 0 : !briefComplete(business))}
            onClick={publish}
          >
            {busy === 'publish' ? 'Publishing…' : 'Publish version'}
          </button>
        </div>
      </div>
      {message && <p className="notice">{message}</p>}
      {dirty && <p className="field-note">Save your changes before testing or publishing.</p>}
      <div className={spec ? 'spec-layout' : undefined}>
      <form className={spec ? 'card' : 'card setup-form'} onSubmit={saveDraft}>
        <h2>Agent setup</h2>
        {!spec && (
          <p className="notice">
            A new editor builds a stronger agent: a named persona, an opening line per language, natural steps and
            honest AI answers.{' '}
            <button type="button" className="text-link" disabled={Boolean(busy)} onClick={() => void upgrade()}>
              Switch to the new editor
            </button>
          </p>
        )}
        <label htmlFor="edit-agent-name">Agent name</label>
        <input
          id="edit-agent-name"
          required
          maxLength={160}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setDirty(true);
          }}
        />
        {spec ? (
          <>
            <SpeechFields
              value={speech}
              onChange={(value) => {
                setSpeech(value);
                setSpec((current) => (current ? withStartLanguage(current, value.language) : current));
                setDirty(true);
              }}
            />
            <SpecEditor
              key={editorKey}
              value={spec}
              issues={preview?.lint}
              onChange={(value) => {
                setSpec(value);
                setDirty(true);
              }}
            />
          </>
        ) : (
          <>
            <label htmlFor="agent-identity">Spoken name</label>
            <input
              id="agent-identity"
              required
              value={identity}
              onChange={(event) => {
                setIdentity(event.target.value);
                setDirty(true);
              }}
            />
            <BusinessFields
              value={business}
              custom={data.agent.templateKey === 'open_conversation'}
              onChange={(value) => {
                setBusiness(value);
                setDirty(true);
              }}
            />
            <SpeechFields
              value={speech}
              onChange={(value) => {
                setSpeech(value);
                setDirty(true);
              }}
            />
          </>
        )}
        <div className="action-row" style={{ marginTop: 20 }}>
          <button className="btn" type="submit" disabled={Boolean(busy) || !canSave}>
            {busy === 'save' ? 'Saving…' : 'Save agent setup'}
          </button>
          <Link className="text-link" href="/playground">
            Test voice in playground
          </Link>
        </div>
      </form>
      {spec && (
        <aside className="card spec-preview-card">
          <SpecPreview preview={preview} />
        </aside>
      )}
      </div>
      <div className="grid editor-grid" style={{ marginTop: 20 }}>
        <section className="card">
          <h3>Languages</h3>
          <p className="muted">English, Hindi, and Hinglish are supported. Gujarati is in beta.</p>
          <div className="tag-list">
            {(data.profiles as any[]).map((profile) => (
              <span className="pill" key={profile.id}>
                {profile.profileKey}, {profile.profileKey === 'gu-IN' ? 'beta' : 'live'}
              </span>
            ))}
          </div>
        </section>
        <section className="card goal-card">
          <div className="panel-heading">
            <h3>Answers to capture</h3>
            <span className="muted">{draft.goal?.fields?.length ?? 0} fields</span>
          </div>
          <div className="goal-list">
            {(draft.goal?.fields ?? []).map((field: any) => (
              <div className="goal-row" key={field.id}>
                <div>
                  <strong>{field.label}</strong>
                </div>
                <span>{field.type === 'free_text' ? 'text' : field.type.replaceAll('_', ' ')}</span>
                <span>{field.required ? 'required' : 'optional'}</span>
              </div>
            ))}
          </div>
        </section>
        <section className="card">
          <h3>Being an AI</h3>
          {draft.spec ? (
            <>
              <p>
                {draft.spec.disclosure?.mode === 'upfront'
                  ? 'The opening line says the agent is an AI assistant.'
                  : 'The agent introduces itself by name and answers honestly if asked whether it is an AI.'}
              </p>
              <span className="pill">never claims to be human</span>
            </>
          ) : (
            <>
              <p>AI disclosure is required for this call path and cannot be disabled.</p>
              <span className="pill">locked on</span>
            </>
          )}
        </section>
        {draft.spec && <SimulationCard agentId={id} disabled={Boolean(busy) || dirty} />}
        <section className="card rehearsal-card">
          <div className="panel-heading">
            <div>
              <h3>Typed rehearsal</h3>
              <p className="muted">Enter one caller response per line to try the conversation.</p>
            </div>
          </div>
          <label htmlFor="rehearsal-turns">Caller turns</label>
          <textarea
            id="rehearsal-turns"
            rows={6}
            placeholder="Enter the responses you want to test, one per line."
            value={turns}
            onChange={(e) => setTurns(e.target.value)}
          />
          <button
            className="btn secondary"
            style={{ marginTop: 14 }}
            disabled={Boolean(busy) || dirty || !turns.trim()}
            onClick={test}
          >
            {busy === 'test' ? 'Running…' : 'Run rehearsal'}
          </button>
          {sandbox?.transcript?.length > 0 && (
            <div className="transcript-list">
              {!sandbox.llm && (
                <p className="notice">
                  No live model replied. This rehearsal used fallback responses.
                </p>
              )}
              {sandbox.transcript.map((turn: any, index: number) => (
                <div className="transcript-row" key={index}>
                  <span>{turn.speaker}</span>
                  <p>{turn.text}</p>
                  {turn.action && <span className="pill">{turn.action}</span>}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
