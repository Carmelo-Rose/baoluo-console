/**
 * Tenant-to-tenant report copy. Protocol v2, shared with deepseek-harness.
 *
 *   POST /__gw/internal/report-shares
 *   Authorization: Bearer <DSH_GATEWAY_SHARE_TOKEN>
 *
 * No new path. `kind: "attachment-chunk"` and `kind: "report"` are the v2
 * bodies. A body with no `kind` is the old report copy, forwarded with an
 * empty manifest. Unknown v2 fields are rejected. Only the listed recipients
 * are contacted, and only chunk bytes are forwarded — never a filesystem path.
 *
 * Limits, identical on both sides of the protocol:
 *   one request body ≤ 2 MiB, one chunk's raw bytes ≤ 1 MiB,
 *   ≤ 20 attachments per report, ≤ 20 MiB of attachment bytes.
 * An over-limit body is 413 JSON `{ "error": "payload too large" }` with
 * `Connection: close`. Results use only the reason whitelist below.
 */

import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import type { GatewayConfig } from './config.ts'
import { BODY_TOO_LARGE, readBody, sendPayloadTooLarge } from './http-body.ts'
import { authenticateShareToken, currentShareToken } from './share-token.ts'
import type { Supervisor, TenantBackend } from './supervisor.ts'
import { DeliveryCancelled, isDeleting, withDelivery } from './tenant-lifecycle.ts'
import { loadUsers } from './users.ts'

export const REPORT_SHARES_PATH = '/__gw/internal/report-shares'

/** Tenant backend route that accepts one copied report. The host plugin owns it. */
export const BACKEND_SHARE_PATH = '/__share/internal/deliveries'

/** #251 protocol v2. dsh `gateway-share` must keep these four numbers. */
export const SHARE_PROTOCOL = 2
export const SHARE_MAX_BODY_BYTES = 2 * 1024 * 1024
export const SHARE_MAX_CHUNK_BYTES = 1 * 1024 * 1024
export const SHARE_MAX_ATTACHMENTS = 20
export const SHARE_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

/** Staging window for the in-memory attachment budget. A quiet share id expires. */
const SHARE_BUDGET_TTL_MS = 10 * 60 * 1000

const BACKEND_TIMEOUT_MS = 30_000

/** Reasons a result may name. Anything else is `internal` and the raw text is dropped. */
export const SHARE_REASONS = [
  'unknown_user',
  'self',
  'recipient_unavailable',
  'rejected',
  'too_large',
  'incomplete',
  'internal',
] as const

export type ShareReason = typeof SHARE_REASONS[number]

const REASON_SET: ReadonlySet<string> = new Set(SHARE_REASONS)

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

const SHA256 = /^[0-9a-f]{64}$/iu

interface ManifestItem {
  readonly attachmentId: string
  readonly bytes: number
  readonly mediaType: string
  readonly sha256: string
}

interface ChunkBody {
  readonly attachmentId: string
  readonly index: number
  readonly total: number
  readonly data: Buffer
  readonly dataB64: string
}

interface ReportBody {
  readonly id: string
  readonly title: string
  readonly payload: unknown
}

type ParsedShare = {
  readonly recipients: readonly string[]
  readonly reportId: string
} & (
  | { readonly kind: 'legacy', readonly report: ReportBody }
  | { readonly kind: 'report', readonly shareId: string, readonly report: ReportBody, readonly manifest: readonly ManifestItem[] }
  | { readonly kind: 'attachment-chunk', readonly shareId: string, readonly chunk: ChunkBody }
)

interface ShareResult {
  readonly name: string
  readonly ok: boolean
  readonly reason?: ShareReason
}

/** Pauses a delivery so a test can delete the account at that boundary. */
export interface ReportShareHooks {
  beforeReady?: () => Promise<void> | void
  afterReady?: () => Promise<void> | void
  afterToken?: () => Promise<void> | void
}

interface Budget {
  readonly ids: Set<string>
  readonly totals: Map<string, number>
  readonly pieces: Map<string, number>
  bytes: number
  at: number
}

const budgets = new Map<string, Budget>()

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const present = Object.keys(record)
  return present.length === keys.length && keys.every(key => Object.hasOwn(record, key))
}

