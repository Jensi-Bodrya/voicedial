import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  ProviderCallSnapshot,
  RecordingDescriptor,
  StartCallInput,
  StartCallResult,
} from '@voice/contracts';
import type { Config } from '../config.js';
import type { TelephonyAdapter } from './fake-telephony.js';

export const PLIVO_WEBHOOK_PATH = '/api/v1/webhooks/plivo';

export function plivoWebhookUrls(base: string) {
  const root = `${base.replace(/\/$/, '')}${PLIVO_WEBHOOK_PATH}`;
  return {
    answer: `${root}/answer`,
    hangup: `${root}/hangup`,
    fallback: `${root}/fallback`,
    status: `${root}/status`,
    streamStatus: `${root}/stream-status`,
    recording: `${root}/recording`,
  };
}

// Match Plivo's official V3 SDK canonicalization, including decoded, sorted query
// values and the separators between the URL, POST parameters, and nonce.
// https://github.com/plivo/plivo-python/blob/master/plivo/utils/signature_v3.py
export function plivoSignature(
  authToken: string,
  url: string,
  nonce: string,
  params: Record<string, string>,
) {
  const parsed = new URL(url);
  const query = [...new Set(parsed.searchParams.keys())]
    .sort()
    .flatMap((key) =>
      parsed.searchParams
        .getAll(key)
        .sort()
        .map((value) => `${key}=${value}`),
    )
    .join('&');
  const keys = Object.keys(params).sort();
  let canonical = `${parsed.origin}${parsed.pathname}`;
  if (query || keys.length) canonical += `?${query}`;
  if (query && keys.length) canonical += '.';
  canonical += keys.map((key) => `${key}${params[key]}`).join('');
  return createHmac('sha256', authToken).update(`${canonical}.${nonce}`).digest('base64');
}

