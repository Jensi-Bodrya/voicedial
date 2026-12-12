import { describe, expect, it, vi } from 'vitest';
import { OrderedWriter, TtlCache, cachedLoader } from './call-context.js';

describe('per-call runtime cache', () => {
  it('loads once per call, expires, and does not cache failures', async () => {
    const cache = new TtlCache<Promise<string>>(1000);
    const load = vi.fn(async (key: string) => {
      if (key === 'bad') throw new Error('not_found');
      return `ctx:${key}`;
    });
    const get = cachedLoader(cache, load);
    const [a, b] = await Promise.all([get('call_1'), get('call_1')]);
    expect([a, b]).toEqual(['ctx:call_1', 'ctx:call_1']);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(get('bad')).rejects.toThrow('not_found');
    await expect(get('bad')).rejects.toThrow('not_found');
    expect(load).toHaveBeenCalledTimes(3);
    expect(cache.get('call_1', Date.now() + 2000)).toBeUndefined();
  });

  it('evicts the oldest entry when full', () => {
    const cache = new TtlCache<number>(60_000, 2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    expect([cache.get('a'), cache.get('b'), cache.get('c')]).toEqual([undefined, 2, 3]);
  });
});

describe('ordered background writes', () => {
  it('applies a call’s writes in order even when earlier ones are slower', async () => {
    const writer = new OrderedWriter();
    const order: number[] = [];
    void writer.enqueue('call_1', async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push(1);
    });
    void writer.enqueue('call_1', async () => {
      order.push(2);
    });
    await writer.flush('call_1');
    expect(order).toEqual([1, 2]);
  });

  it('keeps going after a failed write', async () => {
    const writer = new OrderedWriter();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const done: string[] = [];
    void writer.enqueue('c', async () => {
      throw new Error('db down');
    });
    await writer.enqueue('c', async () => {
      done.push('second');
    });
    expect(done).toEqual(['second']);
    spy.mockRestore();
  });
});
