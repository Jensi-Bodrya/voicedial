import type { CompactTurn } from '@voice/contracts';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Real alternating turns for the LLM. Agent turns are replayed as the JSON the model itself
 * produces, so it keeps answering in that shape; an interruption is told to the model in the
 * caller's next message rather than written into what the agent said.
 */
export function buildChatMessages(
  turns: CompactTurn[],
  callerText?: string | null,
  note?: string,
): ChatMessage[] {
  const out: ChatMessage[] = [];
  const push = (role: ChatMessage['role'], content: string) => {
    const last = out.at(-1);
    if (last?.role === role) last.content = `${last.content}\n${content}`;
    else out.push({ role, content });
  };
  let interrupted = false;
  for (const turn of turns) {
    if (turn.speaker === 'system' || !turn.text.trim()) continue;
    if (turn.speaker === 'agent') {
      push('assistant', JSON.stringify({ speech_text: turn.text, action: 'CONTINUE' }));
      interrupted = turn.interrupted;
    } else {
      push('user', interrupted ? `(They cut you off mid-sentence.) ${turn.text}` : turn.text);
      interrupted = false;
    }
  }
  const caller = callerText?.trim();
  const last = [
    caller
      ? `${interrupted ? '(They cut you off mid-sentence.) ' : ''}${caller}`
      : '(The caller has not said anything yet.)',
    note ? `[For you, not the caller: ${note}]` : '',
  ]
    .filter(Boolean)
    .join('\n');
  push('user', last);
  if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: '(Call connected.)' });
  return out;
}
