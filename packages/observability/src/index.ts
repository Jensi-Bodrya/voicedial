import { trace, SpanStatusCode, context, propagation } from '@opentelemetry/api';

export const EVENT_NAMES = {
  callReserved: 'call.reserved',
  callStarted: 'call.started',
  callTurn: 'call.turn.completed',
  campaignPaused: 'campaign.paused',
  optOut: 'contact.opted_out',
  reviewCompleted: 'call.reviewed',
} as const;

export function getTracer(name = 'voice-platform') {
  return trace.getTracer(name);
}

export async function withSpan<T>(name: string, attrs: Record<string, string | number | boolean>, fn: () => Promise<T>): Promise<T> {
  const tracer = getTracer();
  return tracer.startActiveSpan(name, async (span) => {
    for (const [k, v] of Object.entries(attrs)) span.setAttribute(k, v);
    try {
      const result = await fn();
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
      span.recordException(err as Error);
      throw err;
    } finally {
      span.end();
    }
  });
}

export function currentTraceId(): string {
  return trace.getSpan(context.active())?.spanContext().traceId ?? 'untraced';
}

export function injectTrace<T extends Record<string, string>>(carrier: T): T {
  propagation.inject(context.active(), carrier);
  return carrier;
}

export function redactTraceAttrs(input: Record<string, unknown>): Record<string, string> {
  const blocked = ['phone', 'secret', 'password', 'recording_url', 'token'];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (blocked.some((b) => k.toLowerCase().includes(b))) continue;
    if (v === undefined || v === null) continue;
    out[k] = String(v);
  }
  return out;
}
