import { LogController, type FastifyServerOptions } from 'fastify';

// Vercel takes a log line's level from the console method that wrote it, not from pino's JSON,
// so route each record to console.log / warn / error and lead with the message.
const LEVELS: Record<number, { label: string; write: (line: string) => void }> = {
  10: { label: 'TRACE', write: (line) => console.log(line) },
  20: { label: 'DEBUG', write: (line) => console.log(line) },
  30: { label: 'INFO', write: (line) => console.log(line) },
  40: { label: 'WARN', write: (line) => console.warn(line) },
  50: { label: 'ERROR', write: (line) => console.error(line) },
  60: { label: 'FATAL', write: (line) => console.error(line) },
};

// Fields Vercel already shows on every log row.
const NOISE = new Set(['level', 'time', 'pid', 'hostname', 'msg', 'v', 'responseTime']);

function contextValue(key: string, value: unknown): string {
  if (key === 'req' && value && typeof value === 'object') {
    const req = value as { method?: string; url?: string };
    return `${req.method ?? ''} ${req.url ?? ''}`.trim();
  }
  if (key === 'res' && value && typeof value === 'object') {
    return String((value as { statusCode?: number }).statusCode ?? '');
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function formatLogLine(raw: string): { level: number; line: string } {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { level: 30, line: raw.trimEnd() };
  }
  const level = typeof record.level === 'number' ? record.level : 30;
  const err = record.err as { message?: unknown; stack?: unknown } | undefined;
  const msg = String(record.msg ?? '');
  const context = Object.entries(record)
    .filter(([key]) => !NOISE.has(key) && key !== 'err')
    .map(([key, value]) => `${key}=${contextValue(key, value)}`);
  const parts = [`[${LEVELS[level]?.label ?? 'INFO'}] ${msg}`.trimEnd()];
  if (typeof err?.message === 'string' && err.message !== msg) parts.push(`error=${err.message}`);
  if (context.length) parts.push(context.join(' '));
  const line = parts.join(' | ');
  return { level, line: level >= 50 && typeof err?.stack === 'string' ? `${line}\n${err.stack}` : line };
}

// Vercel already records every request with its status, so only keep request lines that carry an error.
class QuietLogController extends LogController {
  override incomingRequest() {}

  override requestCompleted(...args: Parameters<LogController['requestCompleted']>) {
    if (args[0]) super.requestCompleted(...args);
  }
}

export function apiLoggerOptions(
  enabled: boolean,
): Pick<FastifyServerOptions, 'logger' | 'logController'> {
  if (!enabled) return { logger: false };
  return {
    logController: new QuietLogController(),
    logger: {
      level: 'info',
      stream: {
        write(raw: string) {
          const { level, line } = formatLogLine(raw);
          (LEVELS[level] ?? LEVELS[30]!).write(line);
        },
      },
    },
  };
}
