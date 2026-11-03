import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, send, clearRevision, onUnauthorized, ApiError } from '../src/api';
beforeEach(() => clearRevision());
afterEach(() => vi.restoreAllMocks());
it('sends the server revision on writes, keeps cookies on the same origin, and does not retry conflicts', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('{"users":[]}', { headers: { etag: '"revision-a"' } }))
    .mockResolvedValueOnce(new Response('{"detail":"配置已改变"}', { status: 409 }));
  await api('/api/baoluo/roles');
  await expect(send('PUT', '/api/baoluo/users/member', { role: 'leader' })).rejects.toMatchObject({ status: 409 });
  expect(fetcher).toHaveBeenCalledTimes(2);
  const options = fetcher.mock.calls[1][1]!;
  expect(new Headers(options.headers).get('if-match')).toBe('"revision-a"');
  expect(new Headers(options.headers).get('authorization')).toBeNull();
  expect(options.credentials).toBe('same-origin');
});
it('invalidates management state on expired API sessions and retains login error messages', async () => {
  const expired = vi.fn(); onUnauthorized(expired);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"detail":"用户名或密码错误"}', { status: 401 }));
  await expect(send('POST', '/api/auth/login', {})).rejects.toBeInstanceOf(ApiError);
  expect(expired).not.toHaveBeenCalled();
  await expect(api('/api/projects')).rejects.toThrow('用户名或密码错误');
  expect(expired).toHaveBeenCalledOnce();
});
it('uses an explicitly bound revision even if another API request updated the shared revision', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('{}', { headers: { etag: '"model-draft"' } }))
    .mockResolvedValueOnce(new Response('{}', { headers: { etag: '"other-page"' } }))
    .mockResolvedValueOnce(new Response('{}', { headers: { etag: '"saved"' } }));
  let displayedRevision: string | null = null;
  await api('/api/baoluo/models', { onRevision: value => { displayedRevision = value; } });
  await api('/api/baoluo/roles');
  await api('/api/baoluo/models/route', { method: 'PUT', headers: { 'if-match': displayedRevision! }, body: '{}' });
  expect(new Headers(fetcher.mock.calls[2]![1]!.headers).get('if-match')).toBe('"model-draft"');
});
