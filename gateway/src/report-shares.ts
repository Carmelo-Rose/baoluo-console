/**
 * Tenant-to-tenant report copy:
 *
 *   POST /__gw/internal/report-shares
 *   Authorization: Bearer <DSH_GATEWAY_SHARE_TOKEN>
 *   { recipients: ["<login>", ...], report: { id, title, payload } }
 *
 * The gateway answers this on its own listen port. Only a loopback client is
 * served; any other source gets the same 404 as the other internal routes.
 * The sender is the login name the bearer token was minted for. The body
 * cannot name a sender. Each recipient is delivered, or refused, on its own:
 * the gateway starts that recipient's backend the way luopan delivery does,
 * then POSTs to that backend's `/__share/internal/deliveries` with that
 * backend's handshake cookie and `Authorization: Bearer` set to the token
 * minted for the recipient's current launch.
 */

import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import type { GatewayConfig } from './config.ts'
import { BODY_TOO_LARGE, readBody, sendPayloadTooLarge } from './http-body.ts'
import { authenticateShareToken, currentShareToken } from './share-token.ts'
import type { Supervisor, TenantBackend } from './supervisor.ts'
import { loadUsers } from './users.ts'

export const REPORT_SHARES_PATH = '/__gw/internal/report-shares'

/** Tenant backend route that accepts one copied report. The host plugin owns it. */
export const BACKEND_SHARE_PATH = '/__share/internal/deliveries'

/** Suggested cap: a report copy, not a file upload. */
const MAX_BODY_BYTES = 2 * 1024 * 1024

const BACKEND_TIMEOUT_MS = 30_000

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

interface ShareReport {
  readonly id: string
  readonly title: string
  readonly payload: unknown
}

interface ShareRequest {
  readonly recipients: readonly string[]
  readonly report: ShareReport
}

interface ShareResult {
  readonly name: string
  readonly ok: boolean
  readonly error: string
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.byteLength),
  })
  res.end(body)
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer ([^\s]+)$/iu.exec(header.trim())
  return match?.[1]
}

function parseShare(raw: string): ShareRequest | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const { recipients, report } = parsed as Record<string, unknown>
  if (!Array.isArray(recipients)) return undefined
  if (typeof report !== 'object' || report === null || Array.isArray(report)) return undefined
  const names: string[] = []
  const seen = new Set<string>()
  for (const name of recipients) {
    if (typeof name !== 'string') return undefined
    if (seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  const card = report as Record<string, unknown>
  if (typeof card.id !== 'string' || typeof card.title !== 'string' || !Object.hasOwn(card, 'payload')) return undefined
  // The recipient schema rejects any extra report field, so keep only these three.
  return { recipients: names, report: { id: card.id, title: card.title, payload: card.payload } }
}

/** POST one copy to the recipient backend. Resolves with the status, or rejects on transport failure. */
function postToRecipient(backend: TenantBackend, payload: string, token: string): Promise<number> {
  backend.activeSockets += 1
  return new Promise<number>((settle, fail) => {
    const headers: Record<string, string> = {
      host: `127.0.0.1:${String(backend.port)}`,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(payload)),
    }
    if (backend.cookies.size > 0) {
      headers.cookie = [...backend.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    }
    const upstream = httpRequest({
      host: '127.0.0.1',
      port: backend.port,
      method: 'POST',
      path: BACKEND_SHARE_PATH,
      headers,
    }, (res) => {
      res.resume()
      res.once('aborted', () => { fail(new Error('backend response aborted')) })
      res.once('error', fail)
      res.once('close', () => { if (!res.complete) fail(new Error('backend response closed early')) })
      res.once('end', () => { settle(res.statusCode ?? 502) })
    })
    upstream.setTimeout(BACKEND_TIMEOUT_MS, () => {
      upstream.destroy(new Error('backend share timed out'))
    })
    upstream.once('error', fail)
    upstream.end(payload)
  }).finally(() => {
    backend.activeSockets = Math.max(0, backend.activeSockets - 1)
    backend.lastActivity = Date.now()
  })
}

/**
 * Serve one report-share request.
 * @param req - the incoming request.
 * @param res - the response, owned by this call.
 * @param context - gateway configuration and the backend pool.
 */
export async function handleReportShare(
  req: IncomingMessage,
  res: ServerResponse,
  context: { config: GatewayConfig, supervisor: Supervisor },
): Promise<void> {
  const loopback = LOOPBACK.has(req.socket.remoteAddress ?? '')
  if (!loopback) {
    sendJson(res, 404, { error: 'not found' })
    return
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
    res.end()
    return
  }
  const presented = bearer(req)
  const sender = presented === undefined
    ? undefined
    : authenticateShareToken(presented, context.config.usersFile)
  if (sender === undefined) {
    sendJson(res, 401, { error: 'unauthorized' })
    return
  }
  const raw = await readBody(req, MAX_BODY_BYTES)
  if (raw === undefined || raw === BODY_TOO_LARGE) {
    sendPayloadTooLarge(res)
    return
  }
  const share = parseShare(raw)
  if (share === undefined) {
    sendJson(res, 400, { error: 'invalid request' })
    return
  }
  const users = loadUsers(context.config.usersFile)
  const account = users.get(sender.name)
  if (account === undefined || account.sessionPrincipalId !== sender.principal) {
    sendJson(res, 401, { error: 'unauthorized' })
    return
  }
  // Sender, recipients, and report id only. The title and payload stay out of the log.
  console.log(`gateway: report-share from ${JSON.stringify(sender.name)} to ${JSON.stringify(share.recipients)} report ${JSON.stringify(share.report.id)}`)
  const envelope = JSON.stringify({
    from: { name: sender.name, displayName: account.displayName ?? '' },
    report: { id: share.report.id, title: share.report.title, payload: share.report.payload },
  })
  const results: ShareResult[] = []
  for (const name of share.recipients) {
    const intended = users.get(name)
    if (intended === undefined) {
      results.push({ name, ok: false, error: 'unknown user' })
      continue
    }
    if (name === sender.name) {
      results.push({ name, ok: false, error: 'cannot share with yourself' })
      continue
    }
    // Re-read before starting anything. A delete or a new incarnation since the
    // request began is not this recipient, and must not be launched or written.
    const live = loadUsers(context.config.usersFile).get(name)
    if (live === undefined || live.sessionPrincipalId !== intended.sessionPrincipalId) {
      results.push({ name, ok: false, error: 'unknown user' })
      continue
    }
    try {
      const backend = await context.supervisor.ensureReady(name)
      // The token bound to the incarnation we accepted, not one minted for a
      // row that replaced it while the backend was starting.
      const token = currentShareToken(name, intended.sessionPrincipalId)
      if (token === undefined) {
        results.push({ name, ok: false, error: 'backend unavailable' })
        continue
      }
      const status = await postToRecipient(backend, envelope, token)
      context.supervisor.touch(backend)
      results.push(status === 200
        ? { name, ok: true, error: '' }
        : { name, ok: false, error: 'delivery rejected' })
    } catch {
      results.push({ name, ok: false, error: 'backend unavailable' })
    }
  }
  sendJson(res, 200, { results })
}
