'use client';

import { useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { Skeleton } from '../../components/skeleton';
import { LANGUAGE_LABELS, type AgentSpec, type LanguageKey, type LintIssue } from './spec-types';

export type Preview = {
  ok: boolean;
  lint: LintIssue[];
  greetings?: Partial<Record<LanguageKey, string>>;
  systemPrompt?: string;
};

/** Ask the API to compile and review the spec while the business edits it. */
export function useSpecPreviewState(spec: AgentSpec | null) {
  const [result, setResult] = useState<{ spec: AgentSpec; preview?: Preview; error?: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!spec) return;
    let active = true;
    const timer = setTimeout(() => {
      api<Preview>('/api/v1/agent-specs/preview', { method: 'POST', body: JSON.stringify({ spec }), signal: AbortSignal.timeout(15000) })
        .then((result) => {
          if (active) setResult({ spec, preview: result });
        })
        .catch(() => {
          if (active) setResult({ spec, error: 'The preview could not be loaded. Retry it, or create your draft and review it later.' });
        });
    }, 450);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [spec, attempt]);
  const current = result?.spec === spec ? result : null;
  return {
    preview: current?.preview ?? null,
    error: current?.error ?? '',
    pending: Boolean(spec && !current),
    retry: () => { setResult(null); setAttempt((value) => value + 1); },
  };
}

export function useSpecPreview(spec: AgentSpec | null) {
  return useSpecPreviewState(spec).preview;
}

export function SpecPreview({ preview }: { preview: Preview | null }) {
  if (!preview)
    return (
      <div className="spec-preview skeleton-stack" role="status" aria-busy="true">
        <p className="muted">Checking your agent…</p>
        <Skeleton width="40%" height={18} />
        <Skeleton width="90%" />
        <Skeleton width="75%" />
        <Skeleton width="60%" height={48} />
      </div>
    );
  const errors = preview.lint.filter((issue) => issue.level === 'error');
  const warnings = preview.lint.filter((issue) => issue.level === 'warning');
  return (
    <div className="spec-preview">
      <div className="panel-heading">
        <h3>Review</h3>
        <span className="pill">
          {errors.length ? `${errors.length} to fix` : warnings.length ? `${warnings.length} suggestions` : 'ready'}
        </span>
      </div>
      {preview.lint.length === 0 && <p className="muted">No problems found. Try it in the playground next.</p>}
      <ul className="spec-issues">
        {[...errors, ...warnings].map((issue, index) => (
          <li key={index} className={issue.level}>
            {issue.message}
          </li>
        ))}
      </ul>
      {preview.greetings && (
        <>
          <h4>How the call opens</h4>
          {Object.entries(preview.greetings).map(([lang, text]) => (
            <blockquote key={lang} className="greeting-preview">
              <span className="muted">{LANGUAGE_LABELS[lang as LanguageKey] ?? lang}</span>
              <p>{text}</p>
            </blockquote>
          ))}
        </>
      )}
      {preview.systemPrompt && (
        <details>
          <summary>What the AI sees</summary>
          <pre className="prompt-preview">{preview.systemPrompt}</pre>
        </details>
      )}
    </div>
  );
}