/** Ids are forwarded as data, never opened. Reject anything that is a path. */
function safeId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) return false
  if (value === '.' || value === '..') return false
  return !value.includes('/') && !value.includes('\\') && !value.includes('\0') && !value.includes('..')
}

function namesOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const names: string[] = []
  const seen = new Set<string>()
  for (const name of value) {
    if (typeof name !== 'string') return undefined
    if (seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

function reportOf(record: Record<string, unknown>, strict: boolean): ReportBody | undefined {
  if (!isRecord(record)) return undefined
  if (strict && !exactKeys(record, ['id', 'title', 'payload'])) return undefined
  if (typeof record.id !== 'string' || typeof record.title !== 'string' || !Object.hasOwn(record, 'payload')) return undefined
  if (strict && !safeId(record.id)) return undefined
  return { id: record.id, title: record.title, payload: record.payload }
}

function decodeChunk(dataB64: string): Buffer | undefined {
  if (dataB64 === '') return Buffer.alloc(0)
  if (dataB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(dataB64)) return undefined
  const decoded = Buffer.from(dataB64, 'base64')
  if (decoded.toString('base64').replace(/=+$/u, '') !== dataB64.replace(/=+$/u, '')) return undefined
  return decoded
}

function manifestOf(value: unknown): readonly ManifestItem[] | undefined | 'too-large' {
  if (!Array.isArray(value)) return undefined
  if (value.length > SHARE_MAX_ATTACHMENTS) return 'too-large'
  const items: ManifestItem[] = []
  const seen = new Set<string>()
  let declared = 0
  for (const entry of value) {
    if (!isRecord(entry) || !exactKeys(entry, ['attachmentId', 'bytes', 'mediaType', 'sha256'])) return undefined
    if (!safeId(entry.attachmentId) || seen.has(entry.attachmentId)) return undefined
    if (typeof entry.mediaType !== 'string' || entry.mediaType.length === 0 || entry.mediaType.length > 200) return undefined
    if (/[\u0000-\u001f]/u.test(entry.mediaType)) return undefined
    if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) return undefined
    if (typeof entry.bytes !== 'number' || !Number.isInteger(entry.bytes) || entry.bytes < 0) return undefined
    declared += entry.bytes
    if (declared > SHARE_MAX_ATTACHMENT_BYTES) return 'too-large'
    seen.add(entry.attachmentId)
    items.push({
      attachmentId: entry.attachmentId,
      bytes: entry.bytes,
      mediaType: entry.mediaType,
      sha256: entry.sha256,
    })
  }
  return items
}

function parseShare(raw: string): ParsedShare | 'invalid' | 'too-large' {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return 'invalid'
  }
  if (!isRecord(parsed)) return 'invalid'
  const recipients = namesOf(parsed.recipients)
  if (recipients === undefined) return 'invalid'
  if (!Object.hasOwn(parsed, 'kind')) {
    const report = reportOf(isRecord(parsed.report) ? parsed.report : {}, false)
    if (report === undefined) return 'invalid'
    return { kind: 'legacy', recipients, reportId: report.id, report }
  }
  if (parsed.kind === 'attachment-chunk') {
    if (!exactKeys(parsed, ['kind', 'protocol', 'shareId', 'recipients', 'reportId', 'attachmentId', 'index', 'total', 'dataB64'])) return 'invalid'
    if (parsed.protocol !== SHARE_PROTOCOL || typeof parsed.shareId !== 'string' || !UUID.test(parsed.shareId)) return 'invalid'
    if (!safeId(parsed.reportId) || !safeId(parsed.attachmentId)) return 'invalid'
    if (typeof parsed.index !== 'number' || typeof parsed.total !== 'number') return 'invalid'
    if (!Number.isInteger(parsed.index) || !Number.isInteger(parsed.total) || parsed.index < 0 || parsed.total < 1 || parsed.index >= parsed.total) return 'invalid'
    if (typeof parsed.dataB64 !== 'string') return 'invalid'
    const data = decodeChunk(parsed.dataB64)
    if (data === undefined) return 'invalid'
    if (data.byteLength > SHARE_MAX_CHUNK_BYTES) return 'too-large'
    return {
      kind: 'attachment-chunk',
      recipients,
      reportId: parsed.reportId,
      shareId: parsed.shareId,
      chunk: { attachmentId: parsed.attachmentId, index: parsed.index, total: parsed.total, data, dataB64: parsed.dataB64 },
    }
  }
  if (parsed.kind === 'report') {
    if (!exactKeys(parsed, ['kind', 'protocol', 'shareId', 'recipients', 'report', 'manifest'])) return 'invalid'
    if (parsed.protocol !== SHARE_PROTOCOL || typeof parsed.shareId !== 'string' || !UUID.test(parsed.shareId)) return 'invalid'
    if (!isRecord(parsed.report)) return 'invalid'
    const report = reportOf(parsed.report, true)
    if (report === undefined) return 'invalid'
    const manifest = manifestOf(parsed.manifest)
    if (manifest === undefined) return 'invalid'
    if (manifest === 'too-large') return 'too-large'
    return { kind: 'report', recipients, reportId: report.id, shareId: parsed.shareId, report, manifest }
  }
  return 'invalid'
}

