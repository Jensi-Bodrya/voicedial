'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { api, WORKSPACE_CHANGED } from '../../lib/api';
import { useApi } from '../../lib/use-api';
import { formatCredits } from '../../lib/credits';

export type Progress = {
  agent: 'none' | 'draft' | 'ready';
  agentId: string | null;
  contacts: number;
  credits: number;
  minuteCredits: number;
  numberCredits: number;
  numbers: number;
  numberPending: boolean;
  campaign: 'none' | 'draft' | 'started';
  draftCampaignId: string | null;
  complete: boolean;
  next: string;
  dismissed?: boolean;
};

type Step = {
  id: string;
  title: string;
  detail: string;
  done: boolean;
  waiting?: boolean;
  href: string;
  action: string;
  question: string;
};

export function setupSteps(p: Progress): Step[] {
  const creditsReady =
    p.credits >= p.minuteCredits && (p.numbers > 0 || p.numberPending || p.credits >= p.numberCredits + p.minuteCredits);
  return [
    {
      id: 'agent',
      title: 'Create your AI agent',
      detail:
        p.agent === 'ready'
          ? 'Your agent is ready to call.'
          : p.agent === 'draft'
            ? 'Finish your agent’s business brief so it can call.'
            : 'Describe your calls in a sentence or two. The AI drafts the whole agent.',
      done: p.agent === 'ready',
      href: p.agent === 'draft' && p.agentId ? `/app/agents/${p.agentId}` : '/app/agents',
      action: p.agent === 'draft' ? 'Finish agent' : 'Create agent',
      question: 'How do I create my first AI agent?',
    },
    {
      id: 'contacts',
      title: 'Upload who to call',
      detail: p.contacts
        ? `${p.contacts.toLocaleString()} contact${p.contacts === 1 ? '' : 's'} ready.`
        : 'Upload an Excel, CSV or OpenDocument sheet with a phone column. Extra columns become details your agent can use.',
      done: p.contacts > 0,
      href: '/app/contacts',
      action: 'Upload contacts',
      question: 'How do I upload my contacts?',
    },
    {
      id: 'credits',
      title: 'Add credits',
      detail: creditsReady
        ? `${formatCredits(Math.floor(p.credits))} credits available.`
        : `A number uses ${p.numberCredits} credits once and calls use ${p.minuteCredits} a minute. You have ${formatCredits(Math.floor(p.credits))}.`,
      done: creditsReady,
      href: '/app/plan#buy-credits',
      action: 'Add credits',
      question: 'How do credits work and how do I add them?',
    },
    {
      id: 'number',
      title: 'Get a calling number',
      detail: p.numbers
        ? 'Your number is ready.'
        : p.numberPending
          ? 'Your number is being set up. We will tick this off when it is ready.'
          : 'Pick a US/Canada number from the list, or request an India number.',
      done: p.numbers > 0,
      waiting: !p.numbers && p.numberPending,
      href: '/app/plan',
      action: 'Get a number',
      question: 'How do I get a calling number?',
    },
    {
      id: 'campaign',
      title: 'Start your first campaign',
      detail:
        p.campaign === 'started'
          ? 'Your first campaign is calling.'
          : p.campaign === 'draft'
            ? 'Your campaign is saved. Open it and start calling.'
            : 'Choose your contacts and agent, then press Start calling.',
      done: p.campaign === 'started',
      href: p.draftCampaignId ? `/app/campaigns/${p.draftCampaignId}` : '/app/campaigns?new=1',
      action: p.campaign === 'draft' ? 'Open campaign' : 'New campaign',
      question: 'How do I start my first campaign?',
    },
  ];
}

function Check({ done, waiting }: { done: boolean; waiting?: boolean }) {
  return (
    <span className={`guide-check ${done ? 'done' : waiting ? 'waiting' : ''}`} aria-hidden="true">
      {done ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
      ) : null}
    </span>
  );
}

