import { useCallback, useEffect, useState } from 'react';

export type Role = 'seller' | 'bidder' | 'admin';
export type User = { id: string; email: string; name: string; role: Role; status: 'active' | 'suspended' };

const TOKEN_KEY = 'token';
export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (token: string | null) =>
  token ? localStorage.setItem(TOKEN_KEY, token) : localStorage.removeItem(TOKEN_KEY);

/** A random id for this browser. It helps to notice one person using several accounts. */
function deviceId(): string {
  let id = localStorage.getItem('device');
  if (!id) {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6]! & 0x0f) | 0x40; // the format of a random UUID
    b[8] = (b[8]! & 0x3f) | 0x80;
    id = [...b].map((n) => n.toString(16).padStart(2, '0')).join('').replace(/(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
    localStorage.setItem('device', id);
  }
  return id;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = getToken();
  const file = options.body instanceof Blob ? options.body : null;
  const res = await fetch(`/api${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(path.startsWith('/auth/') && { 'X-Device-Id': deviceId() }),
      ...(options.body !== undefined && { 'Content-Type': file ? file.type : 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: file ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error?.message ?? 'The server did not respond properly', data?.error?.code);
  return data as T;
}

/** Loads now and then every few seconds. An answer for an older request is ignored. */
export function usePolling<T>(path: string, everyMs = 5000) {
  const [state, setState] = useState<{ path: string; data: T | null; error: string }>({ path, data: null, error: '' });
  const load = useCallback(
    () =>
      api<T>(path).then(
        (data) => setState({ path, data, error: '' }),
        (err) => setState((s) => ({ path, data: s.path === path ? s.data : null, error: (err as Error).message })),
      ),
    [path],
  );
  useEffect(() => {
    void load();
    const timer = setInterval(load, everyMs);
    return () => clearInterval(timer);
  }, [load, everyMs]);
  return { data: state.path === path ? state.data : null, error: state.error, reload: load };
}
