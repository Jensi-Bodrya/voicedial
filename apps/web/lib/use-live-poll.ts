'use client';

import { useEffect, useRef } from 'react';

/**
 * Asks for changes while `active`, one request at a time. Slows down while nothing is changing
 * and stops while the tab is hidden, so an open page costs little and a forgotten one costs nothing.
 * `poll` returns whether anything changed.
 */
export function useLivePoll(
  poll: () => Promise<boolean>,
  active: boolean,
  { fastMs = 2500, slowMs = 10_000 }: { fastMs?: number; slowMs?: number } = {},
) {
  const latest = useRef(poll);
  latest.current = poll;
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait = fastMs;
    const run = async () => {
      timer = undefined;
      if (stopped || running || document.hidden) return;
      running = true;
      let changed = false;
      try {
        changed = await latest.current();
      } catch {
        // The next round tries again.
      }
      running = false;
      if (stopped) return;
      wait = changed ? fastMs : Math.min(wait * 1.5, slowMs);
      timer = setTimeout(run, wait);
    };
    const onVisibility = () => {
      if (document.hidden) {
        clearTimeout(timer);
        timer = undefined;
      } else if (!timer && !running) {
        wait = fastMs;
        void run();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    void run();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, fastMs, slowMs]);
}