/** The step list, used by the corner guide and by the setup page. */
export function SetupSteps({
  progress,
  onAsk,
  onNavigate,
}: {
  progress: Progress;
  onAsk?: (step: Step) => void;
  onNavigate?: () => void;
}) {
  const steps = setupSteps(progress);
  const current = steps.find((step) => !step.done && !step.waiting) ?? steps.find((step) => !step.done);
  return (
    <ol className="guide-steps">
      {steps.map((step, index) => (
        <li key={step.id} className={`${step.done ? 'done' : ''} ${step === current ? 'current' : ''}`}>
          <Check done={step.done} waiting={step.waiting} />
          <div>
            <strong>
              <span className="guide-index">{index + 1}.</span> {step.title}
            </strong>
            <p>{step.detail}</p>
            {step === current && (
              <span className="guide-actions">
                <Link className="btn btn-small" href={step.href} onClick={onNavigate}>
                  {step.action}
                </Link>
                {onAsk && (
                  <button type="button" className="table-action" onClick={() => onAsk(step)}>
                    Ask AI how
                  </button>
                )}
              </span>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function useSetupProgress() {
  const path = usePathname();
  // Once setup is complete or dismissed nothing on the guide changes, so stop asking.
  const settled = useRef(false);
  const { data: progress, mutate } = useApi<Progress>('/api/v1/onboarding/progress', {
    isPaused: () => settled.current,
    // A number being set up finishes on its own; keep looking while one is pending and the tab is open.
    refreshInterval: (latest) => (latest?.numberPending && !latest.complete && !latest.dismissed ? 20_000 : 0),
  });
  settled.current = Boolean(progress?.complete || progress?.dismissed);
  const refresh = useCallback(() => {
    if (!settled.current) void mutate();
  }, [mutate]);
  const firstPath = useRef(path);
  useEffect(() => {
    if (firstPath.current === path) return;
    firstPath.current = path;
    refresh();
  }, [path, refresh]);
  useEffect(() => {
    window.addEventListener(WORKSPACE_CHANGED, refresh);
    return () => window.removeEventListener(WORKSPACE_CHANGED, refresh);
  }, [refresh]);
  return progress ?? null;
}

export type Message = {
  role: 'user' | 'assistant';
  content: string;
  links?: Array<{ label: string; href: string }>;
  at: number;
};

const SEEN_KEY = 'voicedial-guide-seen';
const CHAT_KEY = 'voicedial-assistant-chat';
// The chat, its FAQ and their answers load the first time the assistant opens.
const AssistantChat = dynamic(() => import('./assistant-chat').then((m) => m.AssistantChat), {
  ssr: false,
  loading: () => <div className="assistant-log" aria-busy="true" />,
});

function readSeen() {
  try {
    return localStorage.getItem(SEEN_KEY) === '1';
  } catch {
    return true;
  }
}
function markSeen() {
  try {
    localStorage.setItem(SEEN_KEY, '1');
  } catch {
    /* Private windows can refuse storage; the guide still works. */
  }
}
// The conversation survives page changes and reloads in this tab, so answers stay in the chat.
function readChat(): Message[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CHAT_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.slice(-40) : [];
  } catch {
    return [];
  }
}
function saveChat(messages: Message[]) {
  try {
    sessionStorage.setItem(CHAT_KEY, JSON.stringify(messages.slice(-40)));
  } catch {
    /* Not saved; the chat still works for this page. */
  }
}
export function BotAvatar() {
  return (
    <span className="assistant-avatar" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3v3M7 9h10a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-4a3 3 0 0 1 3-3z" />
        <path d="M9.5 14h.01M14.5 14h.01" />
      </svg>
    </span>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

/** The corner helper: the setup guide until the first campaign starts, and an AI assistant always. */
export function AssistantWidget() {
  const path = usePathname();
  const progress = useSetupProgress();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'setup' | 'chat'>('setup');
  const [messages, setMessages] = useState<Message[]>([]);
  const [pending, setPending] = useState<string | null>(null);
  const [celebrate, setCelebrate] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const wasComplete = useRef<boolean | null>(null);

  useEffect(() => setMessages(readChat()), []);

  // First visit to a new workspace: open the guide so nobody has to find it.
  useEffect(() => {
    if (!progress) return;
    if (wasComplete.current === null) {
      wasComplete.current = progress.complete;
      if (!progress.complete && !progress.dismissed && !readSeen()) {
        setOpen(true);
        setTab('setup');
        markSeen();
      }
      if (progress.complete || progress.dismissed) setTab('chat');
      return;
    }
    if (!wasComplete.current && progress.complete && !progress.dismissed) {
      setCelebrate(true);
      setOpen(true);
      setTab('setup');
    }
    wasComplete.current = progress.complete;
  }, [progress]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  function update(next: Message[]) {
    setMessages(next);
    saveChat(next);
  }

  function ask(text: string) {
    setPending(text);
    setTab('chat');
  }

  const steps = progress ? setupSteps(progress) : [];
  const doneCount = steps.filter((step) => step.done).length;
  const showSetup = Boolean(progress && !skipped && !progress.dismissed && (!progress.complete || celebrate));
  const onChat = !showSetup || tab === 'chat';

  // Skipping hides the setup steps for the whole workspace; the setup page still lists them.
  async function skipSetup() {
    setSkipped(true);
    setTab('chat');
    await api('/api/v1/onboarding', {
      method: 'PATCH',
      body: JSON.stringify({ answers: { guideDismissed: true } }),
    }).catch(() => undefined);
  }

  return (
    <div className={`assistant-dock ${open ? 'open' : ''}`}>
      {open && (
        <section className="assistant-panel" role="dialog" aria-label="VoiceDial assistant">
          <header className="assistant-head">
            <BotAvatar />
            <div className="assistant-title">
              <strong>VoiceDial Assistant</strong>
              <span>
                <i className="assistant-online" aria-hidden="true" /> Instant answers, AI for the rest
              </span>
            </div>
            {onChat && messages.length > 0 && (
              <button
                className="assistant-icon-btn"
                title="New chat"
                aria-label="Start a new chat"
                onClick={() => update([])}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 12a8 8 0 1 0 2.3-5.6M4 4v4h4" />
                </svg>
              </button>
            )}
            <button className="assistant-close" aria-label="Close" title="Close" onClick={() => setOpen(false)}>
              <CloseIcon />
            </button>
          </header>
          {showSetup && (
            <div className="assistant-tabs" role="tablist">
              <button role="tab" aria-selected={tab === 'setup'} onClick={() => setTab('setup')}>
                Setup {progress && !progress.complete ? `${doneCount}/${steps.length}` : ''}
              </button>
              <button role="tab" aria-selected={tab === 'chat'} onClick={() => setTab('chat')}>
                Chat
              </button>
            </div>
          )}
          {!onChat && progress ? (
            <div className="assistant-body">
              {celebrate ? (
                <div className="guide-celebrate">
                  <Check done />
                  <h3>Your first campaign is calling</h3>
                  <p className="muted">
                    Results appear in the campaign as calls finish. Ask me anything whenever you need help.
                  </p>
                  <button
                    className="btn btn-small"
                    onClick={() => {
                      setCelebrate(false);
                      setTab('chat');
                    }}
                  >
                    Done
                  </button>
                </div>
              ) : (
                <>
                  <p className="assistant-intro">
                    {doneCount === 0
                      ? 'Welcome to VoiceDial. Five steps take you to your first live campaign.'
                      : `${steps.length - doneCount} step${steps.length - doneCount === 1 ? '' : 's'} to your first campaign.`}
                  </p>
                  <div className="guide-bar" aria-hidden="true">
                    <i style={{ width: `${(doneCount / steps.length) * 100}%` }} />
                  </div>
                  <SetupSteps progress={progress} onAsk={(step) => ask(step.question)} />
                  <div className="guide-skip">
                    <button type="button" className="table-action" onClick={skipSetup}>
                      Skip setup, I’m done
                    </button>
                  </div>
                </>
              )}
            </div>
          ) : (
            <AssistantChat
              path={path}
              messages={messages}
              onMessages={update}
              pending={pending}
              onPendingTaken={() => setPending(null)}
            />
          )}
        </section>
      )}
      <button
        className="assistant-launcher"
        aria-label={open ? 'Close assistant' : 'Open assistant'}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          if (!open && showSetup) setTab('setup');
        }}
      >
        {open ? (
          <CloseIcon />
        ) : showSetup && progress && !progress.complete ? (
          <>
            <span className="launcher-ring" style={{ ['--done' as string]: `${(doneCount / steps.length) * 360}deg` }} />
            <span>
              Setup {doneCount}/{steps.length}
            </span>
          </>
        ) : (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 5h16v11H9l-5 4z" />
            <path d="M8.5 10.5h.01M12 10.5h.01M15.5 10.5h.01" />
          </svg>
        )}
      </button>
    </div>
  );
}
