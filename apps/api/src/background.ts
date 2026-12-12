import { waitUntil } from '@vercel/functions';

const running = new Set<Promise<unknown>>();

/**
 * Work that should outlive the HTTP response. On Vercel a function freezes as soon as it
 * responds, so a bare floating promise can stall until the next request; waitUntil keeps it running.
 */
export function background(task: () => Promise<unknown>, label: string): void {
  const work = task()
    .catch((err) => console.error(`${label}_failed`, (err as Error).message))
    .finally(() => running.delete(work));
  running.add(work);
  waitUntil(work);
}

/** Resolves once everything started so far has finished. For tests and shutdown. */
export async function backgroundSettled(): Promise<void> {
  while (running.size) await Promise.all([...running]);
}
