/**
 * The collector-facing luopan delivery endpoint:
 *
 *   POST /__gw/internal/luopan-deliveries
 *   { version: 1, lane: "main" | "acc", batchId: "..." }
 *
 * This is the one route that bypasses the browser login cookie, and it earns
 * that bypass three ways: it answers only on loopback, it demands a shared
 * internal token that browsers can never relay (the proxy strips the header
 * from every forwarded request), and its payload can only select a configured
 * lane — never a tenant. gateway.config.yaml owns the lanes and their scope
 * prefixes; each lane's recipients (user + workspace) come from the admin
 * console when set there (console-settings.ts), else from the config file, so a stolen
 * collector token still cannot aim a report at an arbitrary user.
 *
 * Recipients missing from users.yaml are skipped. On success the gateway
 * starts (or reuses) each remaining recipient's backend in turn
 * and POSTs the enriched delivery to that backend's own
 * `/__luopan/internal/deliveries` route. Only when every recipient accepted
 * it does the collector get a 200, carrying the first recipient's JSON answer
 * — report id, session id, link — unchanged. The gateway itself keeps no
 * delivery state; the immutable batch ledger lives in the collector's
 * compass.db.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import type { GatewayConfig, LuopanLaneConfig, LuopanRecipientConfig } from './config.ts'
import { consoleRoleBases, loadConsoleState } from './admin-entitlements.ts'
import { loadCordisYaml } from './cordis-yaml.ts'
import { effectiveLuopan } from './console-settings.ts'
import { BODY_TOO_LARGE, readBody, sendPayloadTooLarge } from './http-body.ts'
import { resolveRolePatches, type Supervisor, type TenantBackend } from './supervisor.ts'
import { loadUsers, type GatewayUser } from './users.ts'
import { beginLuopanHold, endLuopanHold, markLuopanResponse } from './luopan-holds.ts'

/** The one unauthenticated route this module serves. */
export const LUOPAN_DELIVERIES_PATH = '/__gw/internal/luopan-deliveries'

/**
 * Header carrying the shared internal token, on both hops: collector →
 * gateway and gateway → backend. The proxy strips it from browser traffic, so
 * its presence on a backend request proves the gateway sent it.
 */
export const LUOPAN_TOKEN_HEADER = 'x-dsh-luopan-token'

/** The tenant backend route the delivery is forwarded to (host plugin owned). */
export const BACKEND_DELIVERIES_PATH = '/__luopan/internal/deliveries'

/** A delivery envelope is tiny; anything larger is not a delivery. */
const MAX_BODY_BYTES = 16_384

/** Session creation plus a journal flush can outlive an ordinary API call. */
const BACKEND_TIMEOUT_MS = 150_000

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/** batchId is a collector-computed digest; keep its alphabet tight. */
const BATCH_ID = /^[A-Za-z0-9._:-]{1,200}$/

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.byteLength),
  })
  res.end(body)
}

/** The shared token, read per request so rotating it needs no restart. */
export function readToken(tokenFile: string): string | undefined {
  try {
    const token = readFileSync(tokenFile, 'utf8').trim()
    return token === '' ? undefined : token
  } catch {
    return undefined
  }
}

/** Constant-time comparison without leaking length through early exit. */
function tokenMatches(expected: string, presented: string): boolean {
  const left = createHash('sha256').update(expected).digest()
  const right = createHash('sha256').update(presented).digest()
  return timingSafeEqual(left, right)
}

interface DeliveryRequest {
  lane: string
  batchId: string
}

function parseDelivery(raw: string): DeliveryRequest | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const { version, lane, batchId } = parsed as Record<string, unknown>
  if (version !== 1) return undefined
  if (typeof lane !== 'string' || typeof batchId !== 'string') return undefined
  if (!BATCH_ID.test(batchId)) return undefined
  return { lane, batchId }
}