function budgetFor(sender: string, shareId: string): Budget {
  const key = `${sender}\0${shareId}`
  const now = Date.now()
  const existing = budgets.get(key)
  // ponytail: counters live in this process and reset after a quiet 10 minutes; persist them if a restart must not reopen the budget
  if (existing === undefined || now - existing.at > SHARE_BUDGET_TTL_MS) {
    const created: Budget = { ids: new Set(), totals: new Map(), pieces: new Map(), bytes: 0, at: now }
    budgets.set(key, created)
    return created
  }
  existing.at = now
  return existing
}

/** Count this chunk toward the report cap, or refuse it. Declarations are checked, not added twice. */
function admit(sender: string, parsed: ParsedShare): 'ok' | 'invalid' | 'too-large' {
  if (parsed.kind === 'legacy') return 'ok'
  const row = budgetFor(sender, parsed.shareId)
  if (parsed.kind === 'report') {
    if (parsed.manifest.length > SHARE_MAX_ATTACHMENTS) return 'too-large'
    let declared = 0
    for (const item of parsed.manifest) {
      declared += item.bytes
      if (declared > SHARE_MAX_ATTACHMENT_BYTES) return 'too-large'
    }
    return 'ok'
  }
  const { attachmentId, index, total, data } = parsed.chunk
  if (data.byteLength > SHARE_MAX_CHUNK_BYTES) return 'too-large'
  const seen = row.totals.get(attachmentId)
  if (seen !== undefined && seen !== total) return 'invalid'
  // A repeat of the same chunk is the sender's retry, not more bytes.
  const piece = `${attachmentId}\0${String(index)}`
  const previous = row.pieces.get(piece)
  if (previous !== undefined) return previous === data.byteLength ? 'ok' : 'invalid'
  if (!row.ids.has(attachmentId) && row.ids.size >= SHARE_MAX_ATTACHMENTS) return 'too-large'
  if (row.bytes + data.byteLength > SHARE_MAX_ATTACHMENT_BYTES) return 'too-large'
  row.ids.add(attachmentId)
  row.totals.set(attachmentId, total)
  row.pieces.set(piece, data.byteLength)
  row.bytes += data.byteLength
  return 'ok'
}

function envelopeFor(parsed: ParsedShare, from: { readonly name: string, readonly displayName: string }): string | 'too-large' {
  const report = parsed.kind === 'attachment-chunk' ? undefined : parsed.report
  const body = parsed.kind === 'legacy'
    ? JSON.stringify({ from, report })
    : parsed.kind === 'report'
      ? JSON.stringify({ kind: 'report', protocol: SHARE_PROTOCOL, from, shareId: parsed.shareId, report, manifest: parsed.manifest })
      : JSON.stringify({
        kind: 'attachment-chunk',
        protocol: SHARE_PROTOCOL,
        from,
        shareId: parsed.shareId,
        reportId: parsed.reportId,
        attachmentId: parsed.chunk.attachmentId,
        index: parsed.chunk.index,
        total: parsed.chunk.total,
        dataB64: parsed.chunk.dataB64,
      })
  return Buffer.byteLength(body) > SHARE_MAX_BODY_BYTES ? 'too-large' : body
}

function sameAccount(file: string, name: string, principal: string | undefined): boolean {
  if (isDeleting(name)) return false
  try {
    const user = loadUsers(file).get(name)
    return user !== undefined && user.sessionPrincipalId === principal
  } catch {
    return false
  }
}

