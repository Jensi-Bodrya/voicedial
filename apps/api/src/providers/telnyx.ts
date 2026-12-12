import { createHash, createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import type {
  ProviderCallSnapshot,
  RecordingDescriptor,
  StartCallInput,
  StartCallResult,
} from '@voice/contracts';
import type { Config } from '../config.js';
import type { TelephonyAdapter } from './fake-telephony.js';

export const TelnyxEvent = z.object({
  data: z.object({
    id: z.string().min(1),
    event_type: z.string().min(1),
    occurred_at: z.string().datetime({ offset: true }),
    payload: z
      .object({
        call_control_id: z.string().min(1),
        hangup_cause: z.string().optional(),
        client_state: z.string().optional(),
      })
      .passthrough(),
  }),
});

export function verifyTelnyxWebhook(
  publicKey: string,
  rawBody: string,
  signature: string,
  timestamp: string,
  now = Date.now(),
): boolean {
  if (!/^\d+$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([
        Buffer.from('302a300506032b6570032100', 'hex'),
        Buffer.from(publicKey, 'base64'),
      ]),
      format: 'der',
      type: 'spki',
    });
    return verify(
      null,
      Buffer.from(`${timestamp}|${rawBody}`),
      key,
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
}

export function telnyxEventStatus(event: z.infer<typeof TelnyxEvent>['data']): string | null {
  switch (event.event_type) {
    case 'call.initiated':
      return 'initiated';
    case 'call.answered':
      return 'answered';
    case 'call.hangup': {
      const cause = event.payload.hangup_cause;
      if (cause === 'user_busy') return 'busy';
      if (['no_answer', 'timeout', 'no_user_response'].includes(cause ?? '')) return 'no-answer';
      if (['normal_clearing', 'time_limit', 'originator_cancel'].includes(cause ?? '')) {
        return cause === 'originator_cancel' ? 'cancelled' : 'completed';
      }
      return 'failed';
    }
    default:
      return null;
  }
}

export function telnyxMediaUrl(config: Config, token: string): string {
  const base = config.TELNYX_MEDIA_WSS_URL.trim()
    .replace(/\/$/, '')
    .replace(/\/media\/telnyx$/, '');
  if (!base.startsWith('wss://'))
    throw new Error('TELNYX_MEDIA_WSS_URL must be a public wss:// URL');
  return `${base}/media/telnyx/${encodeURIComponent(token)}`;
}

async function telnyxErrorSummary(res: Response): Promise<string> {
  try {
    const json = (await res.json()) as {
      errors?: Array<{ code?: unknown; title?: unknown; detail?: unknown }>;
    };
    const first = json.errors?.[0];
    const code = typeof first?.code === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(first.code) ? first.code : '';
    const clean = (value: unknown) =>
      typeof value === 'string'
        ? value
            .replace(/\+?\d[\d\s().-]{5,}\d/g, '[number]')
            .replace(/[^\x20-\x7E]/g, '')
            .replace(/:/g, ' -')
            .trim()
        : '';
    const text = [clean(first?.title), clean(first?.detail)].filter(Boolean).join(' - ').slice(0, 240);
    return code || text ? `:${code}:${text}` : '';
  } catch {
    return '';
  }
}

export class TelnyxTelephony implements TelephonyAdapter {
  constructor(private readonly config: Config) {}

  private async request(path: string, body?: Record<string, unknown>): Promise<Response> {
    const res = await fetch(`https://api.telnyx.com/v2${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${this.config.TELNYX_API_KEY}`,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      // Provider response bodies can contain phone numbers or stream tokens, so keep only the error code and title.
      throw new Error(`telnyx_request_failed:${res.status}${await telnyxErrorSummary(res)}`);
    }
    return res;
  }

  async startOutboundCall(input: StartCallInput): Promise<StartCallResult> {
    if (input.toE164.startsWith('+91'))
      throw new Error('telnyx_india_destination_blocked:use_plivo');
    const hash = createHash('sha256').update(input.idempotencyKey).digest('hex');
    const commandId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    const res = await this.request('/calls', {
      connection_id: this.config.TELNYX_CONNECTION_ID,
      from: input.fromNumberId,
      to: input.toE164,
      command_id: commandId,
      client_state: Buffer.from(JSON.stringify({ connectionToken: input.mediaFlowId })).toString(
        'base64',
      ),
      webhook_url: input.statusCallbackUrl,
      webhook_url_method: 'POST',
      stream_url: telnyxMediaUrl(this.config, input.mediaFlowId),
      stream_track: 'inbound_track',
      stream_codec: 'PCMU',
      stream_bidirectional_mode: 'rtp',
      stream_bidirectional_codec: 'PCMU',
      stream_bidirectional_sampling_rate: 8000,
      stream_establish_before_call_originate: false,
      time_limit_secs: input.maxDurationSeconds,
      timeout_secs: 30,
      ...(input.record
        ? { record: 'record-from-answer', record_channels: 'dual', record_format: 'wav' }
        : {}),
    });
    const json = (await res.json()) as { data?: { call_control_id?: string } };
    if (!json.data?.call_control_id) throw new Error('telnyx_missing_call_control_id');
    return { providerCallId: json.data.call_control_id, status: 'initiated', raw: json };
  }

  async getCall(providerCallId: string): Promise<ProviderCallSnapshot> {
    const res = await this.request(`/calls/${encodeURIComponent(providerCallId)}`);
    const json = (await res.json()) as { data?: { is_alive?: boolean; call_duration?: number } };
    return {
      providerCallId,
      status: json.data?.is_alive ? 'answered' : 'completed',
      durationSeconds: json.data?.call_duration,
      recordingAvailable: false,
      raw: json,
    };
  }

  async hangup(providerCallId: string): Promise<void> {
    await this.request(`/calls/${encodeURIComponent(providerCallId)}/actions/hangup`, {});
  }

  async fetchRecording(): Promise<RecordingDescriptor | null> {
    // Recordings arrive asynchronously through call.recording.saved.
    return null;
  }

  async pingAccount(): Promise<{ ok: boolean; detail: string }> {
    await this.request(
      `/call_control_applications/${encodeURIComponent(this.config.TELNYX_CONNECTION_ID)}`,
    );
    return { ok: true, detail: 'Voice API application reachable' };
  }
}