/** Resolve picks and its report-service prerequisite from tenant startup overlays. */
function picksEnabled(config: GatewayConfig, user: GatewayUser): boolean {
  const rolePatches = resolveRolePatches(config, user.name, user.role, consoleRoleBases(loadConsoleState(config)))
  const requiredRows = ['luopan-picks-access', 'luopan-report', 'ui-luopan-report']
  const declared = new Set<string>()
  const disabled = new Map<string, unknown>()
  const visit = (entries: unknown): void => {
    if (!Array.isArray(entries)) throw new Error('invalid loader patch entries')
    for (const entry of entries) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new Error('invalid loader patch entry')
      const row = entry as Record<string, unknown>
      if (row.insert !== undefined) visit(row.insert)
      if (Array.isArray(row.config)) visit(row.config)
      if (typeof row.id === 'string' && requiredRows.includes(row.id)) {
        if (typeof row.name === 'string') declared.add(row.id)
        if (Object.hasOwn(row, 'disabled')) disabled.set(row.id, row.disabled)
      }
    }
  }
  for (const file of [...config.patches, ...rolePatches]) visit(loadCordisYaml(readFileSync(file, 'utf8')))
  for (const id of requiredRows) {
    if (!declared.has(id)) throw new Error(`required picks row ${id} is missing`)
    if (disabled.has(id) && typeof disabled.get(id) !== 'boolean') throw new Error(`required picks row ${id} has an indeterminate disabled value`)
  }
  return requiredRows.every(id => disabled.get(id) !== true)
}

/** The envelope one tenant backend receives: the delivery plus the lane's pinned mapping for that recipient. */
export function backendPayload(delivery: DeliveryRequest, lane: LuopanLaneConfig, recipient: LuopanRecipientConfig): string {
  return JSON.stringify({
    version: 1,
    lane: delivery.lane,
    batchId: delivery.batchId,
    user: recipient.user,
    workspace: recipient.workspace,
    scopePrefixes: lane.scopePrefixes,
  })
}

interface BackendReply {
  status: number
  contentType: string | undefined
  body: Buffer
}

/** Forward one validated delivery to the recipient's backend and capture its reply. */
export function postToBackend(backend: TenantBackend, token: string, payload: string, timeoutMs = BACKEND_TIMEOUT_MS, assertIdentity?: () => void): Promise<BackendReply> {
  assertIdentity?.()
  if (!backend.ready || backend.child === undefined) return Promise.reject(new Error('backend stopped before delivery'))
  const holdId = beginLuopanHold(backend.home, backend.user, payload, backend.child.pid, backend.port)
  const child = backend.child
  backend.activeSockets += 1
  return new Promise<BackendReply>((settle, fail) => {
    const headers: Record<string, string> = {
      host: `127.0.0.1:${String(backend.port)}`,
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(payload)),
      [LUOPAN_TOKEN_HEADER]: token,
    }
    if (backend.cookies.size > 0) {
      headers.cookie = [...backend.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    }
    const upstream = httpRequest({
      host: '127.0.0.1',
      port: backend.port,
      method: 'POST',
      path: BACKEND_DELIVERIES_PATH,
      headers,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.once('aborted', () => { fail(new Error('backend response aborted')) })
      res.once('error', fail)
      res.once('close', () => { if (!res.complete) fail(new Error('backend response closed early')) })
      res.once('end', () => {
        const body = Buffer.concat(chunks)
        try {
          assertIdentity?.()
          markLuopanResponse(backend.home, backend.user, holdId, res.statusCode ?? 502)
          if (res.statusCode === 200) {
            const value: unknown = JSON.parse(body.toString('utf8'))
            if (typeof value !== 'object' || value === null || !('reportId' in value) || typeof value.reportId !== 'string' || value.reportId === '' || !('sessionId' in value) || typeof value.sessionId !== 'string' || value.sessionId === '') throw new Error('backend returned an invalid delivery result')
            if (!backend.ready || backend.child !== child) throw new Error('backend generation changed before delivery confirmation')
            endLuopanHold(backend.home, backend.user, holdId)
          } else if (((res.statusCode === 400 || res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 404 || res.statusCode === 413) && res.headers['x-dsh-luopan-refusal'] === 'prewrite-v1' || (res.statusCode === 405 && res.headers.allow === 'GET, HEAD' && body.length === 0)) && backend.ready && backend.child === child) {
            endLuopanHold(backend.home, backend.user, holdId)
          }
        } catch (error) {
          fail(error)
          return
        }
        settle({
          status: res.statusCode ?? 502,
          contentType: res.headers['content-type'],
          body,
        })
      })
    })
    upstream.setTimeout(timeoutMs, () => {
      upstream.destroy(new Error(`backend delivery exceeded ${String(timeoutMs / 1000)}s`))
    })
    upstream.once('error', fail)
    upstream.end(payload)
  }).finally(() => {
    backend.activeSockets = Math.max(0, backend.activeSockets - 1)
    backend.lastActivity = Date.now()
  })
}

