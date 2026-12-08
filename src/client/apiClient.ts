import { standaloneApiFetch } from './standaloneRuntime';

let memoryToken: string | null = null;
let standaloneMode =
  typeof window !== 'undefined' &&
  (window.location.protocol === 'file:' ||
    Boolean((window as unknown as { __KAALZ_STANDALONE__?: boolean }).__KAALZ_STANDALONE__));

export function isStandaloneMode(): boolean {
  return standaloneMode;
}

export function setStandaloneMode(enabled: boolean): void {
  standaloneMode = enabled;
}

export function setAuthToken(token: string | null): void {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  return memoryToken;
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  if (standaloneMode) {
    return standaloneApiFetch<T>(path, options);
  }

  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (memoryToken) {
    headers.set('Authorization', `Bearer ${memoryToken}`);
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...options,
      headers,
    });
  } catch (err) {
    // If the session bootstrap cannot reach a backend (e.g. static HTML hosting), switch to standalone mode
    if (path === '/api/auth/workspace-session') {
      standaloneMode = true;
      return standaloneApiFetch<T>(path, options);
    }
    throw err;
  }

  const contentType = res.headers.get('content-type') ?? '';
  if (
    path === '/api/auth/workspace-session' &&
    (!res.ok || !contentType.includes('application/json'))
  ) {
    standaloneMode = true;
    return standaloneApiFetch<T>(path, options);
  }

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const errData = (await res.json()) as { error?: string };
      if (errData?.error) message = errData.error;
    } catch {
      // ignore non-json error body
    }
    throw new Error(message);
  }

  return (await res.json()) as T;
}
