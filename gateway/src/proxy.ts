/**
 * The reverse proxy, and the one place where correctness is subtle.
 *
 * A harness backend refuses any /api request that fails its browser-trust
 * fence (packages/client/connection/src/api-request-trust.ts), which checks, in
 * order: Host must be loopback or a configured trustedHosts entry;
 * `sec-fetch-site: cross-site` is refused outright; and an Origin, when
 * present, must equal the Host authority. So every forwarded request here:
 *
 *   - rewrites Host to `127.0.0.1:<backend port>`, hitting the loopback branch
 *     so no backend needs a trustedHosts entry at all;
 *   - drops Origin, taking the "absent Origin is fine" branch;
 *   - passes sec-fetch-site through untouched — the browser talks to the
 *     gateway same-origin, so it is never `cross-site`.
 *
 * Cookies flow one way only. The browser's cookies are stripped and replaced
 * with the backend session cookie the supervisor holds; the backend's
 * Set-Cookie is captured and removed from the downstream response, so
 * `dsh-auth-*` never reaches a browser and cannot be replayed against another
 * tenant's port.
 *
 * Responses are piped, never buffered, so SSE and chunked streams pass through
 * live; `content-encoding` is forwarded as-is rather than decoded. Nothing is
 * injected into pages: the account entry (who am I, console, sign out) is the
 * tenant's own `ui-gateway-account` sidebar plugin reading `/__gw/whoami`.
 */

import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { LUOPAN_TOKEN_HEADER } from './luopan-deliveries.ts'
import type { ProxiedSocket, Supervisor, TenantBackend } from './supervisor.ts'

/**
 * Headers that describe one hop and must not be relayed. `connection` and
 * `upgrade` are re-added explicitly on the WebSocket path.
 */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])

/**
 * Request headers the gateway owns rather than relays. `authorization` and
 * the luopan internal token are stripped so a browser can never forge the
 * credential that lets the collector (and the gateway itself) reach a
 * backend's internal routes; the backend trusts those headers precisely
 * because this proxy guarantees no browser request carries them.
 */
const REWRITTEN = new Set(['host', 'origin', 'cookie', 'content-length', 'authorization', LUOPAN_TOKEN_HEADER])

function backendCookieHeader(backend: TenantBackend): string | undefined {
  if (backend.cookies.size === 0) return undefined
  return [...backend.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
}

/** Build the upstream request headers for one forwarded request. */
function forwardHeaders(headers: IncomingHttpHeaders, backend: TenantBackend): IncomingHttpHeaders {
  const forwarded: IncomingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || REWRITTEN.has(lower) || value === undefined) continue
    forwarded[lower] = value
  }
  forwarded.host = `127.0.0.1:${String(backend.port)}`
  const cookie = backendCookieHeader(backend)
  if (cookie !== undefined) forwarded.cookie = cookie
  const length = headers['content-length']
  if (length !== undefined) forwarded['content-length'] = length
  return forwarded
}

/**
 * Proxy one ordinary HTTP request to a tenant backend.
 * @param req - the client request.
 * @param res - the client response, owned by this call.
 * @param backend - the ready tenant backend.
 * @param supervisor - owner of the backend cookie jar and activity clock.
 * @param protectedMedia - require a fresh authorized response for each release media request.
 */
export function proxyHttp(
  req: IncomingMessage,
  res: ServerResponse,
  backend: TenantBackend,
  supervisor: Supervisor,
  protectedMedia = false,
): void {
  supervisor.touch(backend)
  // Streamed responses (SSE, chunked model output) must not wait on Nagle.
  res.socket?.setNoDelay(true)
  const headers = forwardHeaders(req.headers, backend)
  if (protectedMedia) {
    // An old account's cached response must never satisfy a new request.
    delete headers['if-none-match']
    delete headers['if-modified-since']
    delete headers['if-range']
  }
  const upstream = httpRequest({
    host: '127.0.0.1',
    port: backend.port,
    method: req.method,
    path: req.url ?? '/',
    headers,
  }, (upstreamRes) => {
    supervisor.storeCookies(backend, upstreamRes.headers['set-cookie'] ?? [])
    const downstream: Record<string, string | string[]> = {}
    for (const [name, value] of Object.entries(upstreamRes.headers)) {
      const lower = name.toLowerCase()
      // The backend session cookie stays server-side; see the module comment.
      if (HOP_BY_HOP.has(lower) || lower === 'set-cookie' || value === undefined) continue
      downstream[lower] = value
    }
    if (protectedMedia) downstream['cache-control'] = 'private, no-store'
    res.writeHead(upstreamRes.statusCode ?? 502, downstream)
    upstreamRes.pipe(res)
  })
  upstream.on('error', (error: Error) => {
    supervisor.touch(backend)
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    }
    res.end(`gateway: backend request failed: ${error.message}\n`)
  })
  req.on('aborted', () => { upstream.destroy() })
  res.on('close', () => { upstream.destroy() })
  req.pipe(upstream)
}

