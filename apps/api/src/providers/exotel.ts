import type {
  StartCallInput,
  StartCallResult,
  ProviderCallSnapshot,
  RecordingDescriptor,
} from '@voice/contracts';
import type { Config } from '../config.js';
import type { TelephonyAdapter } from './fake-telephony.js';

export function parseExotelStatusCallback(body: unknown): {
  providerCallId?: string;
  status?: string;
} {
  const b = (body ?? {}) as Record<string, unknown>;
  const nested = (b.Call ?? {}) as Record<string, unknown>;
  const providerCallId = String(b.CallSid ?? nested.Sid ?? b.Sid ?? '').trim();
  const status = String(b.Status ?? nested.Status ?? '').trim();
  return {
    providerCallId: providerCallId || undefined,
    status: status || undefined,
  };
}

export function parseExotelCallStart(body: unknown): StartCallResult {
  const b = (body ?? {}) as Record<string, unknown>;
  const call = (b.Call ?? b) as Record<string, unknown>;
  return {
    providerCallId: String(call.Sid ?? 'exotel_unknown'),
    status: String(call.Status ?? 'queued'),
    raw: b,
  };
}

export function exotelFlowUrl(config: Config): string {
  const id = config.EXOTEL_CALL_FLOW_ID.trim();
  if (/^https?:\/\//i.test(id) || /^wss?:\/\//i.test(id)) return id;
  return `http://my.exotel.com/${config.EXOTEL_ACCOUNT_SID}/exoml/start_voice/${id}`;
}

function exotelHosts(config: Config): string[] {
  const preferred = config.EXOTEL_SUBDOMAIN.trim() || 'api.in.exotel.com';
  return [...new Set([preferred, 'api.in.exotel.com', 'api.exotel.com'])];
}

function exotelDigits(e164: string): string {
  return e164.replace(/[^\d+]/g, '');
}

export class ExotelTelephony implements TelephonyAdapter {
  constructor(private readonly config: Config) {}

  private authHeader(): string {
    return `Basic ${Buffer.from(`${this.config.EXOTEL_API_KEY}:${this.config.EXOTEL_API_TOKEN}`).toString('base64')}`;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    let last: Response | undefined;
    for (const host of exotelHosts(this.config)) {
      const url = `https://${host}/v1/Accounts/${this.config.EXOTEL_ACCOUNT_SID}${path}`;
      const res = await fetch(url, {
        ...init,
        headers: { Authorization: this.authHeader(), ...(init.headers ?? {}) },
      });
      last = res;
      if (res.status !== 401 && res.status !== 404) return res;
    }
    return last!;
  }

  async startOutboundCall(input: StartCallInput): Promise<StartCallResult> {
    const body = new URLSearchParams({
      From: exotelDigits(input.fromNumberId),
      To: exotelDigits(input.toE164),
      CallerId: exotelDigits(input.fromNumberId),
      Url: exotelFlowUrl(this.config),
      StatusCallback: input.statusCallbackUrl,
      TimeLimit: String(input.maxDurationSeconds),
      Record: input.record ? 'true' : 'false',
      CustomField: `${input.idempotencyKey}|${input.mediaFlowId}`,
    }).toString();
    const res = await this.request('/Calls/connect.json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`exotel_start_failed:${res.status}:${text.slice(0, 200)}`);
    }
    const json = await res.json();
    return parseExotelCallStart(json);
  }

  async getCall(providerCallId: string): Promise<ProviderCallSnapshot> {
    const res = await this.request(
      `/Calls/${encodeURIComponent(providerCallId)}.json?details=true`,
    );
    if (!res.ok) throw new Error(`exotel_details_failed:${res.status}`);
    const json = (await res.json()) as {
      Call?: {
        Status?: string;
        Duration?: string;
        Details?: { ConversationDuration?: number | string };
        RecordingUrl?: string;
      };
    };
    return {
      providerCallId,
      status: json.Call?.Status ?? 'unknown',
      durationSeconds:
        json.Call?.Details?.ConversationDuration == null
          ? undefined
          : Number(json.Call.Details.ConversationDuration),
      recordingAvailable: Boolean(json.Call?.RecordingUrl),
      raw: json,
    };
  }

  async hangup(providerCallId: string): Promise<void> {
    await this.request(`/Calls/${providerCallId}.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ Status: 'completed' }).toString(),
    });
  }

  async fetchRecording(): Promise<RecordingDescriptor | null> {
    return null;
  }

  async pingAccount(): Promise<{ ok: boolean; detail: string }> {
    const res = await this.request('.json');
    const text = await res.text();
    return { ok: res.ok, detail: res.ok ? 'account reachable' : text.slice(0, 160) };
  }
}