/**
 * Serve one collector delivery. Errors are deliberately terse: this surface
 * is loopback-only, but it is also unauthenticated-by-cookie, so every
 * refusal says as little as possible beyond the status code.
 * @param req - the incoming request.
 * @param res - the response, owned by this call.
 * @param context - the gateway configuration and the backend pool.
 */
export async function handleLuopanDelivery(
  req: IncomingMessage,
  res: ServerResponse,
  context: { config: GatewayConfig, supervisor: Supervisor },
): Promise<void> {
  const { config, supervisor } = context
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' })
    res.end()
    return
  }
  const luopan = config.luopan
  const token = luopan === undefined || luopan.tokenFile === '' ? undefined : readToken(luopan.tokenFile)
  // Disabled endpoint and non-loopback caller both get the same flat 404:
  // neither should learn there is anything here to probe.
  if (token === undefined || !LOOPBACK.has(req.socket.remoteAddress ?? '')) {
    sendJson(res, 404, { error: 'not found' })
    return
  }
  const presented = req.headers[LUOPAN_TOKEN_HEADER]
  if (typeof presented !== 'string' || !tokenMatches(token, presented)) {
    sendJson(res, 401, { error: 'unauthorized' })
    return
  }
  const raw = await readBody(req, MAX_BODY_BYTES)
  if (raw === BODY_TOO_LARGE) { sendPayloadTooLarge(res); return }
  const delivery = raw === undefined ? undefined : parseDelivery(raw)
  if (delivery === undefined) {
    sendJson(res, 400, { error: 'expected { version: 1, lane, batchId }' })
    return
  }
  // Recipients come from the admin console when it has set them for this lane.
  const lane = effectiveLuopan(config)?.lanes[delivery.lane]
  if (lane === undefined) {
    sendJson(res, 400, { error: `unknown lane ${JSON.stringify(delivery.lane)}` })
    return
  }
  // A recipient not in users.yaml yet is skipped, never started: starting a
  // backend would create (and template-provision) a home for somebody with no
  // account. A lane with nobody registered DROPS the batch: the collector
  // retries any non-200 (or a 200 without reportId/sessionId) every window and
  // replays its whole backlog first, so anything but an accepted answer would
  // pile up until somebody registers. `skipped` marks the placeholder ids.
  const registered = loadUsers(config.usersFile)
  let recipients = lane.recipients.filter(recipient => registered.has(recipient.user))
  const unregistered = lane.recipients.filter(recipient => !registered.has(recipient.user)).map(recipient => recipient.user)
  const denied: string[] = []
  if (unregistered.length > 0) {
    console.log(`gateway: luopan lane ${delivery.lane} skipped unregistered recipient(s) ${unregistered.join(', ')}`)
  }
  if (delivery.lane === 'picks' ||
      ((delivery.lane === 'main' || delivery.lane === 'acc') && delivery.batchId.startsWith('picks-'))) {
    try {
      recipients = recipients.filter(recipient => {
        const user = registered.get(recipient.user)!
        if (picksEnabled(config, user)) return true
        denied.push(recipient.user)
        return false
      })
    } catch (error) {
      sendJson(res, 503, { error: `cannot resolve picks access: ${error instanceof Error ? error.message : String(error)}` })
      return
    }
    if (denied.length > 0) console.log(`gateway: luopan lane ${delivery.lane} skipped recipients without picks access: ${denied.join(', ')}`)
  }
  if (recipients.length === 0) {
    const reasons = [
      ...unregistered.length > 0 ? [`unregistered: ${unregistered.join(', ')}`] : [],
      ...denied.length > 0 ? [`without picks access: ${denied.join(', ')}`] : [],
    ]
    sendJson(res, 200, {
      reportId: 'skipped',
      sessionId: 'skipped',
      url: '/',
      skipped: true,
      reason: reasons.length === 0
        ? `lane ${JSON.stringify(delivery.lane)} has no recipients configured; batch dropped`
        : `lane ${JSON.stringify(delivery.lane)} has no eligible recipient (${reasons.join('; ')}); batch dropped`,
    })
    return
  }
  // Attempt every recipient; retain the batch for retry if any delivery fails.
  // Recipients that already hold the card answer retries idempotently.
  let first: BackendReply | undefined
  let failure: BackendReply | undefined
  for (const recipient of recipients) {
    const currentRecipient = (): { lane: LuopanLaneConfig, recipient: LuopanRecipientConfig } | undefined => {
      const currentLane = effectiveLuopan(config)?.lanes[delivery.lane]
      const currentUser = loadUsers(config.usersFile).get(recipient.user)
      const current = currentLane?.recipients.find(item => item.user === recipient.user && item.workspace === recipient.workspace)
      if (currentLane === undefined || currentUser === undefined) return undefined
      if (current === undefined) {
        if (currentLane.recipients.some(item => item.user === recipient.user)) throw new Error('recipient workspace changed; retry with current mapping')
        return undefined
      }
      if ((delivery.lane === 'picks' || ((delivery.lane === 'main' || delivery.lane === 'acc') && delivery.batchId.startsWith('picks-'))) && !picksEnabled(config, currentUser)) return undefined
      return { lane: currentLane, recipient: current }
    }
    let backend: TenantBackend
    try {
      if (currentRecipient() === undefined) continue
      backend = await supervisor.ensureReady(recipient.user)
    } catch (error) {
      console.error(`gateway: luopan lane ${delivery.lane} recipient ${recipient.user} backend unavailable`)
      failure ??= { status: 502, contentType: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify({ error: `recipient backend unavailable: ${error instanceof Error ? error.message : String(error)}` })) }
      continue
    }
    let reply: BackendReply
    try {
      const current = currentRecipient()
      if (current === undefined) continue
      supervisor.assertRootIdentity()
      reply = await postToBackend(backend, token, backendPayload(delivery, current.lane, current.recipient), undefined, () => supervisor.assertRootIdentity())
      supervisor.touch(backend)
    } catch (error) {
      console.error(`gateway: luopan lane ${delivery.lane} recipient ${recipient.user} delivery failed`)
      failure ??= { status: 502, contentType: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify({ error: `recipient backend rejected the delivery: ${error instanceof Error ? error.message : String(error)}` })) }
      continue
    }
    if (reply.status !== 200) {
      console.error(`gateway: luopan lane ${delivery.lane} recipient ${recipient.user} returned HTTP ${String(reply.status)}`)
      failure ??= reply
      continue
    }
    first ??= reply
  }
  const reply = failure ?? first ?? { status: 503, contentType: 'application/json; charset=utf-8', body: Buffer.from('{"error":"recipient mapping changed; retry"}') }
  if (res.destroyed) return
  res.writeHead(reply.status, {
    'content-type': reply.contentType ?? 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(reply.body.byteLength),
  })
  res.end(reply.body)
}
