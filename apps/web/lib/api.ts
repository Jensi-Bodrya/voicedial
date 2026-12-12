import { customerMessage } from './customer-message';

export const API = process.env.NEXT_PUBLIC_API_BASE_URL ?? '';

export class ApiError extends Error {
  constructor(message: string, public status: number, public details: string[] = []) {
    super(message);
    this.name = 'ApiError';
  }
}

type ClerkGlobal = {
  loaded?: boolean;
  load?: () => Promise<void>;
  session?: { getToken: (options?: { skipCache?: boolean }) => Promise<string | null> } | null;
};

type ClerkWindow = { Clerk?: ClerkGlobal };

function clerkGlobal(): ClerkGlobal | undefined {
  return (window as unknown as ClerkWindow).Clerk;
}

/**
 * A Clerk session token for the API, without waiting. Before Clerk has loaded, requests go out at
 * once and rely on the `__session` cookie, which the API also accepts; a 401 then waits for Clerk.
 */
async function readyToken(fresh: boolean): Promise<string | null> {
  const clerk = clerkGlobal();
  if (!clerk?.loaded) return null;
  try {
    return (await clerk.session?.getToken(fresh ? { skipCache: true } : undefined)) ?? null;
  } catch {
    return null;
  }
}

/**
 * A fresh Clerk session token, waiting up to 4 s for Clerk to load. The cookie copy is short-lived
 * and, right after sign-up, can be missing or expired; API requests cannot run Clerk's redirect
 * handshake to repair it.
 */
async function freshClerkToken(): Promise<string | null> {
  for (let wait = 0; wait < 40; wait += 1) {
    if (clerkGlobal()?.loaded) return readyToken(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

async function clerkToken(fresh: boolean): Promise<string | null> {
  if (typeof window === 'undefined' || !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) return null;
  return fresh ? freshClerkToken() : readyToken(false);
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  return request<T>(path, init);
}

/**
 * The raw response for an API path, sent with the same auth as `api()` and retried once on 401.
 * For bodies that are not JSON, such as streams and file downloads; the caller checks `ok`.
 */
export async function apiResponse(path: string, init: RequestInit = {}): Promise<Response> {
  return send(path, init, false);
}

async function send(path: string, init: RequestInit, retried: boolean): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = path.startsWith('/api/') ? await clerkToken(retried) : null;
  if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
  if (init.body != null && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  // New workspaces start in the visitor's own currency; the API reads this once, at sign-up.
  if (typeof Intl !== 'undefined') headers.set('X-Timezone', Intl.DateTimeFormat().resolvedOptions().timeZone ?? '');
  const res = await fetch(`${API}${path}`, {
    ...init,
    credentials: 'include',
    headers,
  });
  // A brand-new account can race its own workspace creation, and before Clerk loads the cookie
  // may be stale; one retry with a fresh token settles both.
  if (!retried && res.status === 401 && !init.signal?.aborted) {
    if (token) await new Promise((resolve) => setTimeout(resolve, 600));
    return send(path, init, true);
  }
  return res;
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  const res = await send(path, init, false);
  if (!res.ok) {
    const raw: unknown = await res.json().catch(() => ({}));
    const body = raw && typeof raw === 'object' ? raw as { error?: unknown; details?: unknown } : {};
    const fallback = res.status === 401 ? 'Your session has expired. Sign in again to continue.'
      : res.status === 403 ? 'You do not have permission to make this change. Ask your workspace owner for access.'
      : res.status === 429 ? 'Too many requests. Wait a moment, then try again.'
      : 'The request could not be completed. Please try again.';
    const details = Array.isArray(body.details)
      ? body.details.filter((item: unknown): item is string => typeof item === 'string').slice(0, 20)
        .map((item: string) => customerMessage(item, fallback)) : [];
    throw new ApiError(
      res.status >= 500 ? 'The server could not complete this request. Please try again.'
        : [401, 403, 429].includes(res.status) ? fallback : customerMessage(body.error, fallback),
      res.status,
      res.status >= 500 ? [] : details,
    );
  }
  // Anything that changes the workspace can move the setup guide along.
  if (typeof window !== 'undefined' && (init.method ?? 'GET').toUpperCase() !== 'GET')
    window.dispatchEvent(new Event(WORKSPACE_CHANGED));
  return res.json() as Promise<T>;
}

export const WORKSPACE_CHANGED = 'voicedial:workspace-changed';

