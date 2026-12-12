'use client';

import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { MarketingFooter, MarketingHeader } from '../components/marketing-shell';
import { BrowserVoiceSession } from './browser-voice-session';

type Agent = {
  id: string;
  name: string;
  status: string;
  templateKey?: string | null;
  speech?: { stack: string; language: string; voice: string; pace: number };
};
type TranscriptTurn = { speaker: string; text: string; action?: string; llm?: boolean };
type Rehearsal = { transcript: TranscriptTurn[]; llm: boolean };
type PlaygroundVoice = 'rehan' | 'simran';

const PLAYGROUND_VOICES: Array<{ id: PlaygroundVoice; label: string }> = [
  { id: 'rehan', label: 'Rehan' },
  { id: 'simran', label: 'Simran' },
];

const DEFAULT_TURNS = '';

export default function PlaygroundPage() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentId, setAgentId] = useState('');
  const [languageProfile, setLanguageProfile] = useState('hinglish-IN');
  const [turns, setTurns] = useState(DEFAULT_TURNS);
  const [rehearsal, setRehearsal] = useState<Rehearsal | null>(null);
  const [message, setMessage] = useState('Loading the open conversation agent…');
  const [busy, setBusy] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const [voicePath, setVoicePath] = useState<'cascaded' | 'livekit'>('cascaded');
  const [voice, setVoice] = useState<PlaygroundVoice>('rehan');
  const [livekitConfigured, setLivekitConfigured] = useState(false);

  useEffect(() => {
    api<{
      agents: Agent[];
      defaultPath?: 'cascaded' | 'livekit';
      defaultVoice?: PlaygroundVoice;
      paths?: Array<{ id: string; available?: boolean }>;
    }>('/api/v1/playground/catalog')
      .then((result) => {
        setAgents(result.agents);
        setVoicePath(result.defaultPath === 'livekit' ? 'livekit' : 'cascaded');
        setVoice(result.defaultVoice === 'simran' ? 'simran' : 'rehan');
        setLivekitConfigured(
          Boolean(result.paths?.find((path) => path.id === 'livekit')?.available),
        );
        const preferred =
          result.agents.find((agent) => agent.templateKey === 'open_conversation') ??
          result.agents[0];
        setAgentId(preferred?.id ?? '');
        setMessage(
          result.agents.length
            ? preferred?.templateKey === 'open_conversation'
              ? 'Try a voice conversation, or choose your own agent.'
              : 'This agent follows its saved call brief and questions.'
            : 'The public Open conversation agent could not be loaded.',
        );
      })
      .catch(() => {
        setMessage('The playground catalog could not be loaded. Refresh to try again.');
      });
  }, []);

  async function runRehearsal() {
    if (!agentId || !turns.trim()) return;
    setBusy(true);
    setRehearsal(null);
    setMessage('Running the rehearsal…');
    try {
      const result = await api<Rehearsal>('/api/v1/playground/rehearsals', {
        method: 'POST',
        body: JSON.stringify({
          agentId,
          languageProfile:
            agents.find((agent) => agent.id === agentId)?.speech?.language ?? languageProfile,
          turns: turns
            .split('\n')
            .map((turn) => turn.trim())
            .filter(Boolean),
        }),
      });
      setRehearsal(result);
      setMessage('Rehearsal complete. Review the conversation below.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The rehearsal could not be completed.');
    } finally {
      setBusy(false);
    }
  }

  const selectedAgent = agents.find((agent) => agent.id === agentId);
  const freeSpeech = selectedAgent?.speech && selectedAgent.speech.stack !== 'workspace' ? selectedAgent.speech : null;
  const selectedVoice = PLAYGROUND_VOICES.find((item) => item.id === voice)?.label ?? 'Rehan';
  const freeVoiceLabel = freeSpeech?.voice.replace(/^[a-z]{2}-[A-Z]{2}-/, '').replace('Neural', '');
  const agentTypeLabel = (agent: Agent) =>
    agent.templateKey === 'open_conversation'
      ? 'Custom agent'
      : (agent.templateKey ?? agent.status).replaceAll('_', ' ');

  return (
    <div className="marketing-root">
      <MarketingHeader />
      <main className="playground-page">
        <section className="container playground-intro">
          <div>
            <h1>Speak with your agent in the browser.</h1>
            <p>Try a voice conversation with your microphone, or rehearse with typed responses.</p>
          </div>
          <div className="playground-note">
            No phone number is needed. Sign in to test agents from your workspace.
          </div>
        </section>

        <section className="container playground-workbench">
          <div className="rehearsal-panel">
            <div className="rehearsal-status">
              <span className="pill">{voiceActive ? 'live' : busy ? 'running' : 'ready'}</span>
              <span>
                {selectedAgent
                  ? `${selectedAgent.name} · ${agentTypeLabel(selectedAgent)}`
                  : 'No agent selected'}
              </span>
              <span>{freeSpeech?.language ?? languageProfile}</span>
              <span>
                {freeSpeech
                  ? `${freeVoiceLabel} · ${freeSpeech.pace}× · ${freeSpeech.stack === 'azure' ? 'Azure voice' : 'Free speech'}`
                  : selectedVoice}
              </span>
            </div>

            <div className="rehearsal-form">
              <label htmlFor="playground-agent">Agent</label>
              <select
                id="playground-agent"
                value={agentId}
                onChange={(event) => {
                  const next = event.target.value;
                  if (next === 'create_custom') {
                    window.location.href = '/app/agents?type=custom';
                    return;
                  }
                  setAgentId(next);
                  setMessage('This agent follows its saved call brief and questions.');
                }}
                disabled={busy || voiceActive || agents.length === 0}
              >
                {agents.length === 0 && <option value="">No agents available</option>}
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name} ({agentTypeLabel(agent)})
                  </option>
                ))}
                <option value="create_custom">Create customised agent</option>
              </select>

              <label htmlFor="playground-voice">Voice</label>
              <select
                id="playground-voice"
                value={freeSpeech ? freeSpeech.voice : voice}
                onChange={(event) => setVoice(event.target.value === 'simran' ? 'simran' : 'rehan')}
                disabled={busy || voiceActive || Boolean(freeSpeech)}
              >
                {freeSpeech && <option value={freeSpeech.voice}>{freeVoiceLabel}</option>}
                {!freeSpeech &&
                  PLAYGROUND_VOICES.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
              </select>

              <label htmlFor="playground-voice-path">Connection</label>
              <select
                id="playground-voice-path"
                value={freeSpeech ? 'cascaded' : voicePath}
                onChange={(event) => {
                  const next = event.target.value === 'livekit' ? 'livekit' : 'cascaded';
                  setVoicePath(next);
                  setMessage(
                    next === 'livekit'
                      ? 'Live voice connection selected.'
                      : 'Standard voice connection selected.',
                  );
                }}
                disabled={busy || voiceActive || Boolean(freeSpeech)}
              >
                <option value="cascaded">Standard voice</option>
                <option value="livekit" disabled={!livekitConfigured}>
                  Live voice{!livekitConfigured ? ' (unavailable)' : ''}
                </option>
              </select>

              <label htmlFor="playground-language">Language profile</label>
              <select
                id="playground-language"
                value={freeSpeech?.language ?? languageProfile}
                onChange={(event) => setLanguageProfile(event.target.value)}
                disabled={busy || voiceActive || Boolean(freeSpeech)}
              >
                <option value="hinglish-IN">Hinglish</option>
                <option value="hi-IN">Hindi</option>
                {freeSpeech && <option value="en-US">English (US)</option>}
                {freeSpeech && <option value="en-CA">English (Canada)</option>}
                <option value="en-IN">English (India)</option>
                <option value="gu-IN">Gujarati beta</option>
              </select>

              {freeSpeech && (
                <p className="field-note">
                  This agent uses its saved voice settings.{' '}
                  <a href={`/app/agents/${agentId}`}>Edit agent configuration</a>
                </p>
              )}
              <BrowserVoiceSession
                agentId={agentId}
                languageProfile={freeSpeech?.language ?? languageProfile}
                voicePath={freeSpeech ? 'cascaded' : voicePath}
                voice={voice}
                publicPlayground
                disabled={busy || !agentId}
                onActiveChange={setVoiceActive}
                onReset={() => setRehearsal({ transcript: [], llm: true })}
                onTurn={(turn) =>
                  setRehearsal((current) => ({
                    transcript: [...(current?.transcript ?? []), turn],
                    llm: true,
                  }))
                }
                onMessage={setMessage}
              />

              <details className="typed-rehearsal">
                <summary>Use typed rehearsal</summary>
                <div>
                  <label htmlFor="playground-turns">Caller turns</label>
                  <textarea
                    id="playground-turns"
                    rows={7}
                    placeholder="Enter the caller responses you want to test, one per line."
                    value={turns}
                    onChange={(event) => setTurns(event.target.value)}
                    disabled={busy || voiceActive}
                  />
                  <span className="field-note">Enter one caller turn per line.</span>
                  <button
                    className="btn secondary"
                    type="button"
                    onClick={runRehearsal}
                    disabled={busy || voiceActive || !agentId || !turns.trim()}
                  >
                    {busy ? 'Running…' : 'Run typed rehearsal'}
                  </button>
                </div>
              </details>
            </div>
          </div>

          <div className="rehearsal-output" aria-live="polite">
            <header>
              <div>
                <h2>Transcript</h2>
                <p>{message}</p>
              </div>
              <span>
                {voiceActive
                  ? 'Live voice'
                  : rehearsal
                    ? rehearsal.llm
                      ? 'Agent session'
                      : 'Fallback responses'
                    : 'Waiting'}
              </span>
            </header>
            {rehearsal?.transcript?.length ? (
              <div className="rehearsal-transcript">
                {rehearsal.transcript.map((turn, index) => (
                  <article key={`${turn.speaker}-${index}`}>
                    <div>
                      <strong>{turn.speaker}</strong>
                      {turn.action && <span>{turn.action.replaceAll('_', ' ').toLowerCase()}</span>}
                    </div>
                    <p>{turn.text}</p>
                  </article>
                ))}
              </div>
            ) : (
              <div className="rehearsal-empty">
                <span>Your conversation will appear here when the voice session begins.</span>
              </div>
            )}
          </div>
        </section>
      </main>
      <MarketingFooter />
    </div>
  );
}
