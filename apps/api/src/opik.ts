import { randomBytes } from 'node:crypto';

type TraceInput = {
  source: string;
  event: string;
  callId: string;
  detail: Record<string, unknown>;
};

function uuidv7(): string {
  const bytes = randomBytes(16);
  const ms = BigInt(Date.now());
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function emitOpikTrace(input: TraceInput): Promise<void> {
  const apiKey = process.env.OPIK_API_KEY;
  if (!apiKey || process.env.OPIK_CONTENT_EXPORT_ENABLED === 'false') return;
  const workspace = process.env.OPIK_WORKSPACE;
  if (!workspace) return;
  const project = process.env.OPIK_PROJECT_NAME || 'voice-mvp';
  const base = (process.env.OPIK_URL_OVERRIDE || 'https://www.comet.com/opik/api').replace(
    /\/$/,
    '',
  );
  const now = new Date().toISOString();
  try {
    const res = await fetch(`${base}/v1/private/traces`, {
      method: 'POST',
      signal: AbortSignal.timeout(2000),
      headers: {
        Authorization: apiKey,
        'Content-Type': 'application/json',
        'Comet-Workspace': workspace,
      },
      body: JSON.stringify({
        id: uuidv7(),
        name: `${input.source}.${input.event}`,
        start_time: now,
        end_time: now,
        project_name: project,
        input: { callId: input.callId, source: input.source, event: input.event },
        output: input.detail,
        metadata: { provider: input.source },
        tags: ['voice-agent', input.source],
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      console.error('opik_trace_failed', res.status, text.slice(0, 180));
    }
  } catch (err) {
    console.error('opik_trace_error', (err as Error).message);
  }
}
