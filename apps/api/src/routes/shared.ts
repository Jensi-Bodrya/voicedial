import { type FastifyRequest } from 'fastify';
import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { type Role } from '@voice/contracts';
import { isShortenedNumber } from '@voice/domain';
import type { Config } from '../config.js';
export type { Db } from '@voice/database';

export const LIVE_CURSOR_OVERLAP_MS = 5000;
export const ARCHIVED = 'ARCHIVED';
export const ARCHIVED_LIST = 'archived';
export const NOT_STARTED_CAMPAIGN = [
  'DRAFT',
  'VALIDATING',
  'BLOCKED',
  'READY_FOR_APPROVAL',
  'APPROVED',
];
export const STARTED_CAMPAIGN = ['SCHEDULED', 'RUNNING', 'PAUSED'];
export const FINISHED_CAMPAIGN = ['COMPLETED', 'CANCELLED', ARCHIVED];
export const LIST_PAGE = 100;
export const isCallableNumber = (phone: string) =>
  /^\+91\d{10}$/.test(phone) || /^\+1\d{10}$/.test(phone);

/** Why a typed phone number cannot be called, in words that say how to fix it. */
export function contactPhoneProblem(raw: string, phone: string | null): string | null {
  if (!raw.trim()) return 'Enter a phone number.';
  if (isShortenedNumber(raw))
    return `"${raw.trim()}" lost its digits when a spreadsheet shortened it. Enter the full number.`;
  if (!phone)
    return 'Enter a full phone number: 10 digits, or the number with its country code, such as +1 204 555 0100.';
  if (!isCallableNumber(phone))
    return `${phone} is outside the countries VoiceDial can call (US, Canada and India).`;
  return null;
}
export const phoneLane = (phone: string) => (phone.startsWith('+91') ? 'IN' : 'US_CA');

export const COOKIE = 'voice_session';

export function numericPercentile(values: number[], quantile: number): number {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  return Math.round(sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)] ?? 0);
}

export function realtimeMediaUrl(
  config: Config,
  provider: 'browser',
  token: string,
): string | null {
  const configured = config.REALTIME_PUBLIC_WSS_URL.trim();
  const base =
    configured || (['local', 'test'].includes(config.APP_ENV) ? config.REALTIME_BASE_URL : '');
  if (!base) return null;
  const websocketBase = base
    .replace(/^http:/, 'ws:')
    .replace(/^https:/, 'wss:')
    .replace(/\/(media\/(exotel|telnyx|plivo|browser))?\/?$/, '');
  return `${websocketBase}/media/${provider}/${encodeURIComponent(token)}`;
}

export function browserRealtimeUrl(config: Config, token: string): string | null {
  return realtimeMediaUrl(config, 'browser', token);
}

export class NothingToRerun extends Error {}

export type Auth = {
  userId: string;
  email: string;
  name: string;
  organisationId: string;
  role: Role;
  clerkUserId?: string;
};

export function mustAuth(req: FastifyRequest & { auth?: Auth }): Auth {
  if (!req.auth) {
    const err = new Error('unauthenticated');
    (err as Error & { statusCode?: number }).statusCode = 401;
    throw err;
  }
  return req.auth;
}

export class BadCursor extends Error {}

/** Page size from `?limit=`, clamped to 1..200, default 50. */
export function pageLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 50;
  return Math.min(Math.floor(n), 200);
}

/** Opaque keyset cursor: base64url of [sortKey, id]. */
export function encodeCursor(key: string | number, id: string): string {
  return Buffer.from(JSON.stringify([key, id])).toString('base64url');
}

export function decodeCursor(raw: unknown): [string | number, string] | undefined {
  if (raw === undefined || raw === '') return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      (typeof parsed[0] === 'string' || typeof parsed[0] === 'number') &&
      typeof parsed[1] === 'string'
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    // fall through
  }
  throw new BadCursor('invalid_cursor');
}

/** Keyset page over rows fetched with limit + 1. */
export function toPage<T extends { id: string }>(
  rows: T[],
  limit: number,
  key: (row: T) => string | number,
): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: rows.length > limit && last ? encodeCursor(key(last), last.id) : null,
  };
}

/**
 * Parse `?limit&cursor` and send 400 for a malformed cursor.
 * Returns undefined when the reply has been sent.
 */
export function readPage(
  query: unknown,
  reply: { code: (n: number) => { send: (b: unknown) => unknown } },
): { limit: number; cursor: [string | number, string] | undefined } | undefined {
  const q = (query ?? {}) as { limit?: unknown; cursor?: unknown };
  try {
    return { limit: pageLimit(q.limit), cursor: decodeCursor(q.cursor) };
  } catch (err) {
    if (err instanceof BadCursor) {
      reply.code(400).send({ error: 'invalid_cursor' });
      return undefined;
    }
    throw err;
  }
}

/** Row-value predicate `(sort, id) < cursor` for a descending keyset. */
export function keysetBefore(
  sortCol: AnyColumn | SQL,
  idCol: AnyColumn,
  cursor: [string | number, string] | undefined,
): SQL | undefined {
  if (!cursor) return undefined;
  const [key, id] = cursor;
  return typeof key === 'number'
    ? sql`(${sortCol}, ${idCol}) < (${key}, ${id})`
    : sql`(${sortCol}, ${idCol}) < (${key}::timestamptz, ${id})`;
}

/** Exact (microsecond) created_at text, for cursors. */
export const tsText = (col: AnyColumn) => sql<string>`${col}::text`;
