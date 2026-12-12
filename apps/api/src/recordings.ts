import { and, eq } from 'drizzle-orm';
import { createId } from '@voice/contracts';
import { providerSession, recording, type createDb } from '@voice/database';
import type { Config } from './config.js';

type Db = ReturnType<typeof createDb>['db'];
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Where a call's audio lives at the provider, as kept in `recording.object_key`. */
export interface RecordingRef {
  provider: string;
  objectKey: string;
  durationMs?: number | null;
}

/**
 * A Telnyx recording is found again by its id or, when the event carried none, by the call
 * session; the download links in the event expire within minutes, so they are never kept as the key.
 */
export function telnyxRecordingKey(payload: Record<string, unknown>): string | null {
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
  const id = text(payload.recording_id);
  if (id) return `id:${id}`;
  const session = text(payload.call_session_id);
  return session ? `session:${session}` : null;
}

/** One recording per call: a repeated callback updates it rather than adding another. */
export async function saveRecording(
  tx: Tx,
  row: { callId: string; organisationId: string } & RecordingRef & { codec?: string },
) {
  const values = {
    provider: row.provider,
    objectKey: row.objectKey,
    durationMs: row.durationMs ?? null,
    codec: row.codec ?? 'wav',
  };
  const [existing] = await tx
    .select({ id: recording.id })
    .from(recording)
    .where(eq(recording.callId, row.callId));
  if (existing) {
    await tx.update(recording).set(values).where(eq(recording.id, existing.id));
    return;
  }
  await tx.insert(recording).values({
    id: createId('rec'),
    callId: row.callId,
    organisationId: row.organisationId,
    ...values,
  });
}

/**
 * The call's recording, if the provider saved one. Calls from before recordings were stored in
 * their own table still carry the provider's callback on the provider session.
 */
export function recordingRef(
  rec: typeof recording.$inferSelect | undefined,
  session: typeof providerSession.$inferSelect | undefined,
): RecordingRef | null {
  if (rec) return { provider: rec.provider, objectKey: rec.objectKey, durationMs: rec.durationMs };
  const saved = session?.rawConfigJson?.recording;
  if (!session || !saved || typeof saved !== 'object') return null;
  const fields = saved as Record<string, unknown>;
  if (session.provider === 'plivo' && typeof fields.url === 'string' && fields.url)
    return { provider: 'plivo', objectKey: fields.url };
  if (session.provider === 'telnyx') {
    const key = telnyxRecordingKey(fields);
    return key ? { provider: 'telnyx', objectKey: key } : null;
  }
  return null;
}

export async function findRecording(
  db: Db,
  organisationId: string,
  callId: string,
): Promise<RecordingRef | null> {
  const [[rec], [session]] = await Promise.all([
    db
      .select()
      .from(recording)
      .where(and(eq(recording.callId, callId), eq(recording.organisationId, organisationId))),
    db
      .select()
      .from(providerSession)
      .where(
        and(
          eq(providerSession.callId, callId),
          eq(providerSession.organisationId, organisationId),
        ),
      ),
  ]);
  return recordingRef(rec, session);
}

/** Providers whose recordings the call page can play. */
export const PLAYABLE_PROVIDERS = ['plivo', 'telnyx'];

type TelnyxRecording = { download_urls?: { wav?: string; mp3?: string } };

/**
 * A link the browser can play right now. Plivo's recording URL is stable; Telnyx links are
 * signed and short-lived, so a fresh one is asked for each time.
 */
export async function playbackUrl(
  config: Config,
  ref: RecordingRef,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  if (ref.provider === 'plivo') return /^https:\/\//.test(ref.objectKey) ? ref.objectKey : null;
  if (ref.provider !== 'telnyx' || !config.TELNYX_API_KEY) return null;
  const split = ref.objectKey.indexOf(':');
  const kind = ref.objectKey.slice(0, split);
  const value = ref.objectKey.slice(split + 1);
  if (split < 0 || !value) return null;
  const path =
    kind === 'id'
      ? `/recordings/${encodeURIComponent(value)}`
      : kind === 'session'
        ? `/recordings?filter[call_session_id]=${encodeURIComponent(value)}&page[size]=1`
        : null;
  if (!path) return null;
  const res = await fetcher(`https://api.telnyx.com/v2${path}`, {
    headers: { Authorization: `Bearer ${config.TELNYX_API_KEY}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`telnyx_recording_lookup_failed:${res.status}`);
  const json = (await res.json()) as { data?: TelnyxRecording | TelnyxRecording[] };
  const found = Array.isArray(json.data) ? json.data[0] : json.data;
  return found?.download_urls?.wav || found?.download_urls?.mp3 || null;
}
