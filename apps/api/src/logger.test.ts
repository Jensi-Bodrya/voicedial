import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { apiLoggerOptions, formatLogLine } from './logger.js';

describe('api logger', () => {
  afterEach(() => vi.restoreAllMocks());

  it('leads with the level and message and drops fields Vercel already shows', () => {
    const { level, line } = formatLogLine(
      JSON.stringify({ level: 40, time: 1, pid: 8, hostname: 'h', reqId: 'req-3', callId: 'call_1', msg: 'Test call could not start' }),
    );
    expect(level).toBe(40);
    expect(line).toBe('[WARN] Test call could not start | reqId=req-3 callId=call_1');
  });

  it('shortens request and response objects and keeps the error message', () => {
    const { line } = formatLogLine(
      JSON.stringify({
        level: 50,
        msg: 'boom',
        req: { method: 'POST', url: '/api/v1/calls/test', remoteAddress: '127.0.0.1' },
        res: { statusCode: 500 },
        err: { message: 'db down', stack: 'Error: db down\n    at x' },
      }),
    );
    expect(line).toBe('[ERROR] boom | error=db down | req=POST /api/v1/calls/test res=500\nError: db down\n    at x');
  });

  it('writes each level through the console method Vercel maps to that level', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = Fastify(apiLoggerOptions(true));
    app.get('/ok', async () => ({ ok: true }));
    app.get('/boom', async () => {
      throw new Error('kaboom');
    });
    await app.ready();
    app.log.info('hello');
    app.log.warn('careful');
    app.log.fatal('dead');
    await app.inject('/ok');
    await app.inject('/boom');
    await app.close();

    expect(log.mock.calls.map(([line]) => line)).toEqual(['[INFO] hello']);
    expect(warn.mock.calls.map(([line]) => line)).toEqual(['[WARN] careful']);
    const errors = error.mock.calls.map(([line]) => String(line).split('\n')[0] ?? '');
    expect(errors[0]).toBe('[FATAL] dead');
    // The unhandled 500 is still reported even though routine request lines are dropped.
    expect(errors.some((line) => line.startsWith('[ERROR] kaboom') && line.includes('req=GET /boom'))).toBe(true);
  });
});