async function pause(signal: AbortSignal, hook: (() => Promise<void> | void) | undefined): Promise<void> {
  if (hook === undefined || signal.aborted) return
  let finish!: () => void
  const cancelled = new Promise<void>(resolve => {
    finish = resolve
    signal.addEventListener('abort', finish, { once: true })
  })
  try {
    await Promise.race([Promise.resolve().then(() => hook()), cancelled])
  } finally {
    signal.removeEventListener('abort', finish)
  }
}

function whitelistReason(value: unknown): ShareReason | undefined {
  return typeof value === 'string' && REASON_SET.has(value) ? value as ShareReason : undefined
}

/** Read a verdict. Unknown text is not returned. */
function reasonFromBody(status: number, raw: string): ShareReason | undefined {
  let reason: ShareReason | undefined
  let failed = false
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed)) {
      reason = whitelistReason(parsed.reason)
      failed = parsed.ok === false
    }
  } catch {
    // Not JSON. The status decides, and the bytes are not copied out.
  }
  if (status === 200 && !failed) return undefined
  if (reason !== undefined) return reason
  if (status === 413) return 'too_large'
  if (status === 200) return 'internal'
  return 'rejected'
}

/** POST one copy to the recipient backend. The raw upstream error is not returned. */
function postToRecipient(
  supervisor: Supervisor,
  backend: TenantBackend,
  payload: string,
  token: string,
  signal: AbortSignal,
  confirm: () => boolean,
): Promise<{ status: number, reason?: ShareReason }> {
  if (signal.aborted) return Promise.reject(new DeliveryCancelled())
  // Stop already asked this generation to drain. Do not hand it another body.
  if (!supervisor.beginShare(backend.user)) return Promise.reject(new DeliveryCancelled())
  backend.activeSockets += 1
  return new Promise<{ status: number, reason?: ShareReason }>((settle, fail) => {
    const headers: Record<string, string> = {
      host: `127.0.0.1:${String(backend.port)}`,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(payload)),
    }
    if (backend.cookies.size > 0) {
      headers.cookie = [...backend.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    }
    let aborted = false
    const upstream = httpRequest({
      host: '127.0.0.1',
      port: backend.port,
      method: 'POST',
      path: BACKEND_SHARE_PATH,
      headers,
    }, (res) => {
      const chunks: Buffer[] = []
      let kept = 0
      res.on('data', (chunk: Buffer) => {
        kept += chunk.length
        if (kept <= 65_536) chunks.push(chunk)
      })
      res.once('aborted', () => { fail(aborted ? new DeliveryCancelled() : new Error('backend response aborted')) })
      res.once('error', () => { fail(aborted ? new DeliveryCancelled() : new Error('backend response failed')) })
      res.once('close', () => { if (!res.complete) fail(aborted ? new DeliveryCancelled() : new Error('backend response closed early')) })
      res.once('end', () => {
        if (aborted) {
          fail(new DeliveryCancelled())
          return
        }
        const reason = reasonFromBody(res.statusCode ?? 502, Buffer.concat(chunks).toString('utf8'))
        settle({ status: res.statusCode ?? 502, ...(reason === undefined ? {} : { reason }) })
      })
    })
    const cancel = (): void => {
      aborted = true
      upstream.destroy()
    }
    signal.addEventListener('abort', cancel, { once: true })
    upstream.setTimeout(BACKEND_TIMEOUT_MS, () => { upstream.destroy() })
    upstream.once('error', () => { fail(aborted ? new DeliveryCancelled() : new Error('backend unavailable')) })
    if (signal.aborted || !confirm()) {
      cancel()
      fail(new DeliveryCancelled())
      return
    }
    upstream.end(payload)
  }).finally(() => {
    backend.activeSockets = Math.max(0, backend.activeSockets - 1)
    backend.lastActivity = Date.now()
    supervisor.endShare(backend.user)
  })
}

function failed(name: string, reason: ShareReason): ShareResult {
  return { name, ok: false, reason }
}

/** Drop attachment budgets. Tests call this so share ids do not leak across cases. */
export function resetShareBudgetsForTests(): void {
  budgets.clear()
}

/**
 * Serve one report-share request.
 * @param req - the incoming request.
 * @param res - the response, owned by this call.
 * @param context - gateway configuration, the backend pool, and optional test pauses.
 */
