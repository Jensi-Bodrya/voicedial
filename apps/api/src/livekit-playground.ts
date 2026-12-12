import { createHmac } from 'node:crypto';
import type { Config } from './config.js';

export type PlaygroundVoicePath = 'cascaded' | 'livekit';

export type LiveKitPlaygroundOffer = {
  url: string;
  token: string;
  roomName: string;
  agentName: string;
  ttsProvider: 'sarvam';
};

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

export function parsePlaygroundVoicePath(value: unknown): PlaygroundVoicePath {
  return value === 'livekit' ? 'livekit' : 'cascaded';
}

export function livekitPlaygroundConfigured(config: Config): boolean {
  return Boolean(config.LIVEKIT_URL.trim() && config.LIVEKIT_API_KEY.trim() && config.LIVEKIT_API_SECRET.trim());
}

export function playgroundVoicePaths(config: Config) {
  return {
    defaultPath: 'cascaded' as const,
    paths: [
      {
        id: 'cascaded' as const,
        label: 'Standard voice',
        description: 'Standard voice connection with speech recognition and synthesis.',
        available: true,
        tts: 'sarvam' as const,
      },
      {
        id: 'livekit' as const,
        label: 'Live voice',
        description: 'Live audio connection with the same conversation controls.',
        available: livekitPlaygroundConfigured(config),
        tts: 'sarvam' as const,
        unavailableReason: livekitPlaygroundConfigured(config) ? undefined : 'livekit_not_configured',
      },
    ],
  };
}

export function mintLiveKitAccessToken(input: {
  apiKey: string;
  apiSecret: string;
  identity: string;
  room?: string;
  ttlSeconds?: number;
  metadata?: string;
  roomAdmin?: boolean;
  roomCreate?: boolean;
  roomList?: boolean;
}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const roomAdmin = Boolean(input.roomAdmin);
  const claims = {
    iss: input.apiKey,
    sub: input.identity,
    name: input.identity,
    nbf: now - 10,
    exp: now + (input.ttlSeconds ?? 300),
    metadata: input.metadata,
    video: {
      ...(input.room ? { room: input.room } : {}),
      roomJoin: Boolean(input.room),
      roomAdmin,
      roomCreate: Boolean(input.roomCreate || roomAdmin),
      roomList: Boolean(input.roomList || roomAdmin),
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      canUpdateOwnMetadata: true,
    },
  };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  const signature = createHmac('sha256', input.apiSecret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

export function livekitHttpBase(url: string): string {
  return url
    .trim()
    .replace(/^wss:/i, 'https:')
    .replace(/^ws:/i, 'http:')
    .replace(/\/+$/, '');
}

export function createLiveKitPlaygroundOffer(config: Config, input: {
  callId: string;
  identity: string;
  metadata: Record<string, unknown>;
}): LiveKitPlaygroundOffer | null {
  if (!livekitPlaygroundConfigured(config)) return null;
  const roomName = `playground-${input.callId}`;
  const token = mintLiveKitAccessToken({
    apiKey: config.LIVEKIT_API_KEY,
    apiSecret: config.LIVEKIT_API_SECRET,
    identity: input.identity,
    room: roomName,
    ttlSeconds: 300,
    metadata: JSON.stringify(input.metadata),
  });
  return {
    url: config.LIVEKIT_URL.trim(),
    token,
    roomName,
    agentName: config.LIVEKIT_AGENT_NAME.trim() || 'voice-native-experiment',
    ttsProvider: 'sarvam',
  };
}

export function livekitCreateDispatchPayload(
  offer: LiveKitPlaygroundOffer,
  metadata: Record<string, unknown>,
): { agent_name: string; room: string; metadata: string } {
  return {
    agent_name: offer.agentName,
    room: offer.roomName,
    metadata: JSON.stringify(metadata),
  };
}

export async function dispatchLiveKitPlaygroundAgent(
  config: Config,
  offer: LiveKitPlaygroundOffer,
  metadata: Record<string, unknown>,
): Promise<void> {
  if (config.APP_ENV === 'test') return;
  const adminToken = mintLiveKitAccessToken({
    apiKey: config.LIVEKIT_API_KEY,
    apiSecret: config.LIVEKIT_API_SECRET,
    identity: 'playground-dispatch',
    room: offer.roomName,
    ttlSeconds: 60,
    roomAdmin: true,
    roomCreate: true,
  });
  const res = await fetch(`${livekitHttpBase(offer.url)}/twirp/livekit.AgentDispatchService/CreateDispatch`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(livekitCreateDispatchPayload(offer, metadata)),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`livekit_dispatch_failed:${res.status}:${text.slice(0, 180)}`);
  }
}

export async function probeLiveKitCloud(config: Config): Promise<{ ok: boolean; detail: string }> {
  if (!livekitPlaygroundConfigured(config)) {
    return { ok: false, detail: 'LIVEKIT_URL, API key, or secret missing' };
  }
  const token = mintLiveKitAccessToken({
    apiKey: config.LIVEKIT_API_KEY,
    apiSecret: config.LIVEKIT_API_SECRET,
    identity: 'playground-probe',
    ttlSeconds: 60,
    roomAdmin: true,
    roomList: true,
  });
  try {
    const res = await fetch(`${livekitHttpBase(config.LIVEKIT_URL)}/twirp/livekit.RoomService/ListRooms`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    if (!res.ok) {
      const text = await res.text();
      return { ok: false, detail: `livekit_probe_failed:${res.status}:${text.slice(0, 120)}` };
    }
    return {
      ok: true,
      detail: `${config.LIVEKIT_AGENT_NAME.trim() || 'voice-native-experiment'} reachable; run the LiveKit worker separately`,
    };
  } catch (error) {
    return { ok: false, detail: (error as Error).message.slice(0, 180) };
  }
}
