let revision = '';
let unauthorized: () => void = () => {};
export function onUnauthorized(handler: () => void) { unauthorized = handler; }
export function clearRevision() { revision = ''; }
export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}
export interface ApiOptions extends RequestInit {
  /** Receives the successful response revision for consumers that bind edits to displayed data. */
  onRevision?: (revision: string | null) => void;
}
export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const { onRevision, ...request } = options;
  const headers = new Headers(request.headers);
  const isWrite = request.method && !['GET', 'HEAD'].includes(request.method);
  if (path.startsWith('/api/baoluo/') && isWrite && revision && !headers.has('if-match')) headers.set('if-match', revision);
  const response = await fetch(path, { ...request, headers, credentials: 'same-origin' });
  if (response.headers.get('etag') && path.startsWith('/api/baoluo/')) revision = response.headers.get('etag')!;
  const text = await response.text();
  let body: any;
  try { body = text ? JSON.parse(text) : null; } catch { body = { error: text }; }
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/api/auth/')) unauthorized();
    throw new ApiError(body?.detail || body?.error || `HTTP ${response.status}`, response.status);
  }
  onRevision?.(response.headers.get('etag'));
  return body as T;
}
export function send<T = unknown>(method: string, path: string, body?: unknown) {
  return api<T>(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
