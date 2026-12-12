'use client';

import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ASSISTANT_FAQ, matchAssistantFaq } from '@voice/contracts';
import { api } from '../../lib/api';
import { BotAvatar, type Message } from './assistant-widget';

const QUICK_REPLIES = ASSISTANT_FAQ.map((faq) => faq.question);
const WELCOME =
  'Hi! I’m the VoiceDial assistant. Ask me how to do anything here: agents, contacts, numbers, credits or campaigns. Pick a question below or type your own.';
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** The assistant's conversation; loaded the first time the assistant opens on its chat. */
export function AssistantChat({
  path,
  messages,
  onMessages,
  pending,
  onPendingTaken,
}: {
  path: string;
  messages: Message[];
  onMessages: (next: Message[]) => void;
  /** A question asked from elsewhere in the assistant, such as a setup step's "Ask AI how". */
  pending: string | null;
  onPendingTaken: () => void;
}) {
  const [draft, setDraft] = useState('');
  const [thinking, setThinking] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(messages);
  latest.current = messages;

  // Opening the chat lands on the latest message; new messages glide into view.
  useLayoutEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, []);
  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight, behavior: 'smooth' });
  }, [messages, thinking]);

  async function ask(text: string) {
    const question = text.trim();
    if (!question || thinking) return;
    const next: Message[] = [...latest.current, { role: 'user', content: question, at: Date.now() }];
    onMessages(next);
    setDraft('');
    // Common questions have ready answers: instant, and no AI tokens spent.
    const faq = matchAssistantFaq(question);
    if (faq) {
      onMessages([...next, { role: 'assistant', content: faq.answer, links: faq.links, at: Date.now() }]);
      return;
    }
    setThinking(true);
    try {
      const answer = await api<{ reply: string; links?: Message['links'] }>('/api/v1/assistant', {
        method: 'POST',
        body: JSON.stringify({
          page: path,
          messages: next.slice(-12).map(({ role, content }) => ({ role, content })),
        }),
      });
      onMessages([...next, { role: 'assistant', content: answer.reply, links: answer.links, at: Date.now() }]);
    } catch (error) {
      onMessages([
        ...next,
        {
          role: 'assistant',
          content: error instanceof Error ? error.message : 'I could not answer that right now. Please try again.',
          at: Date.now(),
        },
      ]);
    } finally {
      setThinking(false);
      input.current?.focus();
    }
  }

  useEffect(() => {
    if (pending == null) return;
    onPendingTaken();
    void ask(pending);
    // Only a newly asked question should send.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  const asked = new Set(messages.filter((m) => m.role === 'user').map((m) => m.content));
  const quickReplies = QUICK_REPLIES.filter((q) => !asked.has(q)).slice(0, messages.length ? 4 : 6);

  return (
    <>
      <div className="assistant-log" ref={log} aria-live="polite">
        <div className="chat-row assistant">
          <BotAvatar />
          <div className="chat-bubble">
            <p>{WELCOME}</p>
          </div>
        </div>
        {messages.map((message, index) => (
          <div key={index} className={`chat-row ${message.role}`}>
            {message.role === 'assistant' && <BotAvatar />}
            <div className="chat-stack">
              <div className="chat-bubble">
                <p>{message.content}</p>
                {message.links?.length ? (
                  <span className="chat-links">
                    {message.links.map((link) => (
                      <Link key={link.href + link.label} href={link.href}>
                        {link.label} →
                      </Link>
                    ))}
                  </span>
                ) : null}
              </div>
              <time>{clock(message.at)}</time>
            </div>
          </div>
        ))}
        {thinking && (
          <div className="chat-row assistant">
            <BotAvatar />
            <div className="chat-bubble chat-typing" aria-label="Assistant is typing">
              <i />
              <i />
              <i />
            </div>
          </div>
        )}
        {!thinking && quickReplies.length > 0 && (
          <div className="chat-quick" aria-label="Suggested questions">
            {quickReplies.map((question) => (
              <button key={question} type="button" onClick={() => ask(question)}>
                {question}
              </button>
            ))}
          </div>
        )}
      </div>
      <form
        className="assistant-input"
        onSubmit={(event) => {
          event.preventDefault();
          void ask(draft);
        }}
      >
        <textarea
          ref={input}
          rows={1}
          aria-label="Message the assistant"
          placeholder="Type your question…"
          maxLength={2000}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void ask(draft);
            }
          }}
        />
        <button className="assistant-send" aria-label="Send" disabled={thinking || !draft.trim()}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h13M13 6l6 6-6 6" />
          </svg>
        </button>
      </form>
    </>
  );
}
