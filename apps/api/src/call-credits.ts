import { createId } from '@voice/contracts';
import { callCreditHold, creditAccount, creditLedger, type createDb } from '@voice/database';
import { and, eq, sql } from 'drizzle-orm';

export const CREDIT_UNITS = 60;
export const CALL_CREDITS_PER_MINUTE = 5;
// Integer units avoid rounding a fractional credit on every call.
const UNITS_PER_SECOND = CALL_CREDITS_PER_MINUTE;
type Db = ReturnType<typeof createDb>['db'];
export type CreditTx = Parameters<Parameters<Db['transaction']>[0]>[0];
export class InsufficientCallCredits extends Error {
  statusCode = 402;
  constructor() {
    super('Insufficient available credits to place a call. Buy credits in Numbers & credits.');
  }
}

export async function reserveCallCredits(
  tx: CreditTx,
  organisationId: string,
  callId: string,
  maxSeconds: number,
) {
  const [account] = await tx
    .select()
    .from(creditAccount)
    .where(eq(creditAccount.organisationId, organisationId))
    .for('update');
  const [existing] = await tx
    .select()
    .from(callCreditHold)
    .where(
      and(eq(callCreditHold.callId, callId), eq(callCreditHold.organisationId, organisationId)),
    );
  if (existing) return existing.reservedUnits / existing.unitsPerSecond;
  const seconds = Math.min(
    Math.floor(maxSeconds),
    Math.floor((account?.balanceUnits ?? 0) / UNITS_PER_SECOND),
  );
  if (seconds < 1) throw new InsufficientCallCredits();
  const units = seconds * UNITS_PER_SECOND;
  await tx
    .insert(callCreditHold)
    .values({ callId, organisationId, reservedUnits: units, unitsPerSecond: UNITS_PER_SECOND });
  await tx
    .update(creditAccount)
    .set({ balanceUnits: sql`${creditAccount.balanceUnits} - ${units}` })
    .where(eq(creditAccount.organisationId, organisationId));
  await tx
    .insert(creditLedger)
    .values({
      id: createId('cl'),
      organisationId,
      amountUnits: -units,
      reference: `call-reserve:${callId}`,
    });
  return seconds;
}

// Only pass final duration from a signed webhook or an authenticated call detail response.
// A missing duration leaves the reservation intact for reconciliation.
export async function settleCallCredits(tx: CreditTx, callId: string, durationSeconds: number) {
  if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 0)
    throw new Error('invalid_call_duration');
  const [hold] = await tx
    .select()
    .from(callCreditHold)
    .where(eq(callCreditHold.callId, callId))
    .for('update');
  if (!hold || hold.settledAt) return;
  const units = durationSeconds * hold.unitsPerSecond;
  if (!Number.isSafeInteger(units)) throw new Error('invalid_call_duration');
  const returnedUnits = hold.reservedUnits - units;
  // Record actual usage even if the carrier overruns the requested duration limit.
  // A negative available balance blocks subsequent reservations until replenished.
  await tx
    .update(creditAccount)
    .set({ balanceUnits: sql`${creditAccount.balanceUnits} + ${returnedUnits}` })
    .where(eq(creditAccount.organisationId, hold.organisationId));
  await tx
    .insert(creditLedger)
    .values({
      id: createId('cl'),
      organisationId: hold.organisationId,
      amountUnits: returnedUnits,
      reference: `call-settle:${callId}`,
    });
  await tx
    .update(callCreditHold)
    .set({ billedUnits: units, durationSeconds, settledAt: new Date() })
    .where(eq(callCreditHold.callId, callId));
}

export function confirmedStartRejection(error: unknown): boolean {
  // Network failures and 5xx responses may have accepted the call. Keep their hold.
  const match = /(?:request_failed|start_failed):(4\d\d)\b/.exec(
    error instanceof Error ? error.message : '',
  );
  return Boolean(match && !['408', '409'].includes(match[1]!));
}

// Customer-safe reason from a provider start error such as `telnyx_request_failed:403:D13:Destination not allowed`.
export function startFailureReason(error: unknown): string | null {
  const message = error instanceof Error ? error.message : '';
  const match = /^[a-z]+_request_failed:\d{3}:([^:]*):(.+)$/.exec(message);
  const title = match?.[2]
    ?.replace(/telnyx|telynx|plivo|exotel/gi, 'provider')
    .trim();
  if (!title) return null;
  return match![1] ? `${title} (code ${match![1]})` : title;
}

const START_FAILURE_HINTS: Record<string, string> = {
  '401': 'the API key is missing, wrong or revoked',
  '10010':
    'the account or API key is not allowed to place this call: check the key belongs to the account that owns the connection and caller ID, the account is verified with balance, and the outbound voice profile allows this destination country',
};

// Operator-facing log line, e.g. "Test call could not start: telnyx returned HTTP 403, code 10010 (Authorization failed). Likely cause: ...".
export function startFailureLogMessage(provider: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const match = /^[a-z]+_(?:request|start)_failed:(\d{3})(?::([^:]*):(.*))?$/.exec(message);
  if (!match) return `Test call could not start on ${provider}: ${message}`;
  const [, status, code = '', text = ''] = match;
  const hint = START_FAILURE_HINTS[code] ?? START_FAILURE_HINTS[status!];
  return [
    `Test call could not start: ${provider} returned HTTP ${status}${code ? `, code ${code}` : ''}${text ? ` (${text})` : ''}.`,
    hint ? `Likely cause: ${hint}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}
