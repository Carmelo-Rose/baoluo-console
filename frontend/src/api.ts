let revision = '';
let unauthorized: () => void = () => {};
export function onUnauthorized(handler: () => void) { unauthorized = handler; }
export function clearRevision() { revision = ''; }
export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}
export async function api<T = unknown>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  const isWrite = options.method && !['GET', 'HEAD'].includes(options.method);
  if (path.startsWith('/api/baoluo/') && isWrite && revision) headers.set('if-match', revision);
  const response = await fetch(path, { ...options, headers, credentials: 'same-origin' });
  if (response.headers.get('etag') && path.startsWith('/api/baoluo/')) revision = response.headers.get('etag')!;
  const text = await response.text();
  let body: any;
  try { body = text ? JSON.parse(text) : null; } catch { body = { error: text }; }
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/api/auth/')) unauthorized();
    throw new ApiError(body?.detail || body?.error || `HTTP ${response.status}`, response.status);
  }
  return body as T;
}
export function send<T = unknown>(method: string, path: string, body?: unknown) {
  return api<T>(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
