/**
 * Per-call memory for the live turn path. A call's agent version, knowledge and variables never
 * change mid-call, so the turn loop reads them once instead of making several database round
 * trips (to a far-away region) on every caller turn.
 */
export class TtlCache<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 2000,
  ) {}

  get(key: string, now = Date.now()): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, now = Date.now()): void {
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }
}

/** Load once per key even when turns race; failures are not cached. */
export function cachedLoader<T>(cache: TtlCache<Promise<T>>, load: (key: string) => Promise<T>) {
  return (key: string): Promise<T> => {
    const hit = cache.get(key);
    if (hit) return hit;
    const pending = load(key).catch((error) => {
      cache.delete(key);
      throw error;
    });
    cache.set(key, pending);
    return pending;
  };
}

/**
 * Background writes per call, applied in order. Turn N's dialogue state must never land after
 * turn N+1's, but the caller shouldn't wait for either.
 */
export class OrderedWriter {
  private readonly tails = new Map<string, Promise<void>>();

  enqueue(key: string, write: () => Promise<void>): Promise<void> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous
      .then(write)
      .catch((error) => console.error('background_write_failed', key, (error as Error).message));
    this.tails.set(key, next);
    void next.finally(() => {
      if (this.tails.get(key) === next) this.tails.delete(key);
    });
    return next;
  }

  /** Wait for everything queued for a call, e.g. before it is marked ended. */
  flush(key: string): Promise<void> {
    return this.tails.get(key) ?? Promise.resolve();
  }
}