export async function handleReportShare(
  req: IncomingMessage,
  res: ServerResponse,
  context: { config: GatewayConfig, supervisor: Supervisor, hooks?: ReportShareHooks },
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
  const raw = await readBody(req, SHARE_MAX_BODY_BYTES)
  if (raw === undefined || raw === BODY_TOO_LARGE) {
    sendPayloadTooLarge(res)
    return
  }
  const parsed = parseShare(raw)
  if (parsed === 'invalid') {
    sendJson(res, 400, { error: 'invalid request' })
    return
  }
  if (parsed === 'too-large') {
    sendPayloadTooLarge(res)
    return
  }
  const users = loadUsers(context.config.usersFile)
  const account = users.get(sender.name)
  if (account === undefined || account.sessionPrincipalId !== sender.principal) {
    sendJson(res, 401, { error: 'unauthorized' })
    return
  }
  const from = { name: sender.name, displayName: account.displayName ?? '' }
  const envelope = envelopeFor(parsed, from)
  if (envelope === 'too-large') {
    sendPayloadTooLarge(res)
    return
  }
  const admitted = admit(sender.name, parsed)
  if (admitted === 'invalid') {
    sendJson(res, 400, { error: 'invalid request' })
    return
  }
  if (admitted === 'too-large') {
    sendPayloadTooLarge(res)
    return
  }
  // Sender, recipients, and report id only. The title, payload, and chunk bytes stay out of the log.
  console.log(`gateway: report-share from ${JSON.stringify(sender.name)} to ${JSON.stringify(parsed.recipients)} report ${JSON.stringify(parsed.reportId)}${parsed.kind === 'legacy' ? '' : ` ${parsed.kind}`}`)
  const file = context.config.usersFile
  const deliver = async (name: string, intendedPrincipal: string | undefined): Promise<ShareResult> => {
    try {
      return await withDelivery([sender.name, name], async (signal) => {
        const stopped = (): ShareResult | undefined => {
          // Abort covers either name. The sender's own row decides whose reason it is.
          if (!sameAccount(file, sender.name, sender.principal)) return failed(name, 'internal')
          if (signal.aborted || !sameAccount(file, name, intendedPrincipal)) return failed(name, 'recipient_unavailable')
          return undefined
        }
        const early = stopped()
        if (early !== undefined) return early
        await pause(signal, context.hooks?.beforeReady)
        const beforeStart = stopped()
        if (beforeStart !== undefined) return beforeStart
        const backend = await context.supervisor.ensureReady(name)
        await pause(signal, context.hooks?.afterReady)
        const afterStart = stopped()
        if (afterStart !== undefined) return afterStart
        const token = currentShareToken(name, intendedPrincipal)
        if (token === undefined) return failed(name, 'recipient_unavailable')
        await pause(signal, context.hooks?.afterToken)
        const beforeSend = stopped()
        if (beforeSend !== undefined) return beforeSend
        const posted = await postToRecipient(context.supervisor, backend, envelope, token, signal, () =>
          sameAccount(file, sender.name, sender.principal) && sameAccount(file, name, intendedPrincipal))
        context.supervisor.touch(backend)
        if (posted.status === 200 && posted.reason === undefined) return { name, ok: true }
        return failed(name, posted.reason ?? (posted.status === 413 ? 'too_large' : 'rejected'))
      })
    } catch (error) {
      if (error instanceof DeliveryCancelled) {
        return failed(name, sameAccount(file, sender.name, sender.principal) ? 'recipient_unavailable' : 'internal')
      }
      return failed(name, 'recipient_unavailable')
    }
  }
  const results: ShareResult[] = []
  for (const name of parsed.recipients) {
    if (name === sender.name) {
      results.push(failed(name, 'self'))
      continue
    }
    const intended = users.get(name)
    if (intended === undefined) {
      results.push(failed(name, 'unknown_user'))
      continue
    }
    // The generation accepted for this recipient. A later row is somebody else.
    const live = loadUsers(file).get(name)
    if (live === undefined || live.sessionPrincipalId !== intended.sessionPrincipalId) {
      results.push(failed(name, 'unknown_user'))
      continue
    }
    results.push(await deliver(name, intended.sessionPrincipalId))
  }
  sendJson(res, 200, { results })
}
