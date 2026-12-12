'use client';

import { useCallback, useRef, useState } from 'react';
import useSWR, { type SWRConfiguration } from 'swr';
import { api, ApiError } from './api';

/** The message to show for a failed request. */
export function errorMessage(
  error: unknown,
  fallback = 'Something went wrong. Please try again.',
): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

/**
 * Data from an API path, cached across pages: the same path asked for twice shares one request,
 * a page opened again shows what it had while it checks for changes, and the tab coming back into
 * focus checks too. Pass `null` to wait (for example until an id is known).
 */
export function useApi<T>(path: string | null, options?: SWRConfiguration<T>) {
  const result = useSWR<T>(path, (key: string) => api<T>(key), {
    revalidateOnFocus: true,
    shouldRetryOnError: false,
    ...options,
  });
  return {
    ...result,
    /** True only on the first load of this path, not while revalidating cached data. */
    loading: result.isLoading,
    errorText: result.error ? errorMessage(result.error) : '',
  };
}

/**
 * Runs one change at a time: `busy` while it runs, `error` if it failed, `message` for a success note.
 * `run` resolves to the action's result, or undefined if it failed.
 */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const running = useRef(false);
  const run = useCallback(
    async <R>(
      action: () => Promise<R>,
      success?: string | ((result: R) => string),
    ): Promise<R | undefined> => {
      if (running.current) return undefined;
      running.current = true;
      setBusy(true);
      setError('');
      setMessage('');
      try {
        const result = await action();
        if (success) setMessage(typeof success === 'function' ? success(result) : success);
        return result;
      } catch (caught) {
        setError(errorMessage(caught));
        return undefined;
      } finally {
        running.current = false;
        setBusy(false);
      }
    },
    [],
  );
  return { busy, error, message, run, setError, setMessage };
}

/**
 * "Load more" for a paged list whose first page comes from `useApi`. Pages after the first are
 * kept here and dropped whenever the first page changes (a revalidation or a mutate).
 */
export function useLoadMore<T>(
  path: string,
  key: string,
  first: ({ nextCursor?: string | null } & Record<string, unknown>) | undefined,
) {
  const [more, setMore] = useState<{ base: unknown; items: T[]; cursor: string | null }>({
    base: undefined,
    items: [],
    cursor: null,
  });
  const [busy, setBusy] = useState(false);
  const current =
    more.base === first
      ? more
      : { base: first, items: [] as T[], cursor: first?.nextCursor ?? null };
  const loadMore = useCallback(async () => {
    if (!current.cursor || busy) return;
    setBusy(true);
    try {
      const sep = path.includes('?') ? '&' : '?';
      const page = await api<Record<string, unknown> & { nextCursor?: string | null }>(
        `${path}${sep}cursor=${encodeURIComponent(current.cursor)}`,
      );
      setMore({
        base: first,
        items: [...current.items, ...((page[key] as T[]) ?? [])],
        cursor: page.nextCursor ?? null,
      });
    } finally {
      setBusy(false);
    }
  }, [busy, current, first, key, path]);
  return { items: current.items, hasMore: Boolean(current.cursor), busy, loadMore };
}
