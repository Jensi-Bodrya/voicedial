'use client';

import { useState } from 'react';
import { apiResponse } from '../../../lib/api';
import { customerMessage } from '../../../lib/customer-message';

type SimulationResult = {
  scenarioId: string;
  title: string;
  run: number;
  passed: boolean;
  reason: string;
  transcript: Array<{ speaker: 'agent' | 'caller'; text: string }>;
};

/** Run the scenario pack against the saved draft; results stream in as each call finishes. */
export function SimulationCard({ agentId, disabled }: { agentId: string; disabled: boolean }) {
  const [results, setResults] = useState<SimulationResult[]>([]);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState('');

  async function run() {
    setRunning(true);
    setResults([]);
    setMessage('');
    try {
      const res = await apiResponse(`/api/v1/agents/${agentId}/simulations`, {
        method: 'POST',
        body: JSON.stringify({ runs: 1 }),
      });
      if (!res.ok || !res.body) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(customerMessage(body.error ?? res.statusText));
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const parts = buffer.split('\n');
        buffer = parts.pop() ?? '';
        for (const line of parts) {
          if (!line.trim()) continue;
          const event = JSON.parse(line) as { event: string; result?: SimulationResult; message?: string };
          if (event.event === 'result' && event.result) setResults((current) => [...current, event.result!]);
          if (event.event === 'error') setMessage(customerMessage(event.message ?? 'Simulation failed.'));
        }
        if (done) break;
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Simulation failed.');
    } finally {
      setRunning(false);
    }
  }

  const passed = results.filter((result) => result.passed).length;
  return (
    <section className="card rehearsal-card">
      <div className="panel-heading">
        <div>
          <h3>Simulated callers</h3>
          <p className="muted">
            AI callers try twelve everyday situations: busy, wrong person, “are you a robot?”, a quick “not interested”, and
            more. Each call is reviewed against your goal and rules.
          </p>
        </div>
        {results.length > 0 && (
          <span className="pill">
            {passed}/{results.length} passed
          </span>
        )}
      </div>
      <button className="btn secondary" disabled={disabled || running} onClick={() => void run()}>
        {running ? `Calling… ${results.length}/12 done` : 'Run simulated calls'}
      </button>
      {message && <p className="notice" style={{ marginTop: 14 }}>{message}</p>}
      <div className="transcript-list">
        {results.map((result) => (
          <details key={`${result.scenarioId}-${result.run}`}>
            <summary>
              <span className="pill">{result.passed ? 'pass' : 'fail'}</span> {result.title}:{' '}
              <span className="muted">{result.reason}</span>
            </summary>
            {result.transcript.map((line, index) => (
              <div className="transcript-row" key={index}>
                <span>{line.speaker}</span>
                <p>{line.text}</p>
              </div>
            ))}
          </details>
        ))}
      </div>
    </section>
  );
}