/**
 * Proxy one HTTP upgrade (the `/api/remote.mux` WebSocket) to a tenant
 * backend. The backend authenticates upgrades through the same fence as
 * ordinary requests, so the same header rewriting applies.
 * @param req - the upgrade request.
 * @param socket - the client socket, owned by this call.
 * @param head - bytes already read past the upgrade headers.
 * @param backend - the ready tenant backend.
 * @param supervisor - owner of the backend cookie jar and activity clock.
 */
export function proxyUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  backend: TenantBackend,
  supervisor: Supervisor,
): void {
  supervisor.touch(backend)
  backend.activeSockets += 1
  let released = false
  let proxied: ProxiedSocket | undefined
  const release = (): void => {
    if (released) return
    released = true
    if (proxied !== undefined) backend.sockets?.delete(proxied)
    backend.activeSockets = Math.max(0, backend.activeSockets - 1)
    supervisor.touch(backend)
  }
  const headers = forwardHeaders(req.headers, backend)
  headers.connection = 'Upgrade'
  headers.upgrade = req.headers.upgrade ?? 'websocket'
  const upstream = httpRequest({
    host: '127.0.0.1',
    port: backend.port,
    method: req.method,
    path: req.url ?? '/',
    headers,
  })
  socket.on('error', () => { socket.destroy() })
  socket.once('close', release)
  upstream.on('error', (error: Error) => {
    release()
    if (!socket.destroyed) {
      socket.end(`HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\ngateway: ${error.message}\n`)
    }
  })
  upstream.on('response', (upstreamRes) => {
    // The backend refused the upgrade (403/401 from its trust fence). Relay the
    // refusal instead of silently dropping the socket, so it shows in DevTools.
    release()
    const status = `HTTP/1.1 ${String(upstreamRes.statusCode ?? 502)} ${upstreamRes.statusMessage ?? ''}`.trimEnd()
    socket.end(`${status}\r\nconnection: close\r\n\r\n`)
  })
  upstream.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    supervisor.storeCookies(backend, upstreamRes.headers['set-cookie'] ?? [])
    // The HTTP server exposes its TCP upgrade socket as Duplex in its types.
    const clientSocket = socket as Socket
    clientSocket.setNoDelay(true)
    upstreamSocket.setNoDelay(true)
    upstreamSocket.on('error', () => { upstreamSocket.destroy() })
    upstreamSocket.once('close', release)
    const lines = [`HTTP/1.1 ${String(upstreamRes.statusCode ?? 101)} ${upstreamRes.statusMessage ?? 'Switching Protocols'}`]
    for (let index = 0; index < upstreamRes.rawHeaders.length; index += 2) {
      const name = upstreamRes.rawHeaders[index]
      const value = upstreamRes.rawHeaders[index + 1]
      if (name === undefined || value === undefined) continue
      if (name.toLowerCase() === 'set-cookie') continue
      lines.push(`${name}: ${value}`)
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    // Registered once the upgrade is relayed, so a planned restart can close this browser's socket with 1012.
    proxied = { client: socket, upstream: upstreamSocket }
    ;(backend.sockets ??= new Set()).add(proxied)
    if (upstreamHead.length > 0) upstreamSocket.unshift(upstreamHead)
    upstreamSocket.pipe(socket)
    socket.pipe(upstreamSocket)
  })
  if (head.length > 0) socket.unshift(head)
  upstream.end()
}