export function verifyPlivoWebhook(
  authToken: string,
  url: string,
  nonce: string,
  signature: string,
  params: Record<string, string>,
): boolean {
  if (!authToken || !nonce || !signature) return false;
  const expected = Buffer.from(plivoSignature(authToken, url, nonce, params));
  return signature.split(',').some((value) => {
    const actual = Buffer.from(value.trim());
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
}

export function plivoMediaUrl(config: Config, token: string): string {
  const base = (config.PLIVO_MEDIA_WSS_URL || config.REALTIME_PUBLIC_WSS_URL)
    .trim()
    .replace(/\/$/, '')
    .replace(/\/media\/(plivo|exotel|telnyx|browser)$/, '');
  const url = new URL(base);
  if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash)
    throw new Error('PLIVO_MEDIA_WSS_URL must be a public wss:// URL');
  return `${base}/media/plivo/${encodeURIComponent(token)}`;
}

export function xmlEscape(value: string): string {
  return value.replace(
    /[<>&"']/g,
    (char) =>
      ({
        '<': '&lt;',
        '>': '&gt;',
        '&': '&amp;',
        '"': '&quot;',
        "'": '&apos;',
      })[char]!,
  );
}

export const PLIVO_FALLBACK_XML =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<Response><Speak>Sorry, the voice assistant is currently unavailable. Please try again later.</Speak><Hangup/></Response>';

/**
 * The answered call's instructions: stream audio to the voice runtime, then hang up.
 * With `retry`, a stream that cannot connect (a voice server waking from cold) gets one more
 * attempt instead of the call ending in silence: the XML after a stream runs once it ends, so
 * it redirects back here, and the answer handler streams again only if no audio ever flowed.
 */
export function plivoAnswerXml(
  config: Config,
  token: string,
  base: string,
  record = false,
  retry = false,
): string {
  const urls = plivoWebhookUrls(base);
  const recording = record
    ? `<Record recordSession="true" redirect="false" fileFormat="wav" maxLength="${config.MAX_CALL_DURATION_SECONDS}" callbackUrl="${xmlEscape(urls.recording)}" callbackMethod="POST"/>`
    : '';
  const attempt = retry ? 1 : 2;
  const after = retry
    ? `<Redirect method="POST">${xmlEscape(`${urls.answer}?token=${encodeURIComponent(token)}&record=false&attempt=2`)}</Redirect>`
    : '<Hangup/>';
  return (
    '<?xml version="1.0" encoding="UTF-8"?><Response>' +
    recording +
    `<Stream bidirectional="true" keepCallAlive="true" audioTrack="inbound" contentType="audio/x-mulaw;rate=8000" streamTimeout="${config.MAX_CALL_DURATION_SECONDS}" statusCallbackUrl="${xmlEscape(`${urls.streamStatus}?attempt=${attempt}`)}" statusCallbackMethod="POST">` +
    `${xmlEscape(plivoMediaUrl(config, token))}</Stream>${after}</Response>`
  );
}

export const PLIVO_HANGUP_XML = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';

export function plivoCallStatus(params: Record<string, string>): string | null {
  const cause = (params.HangupCauseName || params.HangupCause || '').toUpperCase();
  if (cause === 'USER_BUSY') return 'busy';
  if (['NO_ANSWER', 'NO_USER_RESPONSE', 'ALLOTTED_TIMEOUT'].includes(cause)) return 'no-answer';
  if (cause === 'ORIGINATOR_CANCEL') return 'cancelled';
  if (cause && !['NORMAL_CLEARING', 'NORMAL_UNSPECIFIED'].includes(cause)) return 'failed';
  if (params.CallStatus === 'in-progress') return 'answered';
  return params.CallStatus || null;
}

export class PlivoTelephony implements TelephonyAdapter {
  constructor(private readonly config: Config) {}

  private async request(
    path: string,
    method = 'GET',
    body?: Record<string, unknown>,
  ): Promise<Response> {
    const res = await fetch(
      `https://api.plivo.com/v1/Account/${encodeURIComponent(this.config.PLIVO_AUTH_ID)}/${path}`,
      {
        method,
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.config.PLIVO_AUTH_ID}:${this.config.PLIVO_AUTH_TOKEN}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!res.ok) throw new Error(`plivo_request_failed:${res.status}`);
    return res;
  }

  async startOutboundCall(input: StartCallInput): Promise<StartCallResult> {
    if (!/^\+91\d{10}$/.test(input.toE164) || !/^\+91\d{10}$/.test(input.fromNumberId))
      throw new Error('plivo_india_numbers_required');
    // Validate media configuration before placing a billable call.
    plivoMediaUrl(this.config, input.mediaFlowId);
    const status = new URL(input.statusCallbackUrl);
    const base = status.origin;
    const urls = plivoWebhookUrls(base);
    const callback = (url: string) => `${url}?token=${encodeURIComponent(input.mediaFlowId)}`;
    const response = await this.request('Call/', 'POST', {
      from: input.fromNumberId,
      to: input.toE164,
      answer_url: `${callback(urls.answer)}&record=${input.record}`,
      answer_method: 'POST',
      ring_url: callback(urls.status),
      ring_method: 'POST',
      hangup_url: callback(urls.hangup),
      hangup_method: 'POST',
      fallback_url: callback(urls.fallback),
      fallback_method: 'POST',
      time_limit: input.maxDurationSeconds,
      ring_timeout: 30,
    });
    const json = (await response.json()) as { request_uuid?: string };
    if (!json.request_uuid) throw new Error('plivo_missing_request_uuid');
    // Request UUIDs are not CallUUIDs. Signed callbacks bind the real CallUUID.
    return { providerCallId: `request:${json.request_uuid}`, status: 'initiated', raw: json };
  }

  async getCall(providerCallId: string): Promise<ProviderCallSnapshot> {
    if (providerCallId.startsWith('request:'))
      return { providerCallId, status: 'initiated', recordingAvailable: false };
    const path = `Call/${encodeURIComponent(providerCallId)}/`;
    let response: Response;
    try {
      response = await this.request(path);
    } catch (error) {
      // Plivo exposes live-call details separately from completed-call records.
      if ((error as Error).message !== 'plivo_request_failed:404') throw error;
      response = await this.request(`${path}?status=live`);
    }
    const json = (await response.json()) as {
      call_status?: string;
      call_duration?: number;
      end_time?: string;
      hangup_cause_name?: string;
    };
    return {
      providerCallId,
      status: json.end_time
        ? plivoCallStatus({
            CallStatus: 'completed',
            HangupCauseName: json.hangup_cause_name ?? '',
          })!
        : json.call_status === 'ringing'
          ? 'ringing'
          : 'answered',
      durationSeconds: json.call_duration == null ? undefined : Number(json.call_duration),
      recordingAvailable: false,
      raw: json,
    };
  }

  async hangup(providerCallId: string): Promise<void> {
    const request = providerCallId.startsWith('request:');
    const id = request ? providerCallId.slice(8) : providerCallId;
    if (!id || id.startsWith('pending:')) throw new Error('plivo_call_id_required');
    await this.request(`${request ? 'Request' : 'Call'}/${encodeURIComponent(id)}/`, 'DELETE');
  }

  async fetchRecording(providerCallId: string): Promise<RecordingDescriptor | null> {
    if (providerCallId.startsWith('request:')) return null;
    const response = await this.request(
      `Recording/?call_uuid=${encodeURIComponent(providerCallId)}&limit=1`,
    );
    const json = (await response.json()) as {
      objects?: Array<{ recording_url?: string; recording_duration_ms?: number }>;
    };
    const recording = json.objects?.[0];
    return recording?.recording_url
      ? {
          url: recording.recording_url,
          durationMs: recording.recording_duration_ms,
          codec: 'wav',
        }
      : null;
  }

  async pingAccount(): Promise<{ ok: boolean; detail: string }> {
    await this.request('');
    return { ok: true, detail: 'Plivo account reachable' };
  }
}
