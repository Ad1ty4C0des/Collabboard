import type { ErrorCode } from '@collabboard/shared';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type Options = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  mutationId?: string;
  signal?: AbortSignal;
};

const NO_REFRESH = [
  '/auth/login',
  '/auth/register',
  '/auth/refresh',
  '/auth/logout',
  '/auth/guest',
];

let refreshing: Promise<boolean> | null = null;
let onSessionExpired: () => void = () => {};
export function setSessionExpiredHandler(handler: () => void): void {
  onSessionExpired = handler;
}

/** One refresh at a time per tab; every caller waits for the same promise. */
export function refreshSession(): Promise<boolean> {
  refreshing ??= fetch('/api/auth/refresh', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
    // 409 REFRESH_RACE: another tab already rotated the token and the browser has the new cookie.
    .then((res) => res.ok || res.status === 409)
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

export async function api<T>(path: string, options: Options = {}, isRetry = false): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  const init: RequestInit = { method, credentials: 'include', headers, signal: options.signal };
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body ?? {});
  }
  if (options.mutationId) headers['X-Client-Mutation-Id'] = options.mutationId;

  const res = await fetch(`/api${path}`, init);
  if (res.status === 204) return undefined as T;
  const json: unknown = await res.json().catch(() => null);
  if (res.ok) return json as T;

  if (res.status === 401 && !isRetry && !NO_REFRESH.includes(path)) {
    if (await refreshSession()) return api<T>(path, options, true);
    onSessionExpired();
  }
  const error = (json as { error?: { code: ErrorCode; message: string; details?: unknown } } | null)
    ?.error;
  throw new ApiError(
    res.status,
    error?.code ?? 'INTERNAL',
    error?.message ?? res.statusText,
    error?.details,
  );
}
