/** Gateway-owned, manually handled video remake requests. */

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, realpathSync } from 'node:fs'
import { lstat, open, readFile, rename, rm, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, extname, join, win32 } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { AdminAuthorizationError, assertSameOrigin } from './admin-authorization.ts'
import type { VideoRemakeConfig } from './config.ts'
import { BODY_TOO_LARGE, readBody, sendPayloadTooLarge } from './http-body.ts'
import { currentShareToken } from './share-token.ts'
import type { Supervisor } from './supervisor.ts'
import { isDeleting } from './tenant-lifecycle.ts'
import { loadUsers, type GatewayUser } from './users.ts'
import { VIDEO_REMAKE_INBOX } from './video-remake-inbox.ts'
import {
  cleanTenantWork, overlappingRoots, publishWorkPackage, realpath, VIDEO_REMAKE_OPERATOR_EVENT_PATH, videoRemakeDailyPath, videoRemakeLocalDate,
} from './video-remake-jalen.ts'

const API = '/api/video-remake'
export const VIDEO_REMAKE_INBOX_PATH = '/video-remake/inbox'
export const VIDEO_REMAKE_EVENT_PATH = '/api/internal/video-remake/events'
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const FILE_NAME = /^[^<>:"/\\|?*\x00-\x1f\x7f]{1,180}$/u
const MAX_JSON_BYTES = 24 * 1024
const MAX_STAGED = 12
const STAGING_IDLE_MS = 24 * 60 * 60 * 1000
const MAX_FILES = 16
const NOTIFICATION_LIMIT = 200
const OUTBOX_RETRY_MS = 15_000
const OUTBOX_BATCH = 24
const JOB_ROUTE = /^\/api\/video-remake\/jobs\/([^/]+)(?:\/(claim|submit|deliver|reject|reply|preview|delivery-target|files\/([0-9]{1,2})))?$/
const VIDEO_TYPES: Readonly<Record<string, string>> = {
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
}
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif',
}

type Stage = 'staging' | 'submitting' | 'pending' | 'claimed' | 'delivering' | 'delivered' | 'rejected'
type Mode = 'product' | 'person' | 'both'
type Role = 'source' | 'product' | 'person'
interface Material { role: Role; name: string; size: number; mediaType: string }
interface JobInput { jobId: string; sessionId: string; mode: Mode; notes: string; files: Material[] }
interface JobRow {
  id: string
  owner: string
  principal: string
  session_id: string
  mode: Mode
  notes: string
  files: string
  created_at: string
  stage: Stage
  operator: string | null
  operator_principal: string | null
  filename: string | null
  directory: string | null
}
interface Account { name: string; principal: string }
/** New or recreated gateway accounts have UUIDs; the reserved legacy value keeps old accounts' jobs distinct. */
function accountPrincipal(user: GatewayUser | undefined): string | undefined {
  return user === undefined ? undefined : user.sessionPrincipalId ?? `legacy:${user.name}`
}
interface DeliveryActor { account: Account; verifyOnGateway: boolean }
type DatabaseRow = JobRow & Record<string, SQLOutputValue>
interface JalenJob {
  job_id: string
  operator: string
  principal: string
  workspace_id: string
  work_dir: string
  work_client_dir: string
  delivery_dir: string
  delivery_client_dir: string
  date: string
  submitted_at: string
  phase: 'waiting' | 'ready' | 'delivered' | 'rejected'
  session_id: string | null
  attempts: number
  tenant_folder: string | null
  tenant_name: string | null
}

class VideoRemakeError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

/** Recognize only the public remake namespace; the internal tenant callback is separate. */
export function isVideoRemakePath(path: string): boolean {
  return path === VIDEO_REMAKE_INBOX_PATH || path.startsWith('/video-remake/daily/') || path === API || path.startsWith(API + '/')
}

function sendJson(res: ServerResponse, status: number, data: object): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  })
  res.end(JSON.stringify(data))
}

/** The access probe is stable even in deployments that have not enabled remake. */
export function sendDisabledVideoRemake(req: IncomingMessage, res: ServerResponse, path: string): void {
  if (req.method === 'GET' && path === API + '/access') sendJson(res, 200, { submit: false, operator: false })
  else sendJson(res, 404, { error: 'not found' })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeFileName(name: string): boolean {
  return name.length <= 180 && FILE_NAME.test(name) && !/[\uD800-\uDFFF]/u.test(name)
    && name === name.trim() && !name.endsWith('.') && name !== '.'
    && !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(name)
}

function availableRoot(path: string): string {
  try { return realpathSync(path) } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return path
    throw error
  }
}

function fileType(role: Role, name: string): string | undefined {
  const extension = extname(name).slice(1).toLowerCase()
  const types = role === 'source' ? VIDEO_TYPES : IMAGE_TYPES
  return Object.hasOwn(types, extension) ? types[extension] : undefined
}

function parseMaterial(raw: unknown, settings: VideoRemakeConfig): Material {
  if (!isRecord(raw)) throw new VideoRemakeError(400, '素材信息不完整')
  const { role, name, size, mediaType } = raw
  if ((role !== 'source' && role !== 'product' && role !== 'person') || typeof name !== 'string' || !safeFileName(name)
    || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1) {
    throw new VideoRemakeError(400, '素材信息不正确')
  }
  const expectedType = fileType(role, name)
  if (expectedType === undefined || (mediaType !== expectedType && mediaType !== 'application/octet-stream' && mediaType !== '')) {
    throw new VideoRemakeError(400, '请选择受支持的视频或图片')
  }
  if (size > (role === 'source' ? settings.maxSourceBytes : settings.maxImageBytes)) {
    throw new VideoRemakeError(413, '单个素材超过大小限制')
  }
  return { role, name, size, mediaType: expectedType }
}

function parseReplyMessage(raw: unknown): string {
  if (!isRecord(raw) || typeof raw.message !== 'string') throw new VideoRemakeError(400, '请填写 1 到 2000 字的回复')
  const message = raw.message.trim()
  if (message.length < 1 || message.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(message)) {
    throw new VideoRemakeError(400, '请填写 1 到 2000 字的回复')
  }
  return message
}

function parseJob(raw: unknown, settings: VideoRemakeConfig): JobInput {
  if (!isRecord(raw)) throw new VideoRemakeError(400, '任务信息不完整')
  const { jobId, sessionId, mode, notes, files } = raw
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId) || typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)
    || (mode !== 'product' && mode !== 'person' && mode !== 'both') || typeof notes !== 'string' || notes.length > 4000
    || !Array.isArray(files) || files.length > MAX_FILES) {
    throw new VideoRemakeError(400, '任务信息不正确')
  }
  const materials = files.map(file => parseMaterial(file, settings))
  const sourceCount = materials.filter(file => file.role === 'source').length
  const personCount = materials.filter(file => file.role === 'person').length
  const productCount = materials.filter(file => file.role === 'product').length
  if (sourceCount !== 1 || (mode === 'person' ? productCount !== 0 : productCount === 0)
    || (mode === 'product' ? personCount !== 0 : personCount === 0)) {
    throw new VideoRemakeError(400, '请提供一个原视频、商品图和所选做法需要的人物图')
  }
  if (materials.reduce((total, file) => total + file.size, 0) > settings.maxJobBytes) {
    throw new VideoRemakeError(413, '素材总大小超过限制')
  }
  return { jobId, sessionId, mode, notes, files: materials }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if ((req.headers['content-type'] ?? '').split(';', 1)[0] !== 'application/json') {
    throw new VideoRemakeError(415, '需要 JSON 请求')
  }
  const raw = await readBody(req, MAX_JSON_BYTES)
  if (raw === BODY_TOO_LARGE) throw new VideoRemakeError(413, '请求超过大小限制')
  try {
    if (raw !== undefined) return JSON.parse(raw)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  throw new VideoRemakeError(400, '请求格式不正确')
}

async function credential(path: string | undefined): Promise<string | undefined> {
  if (path === undefined) return undefined
  const value = (await readFile(path, 'utf8')).trim()
  if (!/^[!-~]{32,256}$/.test(value)) throw new Error('invalid video remake credential')
  return value
}

function bearerMatches(auth: string | undefined, token: string | undefined): boolean {
  if (auth === undefined || token === undefined) return false
  return timingSafeEqual(createHash('sha256').update(auth).digest(), createHash('sha256').update('Bearer ' + token).digest())
}

async function acknowledged(response: Response): Promise<Record<string, unknown> | undefined> {
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel()
    return undefined
  }
  const reader = response.body.getReader()
  let count = 0
  const parts: Buffer[] = []
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      count += chunk.value.length
      if (count > 512) return undefined
      parts.push(Buffer.from(chunk.value))
    }
    const raw: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
    return isRecord(raw) && raw.ok === true ? raw : undefined
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return undefined
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

async function* exactRequestBytes(req: IncomingMessage, expected: number): AsyncGenerator<Buffer> {
  let received = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    received += bytes.length
    if (received > expected) throw new VideoRemakeError(413, '素材实际大小超出声明')
    yield bytes
  }
  if (received !== expected) throw new VideoRemakeError(400, '素材上传不完整')
}

interface ByteRange { start: number; end: number }

function byteRange(header: string, size: number): ByteRange | undefined {
  const parts = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (parts === null || (parts[1] === '' && parts[2] === '')) return undefined
  const first = Number(parts[1])
  const last = Number(parts[2])
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return undefined
  if (parts[1] === '') return last === 0 ? undefined : { start: Math.max(0, size - last), end: size - 1 }
  if (first >= size || (parts[2] !== '' && last < first)) return undefined
  return { start: first, end: parts[2] === '' ? size - 1 : Math.min(size - 1, last) }
}

async function streamMedia(req: IncomingMessage, res: ServerResponse,
  file: Pick<Material, 'name' | 'size' | 'mediaType'>, inline: boolean, read: (range: ByteRange | undefined) => Readable): Promise<void> {
  const name = encodeURIComponent(file.name).replace(/[!'()*]/g, symbol => '%' + symbol.charCodeAt(0).toString(16))
  const requested = req.headers.range
  const range = requested === undefined ? undefined : byteRange(requested, file.size)
  if (requested !== undefined && range === undefined) {
    res.writeHead(416, { 'content-range': 'bytes */' + file.size, 'cache-control': 'no-store' })
    res.end()
    return
  }
  res.writeHead(range === undefined ? 200 : 206, { 'content-type': file.mediaType, 'cache-control': 'private, no-store',
    'content-length': range === undefined ? file.size : range.end - range.start + 1,
    'accept-ranges': 'bytes',
    ...(range === undefined ? {} : { 'content-range': 'bytes ' + range.start + '-' + range.end + '/' + file.size }),
    'content-disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + name,
    'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff' })
  await pipeline(read(range), res)
}

/** Single Gateway owner for job transitions and private materials. */
export class VideoRemake {
  private readonly db: DatabaseSync
  private readonly busy = new Set<string>()
  private readonly stopping = new AbortController()
  private outboxTimer: NodeJS.Timeout | undefined
  private outboxRunning = false
  private outboxWake = false
  private closed = false

  constructor(private readonly settings: VideoRemakeConfig, private readonly usersFile: string, private readonly supervisor: Supervisor,
    private readonly defaultRole: string) {
    if (overlappingRoots(settings.stateDir, settings.deliveryDir)) throw new Error('video remake storage and delivery paths overlap')
    if (settings.jalen !== undefined && overlappingRoots(settings.stateDir, settings.jalen.workDir)) {
      throw new Error('video remake storage and work paths overlap')
    }
    mkdirSync(settings.stateDir, { recursive: true, mode: 0o700 })
    // A service may have no P: drive. Resolve an available share before writing private data.
    const privateRoot = realpathSync(settings.stateDir)
    if (overlappingRoots(privateRoot, availableRoot(settings.deliveryDir))) throw new Error('video remake storage and delivery paths overlap')
    if (settings.jalen !== undefined && overlappingRoots(privateRoot, availableRoot(settings.jalen.workDir))) {
      throw new Error('video remake storage and work paths overlap')
    }
    this.db = new DatabaseSync(join(settings.stateDir, 'jobs.sqlite'))
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS jobs ('
      + 'id TEXT PRIMARY KEY, owner TEXT NOT NULL, principal TEXT NOT NULL, session_id TEXT NOT NULL, mode TEXT NOT NULL, notes TEXT NOT NULL, '
      + 'files TEXT NOT NULL, created_at TEXT NOT NULL, staging_activity_at TEXT, stage TEXT NOT NULL, '
      + 'operator TEXT, operator_principal TEXT, filename TEXT, directory TEXT) STRICT; '
      + 'CREATE INDEX IF NOT EXISTS remake_jobs_stage ON jobs(stage, created_at);')
    if (!this.db.prepare('PRAGMA table_info(jobs)').all().some(column => column.name === 'staging_activity_at')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN staging_activity_at TEXT')
    }
    this.db.exec('CREATE TABLE IF NOT EXISTS jalen_jobs ('
      + 'job_id TEXT PRIMARY KEY, operator TEXT NOT NULL, principal TEXT NOT NULL, workspace_id TEXT NOT NULL, '
      + 'work_dir TEXT NOT NULL, work_client_dir TEXT NOT NULL, delivery_dir TEXT NOT NULL, delivery_client_dir TEXT NOT NULL, '
      + 'date TEXT NOT NULL, submitted_at TEXT NOT NULL, phase TEXT NOT NULL, session_id TEXT, '
      + 'retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0) STRICT; '
      + 'CREATE INDEX IF NOT EXISTS remake_jalen_retry ON jalen_jobs(retry_at); '
      + 'CREATE INDEX IF NOT EXISTS remake_jalen_daily ON jalen_jobs(operator, principal, date) WHERE session_id IS NOT NULL;')
    const jalenColumns = this.db.prepare('PRAGMA table_info(jalen_jobs)').all()
    if (!jalenColumns.some(column => column.name === 'tenant_folder')) this.db.exec('ALTER TABLE jalen_jobs ADD COLUMN tenant_folder TEXT')
    if (!jalenColumns.some(column => column.name === 'tenant_name')) this.db.exec('ALTER TABLE jalen_jobs ADD COLUMN tenant_name TEXT')
    this.db.exec('CREATE TABLE IF NOT EXISTS remake_tenant_folders (principal TEXT PRIMARY KEY, owner TEXT NOT NULL, '
      + 'folder TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL) STRICT')
    this.db.exec('CREATE TABLE IF NOT EXISTS remake_cleanup (job_id TEXT PRIMARY KEY) STRICT')
    this.db.exec('CREATE TABLE IF NOT EXISTS remake_replies ('
      + 'reply_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, message TEXT NOT NULL, replied_at TEXT NOT NULL, '
      + 'sender TEXT NOT NULL, synced INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL) STRICT; '
      + 'CREATE INDEX IF NOT EXISTS remake_replies_pending ON remake_replies(job_id) WHERE synced = 0')
    this.scheduleOutbox(0)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stopping.abort()
    clearTimeout(this.outboxTimer)
    this.db.close()
  }

  /** Resolve only an acknowledged daily Session in the configured operator's account. */
  operatorDailySession(user: string, date: string): string | undefined {
    const actor = this.account(user)
    const target = this.settings.jalen
    if (actor === undefined || target === undefined || actor.name !== target.operator || actor.principal !== target.operatorPrincipal) return undefined
    const session = this.db.prepare('SELECT session_id FROM jalen_jobs WHERE operator = ? AND principal = ? AND workspace_id = ? '
      + 'AND date = ? AND session_id IS NOT NULL LIMIT 1').get(actor.name, actor.principal, target.workspaceId, date)?.session_id
    return typeof session === 'string' ? session : undefined
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL, user: string | undefined): Promise<void> {
    try {
      await this.dispatch(req, res, url, user)
    } catch (error) {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      if (error instanceof VideoRemakeError) {
        if (error.status === 413) sendPayloadTooLarge(res)
        else sendJson(res, error.status, { error: error.message })
        return
      }
      if (error instanceof AdminAuthorizationError) { sendJson(res, 403, { error: '请求来源不匹配' }); return }
      console.error('gateway: video remake request failed:', error instanceof Error ? error.name : 'unknown')
      sendJson(res, 500, { error: '处理失败，请重试' })
    }
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse, url: URL, user: string | undefined): Promise<void> {
    const method = req.method ?? ''
    const path = url.pathname
    const actor = this.account(user)
    const submits = actor !== undefined && this.canSubmit(actor)
    const operates = actor !== undefined && actor.principal !== `legacy:${actor.name}` && this.settings.operators.includes(actor.name)
    if (path === API + '/access' && method === 'GET') { sendJson(res, 200, { submit: submits, operator: operates }); return }
    if (path === API + '/notifications' && method === 'GET') {
      if (!bearerMatches(req.headers.authorization, await credential(this.settings.notificationTokenFile))) {
        throw new VideoRemakeError(401, 'unauthorized')
      }
      sendJson(res, 200, { jobs: this.pendingJobs() })
      return
    }
    if (path === VIDEO_REMAKE_INBOX_PATH && method === 'GET' && operates) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; media-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'" })
      res.end(VIDEO_REMAKE_INBOX)
      return
    }
    if (path === API + '/jobs' && method === 'GET' && operates && actor !== undefined) {
      sendJson(res, 200, { jobs: this.operatorJobs(actor), deliveryDirectory: this.settings.deliveryDir }); return
    }
    if (path === API + '/jobs' && method === 'POST' && submits && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      const input = parseJob(await readJson(req), this.settings)
      this.assertCurrent(actor)
      this.assertCanSubmit(actor)
      await this.reclaimStaging(actor)
      this.assertCurrent(actor)
      this.assertCanSubmit(actor)
      sendJson(res, 200, this.startJob(actor, input))
      return
    }
    const match = JOB_ROUTE.exec(path)
    const id = match?.[1]
    if (id === undefined || !JOB_ID.test(id)) throw new VideoRemakeError(404, 'not found')
    const action = match?.[2]
    if (action === 'preview' && method === 'GET' && actor !== undefined) {
      await this.preview(req, res, actor, id)
      return
    }
    if (action === 'delivery-target' && method === 'GET') {
      const operator = await this.deliveryActor(req, actor, operates)
      const job = this.operatorJob(id, operator.account)
      if (job.stage !== 'claimed' && job.stage !== 'delivering' && job.stage !== 'delivered') {
        throw new VideoRemakeError(409, '请先领取任务')
      }
      const target = this.jalenJob(id)
      sendJson(res, 200, { id, directory: job.directory ?? target?.delivery_client_dir ?? this.settings.deliveryDir })
      return
    }
    if (action === 'deliver' && method === 'POST') {
      const operator = await this.deliveryActor(req, actor, operates)
      const body = await readJson(req)
      if (!isRecord(body) || (body.filename !== undefined
        && (typeof body.filename !== 'string' || !safeFileName(body.filename) || !/\.mp4$/iu.test(body.filename)))) {
        throw new VideoRemakeError(400, '请提供有效的 MP4 文件名')
      }
      const filename = typeof body.filename === 'string' ? body.filename : undefined
      sendJson(res, 200, await this.exclusive(id, () => this.deliver(id, operator, filename)))
      return
    }
    if (action === 'submit' && method === 'POST' && submits && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      sendJson(res, 200, await this.exclusive(id, () => this.submit(id, actor)))
      return
    }
    if (match?.[3] !== undefined && method === 'PUT' && submits && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      const index = Number(match[3])
      await this.exclusive(id, () => this.upload(req, id, actor, index))
      sendJson(res, 200, { index })
      return
    }
    if (action === 'claim' && method === 'POST' && operates && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      sendJson(res, 200, await this.exclusive(id, () => this.claim(id, actor)))
      return
    }
    if (action === 'reject' && method === 'POST' && operates && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      await this.exclusive(id, async () => { this.reject(id, actor) })
      sendJson(res, 202, { id, stage: 'rejected' })
      return
    }
    if (action === 'reply' && method === 'POST' && operates && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      const message = parseReplyMessage(await readJson(req))
      const replyId = await this.exclusive(id, async () => this.enqueueReply(id, actor, message))
      sendJson(res, 200, { id, replyId })
      return
    }
    if (match?.[3] !== undefined && method === 'GET' && operates && actor !== undefined) {
      await this.download(req, res, this.operatorJob(id, actor), actor, Number(match[3]), url.searchParams.get('inline') === '1')
      return
    }
    if (action === undefined && method === 'GET' && operates && actor !== undefined) {
      const job = this.operatorJob(id, actor)
      const tenantDisplayName = loadUsers(this.usersFile).get(job.owner)?.displayName?.trim()
      const deliveryPrepared = await this.deliveryPrepared(job)
      const current = this.operatorJob(id, actor)
      sendJson(res, 200, { ...this.view(current), tenantDisplayName,
        deliveryPrepared: current.stage === job.stage && deliveryPrepared }); return
    }
    if (actor === undefined) throw new VideoRemakeError(401, '请先登录')
    throw new VideoRemakeError(404, 'not found')
  }

  private account(name: string | undefined): Account | undefined {
    if (name === undefined || isDeleting(name)) return undefined
    const principal = accountPrincipal(loadUsers(this.usersFile).get(name))
    return principal === undefined ? undefined : { name, principal }
  }

  private isCurrent(account: Account): boolean { return this.account(account.name)?.principal === account.principal }

  private assertCurrent(account: Account): void {
    if (!this.isCurrent(account)) throw new VideoRemakeError(409, '账号已变更')
  }

  private canSubmit(account: Account): boolean {
    const user = loadUsers(this.usersFile).get(account.name)
    return !isDeleting(account.name) && accountPrincipal(user) === account.principal && user !== undefined
      && (this.settings.submitters.includes(account.name) || this.settings.submitterRoles.includes(user.role ?? this.defaultRole))
  }

  private assertCanSubmit(account: Account): void {
    if (!this.canSubmit(account)) throw new VideoRemakeError(403, '当前账号没有视频复刻权限')
  }

  private job(id: string): JobRow {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined
    if (row === undefined) throw new VideoRemakeError(404, '任务不存在')
    return row
  }

  private jalenJob(id: string): JalenJob | undefined {
    return this.db.prepare('SELECT * FROM jalen_jobs WHERE job_id = ?').get(id) as JalenJob | undefined
  }

  private routedTo(target: JalenJob, actor: Account): boolean {
    const active = this.settings.jalen
    return active !== undefined && target.operator === actor.name && target.principal === actor.principal
      && target.operator === active.operator && target.principal === active.operatorPrincipal && target.workspace_id === active.workspaceId
  }

  private ownedJob(id: string, actor: Account): JobRow {
    const job = this.job(id)
    if (job.owner !== actor.name || job.principal !== actor.principal) throw new VideoRemakeError(404, '任务不存在')
    this.assertCurrent(actor)
    return job
  }

  private operatorJob(id: string, actor: Account): JobRow {
    const job = this.job(id)
    this.assertCurrent(actor)
    this.assertCurrent({ name: job.owner, principal: job.principal })
    const target = this.jalenJob(id)
    if (job.stage === 'staging' || job.stage === 'submitting'
      || (target !== undefined && (target.phase === 'waiting' || !this.routedTo(target, actor)))
      || (job.operator !== null && (job.operator !== actor.name || job.operator_principal !== actor.principal))) {
      throw new VideoRemakeError(404, '任务不存在')
    }
    return job
  }

  private view(job: JobRow): object {
    const target = this.jalenJob(job.id)
    return { id: job.id, submitter: job.owner, mode: job.mode, notes: job.notes, files: this.files(job),
      createdAt: target?.submitted_at ?? job.created_at, stage: job.stage, filename: job.filename, directory: job.directory,
      ...(target === undefined ? {} : { workDirectory: win32.join(target.work_client_dir, target.tenant_folder ?? job.id) }) }
  }

  private files(job: JobRow): Material[] { return JSON.parse(job.files) as Material[] }

  private pendingJobs(): object[] {
    const rows = this.db.prepare("SELECT id, owner, principal, mode, created_at FROM jobs WHERE stage = 'pending' ORDER BY created_at, id")
      .iterate() as Iterable<Pick<JobRow, 'id' | 'owner' | 'principal' | 'mode' | 'created_at'> & Record<string, SQLOutputValue>>
    const users = loadUsers(this.usersFile)
    const results: object[] = []
    for (const row of rows) {
      if (isDeleting(row.owner) || accountPrincipal(users.get(row.owner)) !== row.principal) continue
      const target = this.jalenJob(row.id)
      if (target === undefined) results.push({ id: row.id, mode: row.mode, createdAt: row.created_at })
      else {
        const actor = this.account(target.operator)
        if (actor === undefined || !this.routedTo(target, actor) || target.session_id === null) continue
        results.push({ id: row.id, mode: row.mode, createdAt: target.submitted_at, openPath: videoRemakeDailyPath(target.date) })
      }
      if (results.length >= NOTIFICATION_LIMIT) break
    }
    return results
  }

  private operatorJobs(actor: Account): object[] {
    const rows = this.db.prepare("SELECT * FROM jobs WHERE NOT EXISTS (SELECT 1 FROM jalen_jobs WHERE job_id = jobs.id) "
      + "AND (stage = 'pending' OR (operator = ? AND operator_principal = ? AND stage IN ('claimed','delivering','delivered'))) "
      + "ORDER BY CASE stage WHEN 'pending' THEN 0 WHEN 'delivered' THEN 2 ELSE 1 END, created_at DESC")
      .iterate(actor.name, actor.principal) as Iterable<DatabaseRow>
    const users = loadUsers(this.usersFile)
    const results: object[] = []
    for (const row of rows) {
      if (isDeleting(row.owner) || accountPrincipal(users.get(row.owner)) !== row.principal) continue
      results.push(this.view(row))
      if (results.length >= NOTIFICATION_LIMIT) break
    }
    return results
  }

  private startJob(actor: Account, input: JobInput): object {
    const existing = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(input.jobId) as JobRow | undefined
    const files = JSON.stringify(input.files)
    if (existing !== undefined) {
      if (existing.owner !== actor.name || existing.principal !== actor.principal) throw new VideoRemakeError(404, '任务不存在')
      if (this.busy.has(input.jobId)) throw new VideoRemakeError(409, '此任务正在更新，请稍后重试')
      if (existing.session_id !== input.sessionId || existing.mode !== input.mode || existing.notes !== input.notes
        || existing.files !== files) throw new VideoRemakeError(409, '任务内容已经变更，请重新提交')
      if (existing.stage === 'staging') this.touchStaging(existing.id)
      return { id: existing.id, stage: existing.stage }
    }
    const count = this.db.prepare("SELECT count(*) AS n FROM jobs WHERE owner = ? AND principal = ? AND stage IN ('staging','submitting')")
      .get(actor.name, actor.principal)?.n
    if (typeof count === 'number' && count >= MAX_STAGED) throw new VideoRemakeError(429, '未提交的任务过多，请联系负责人')
    this.db.prepare('INSERT INTO jobs (id, owner, principal, session_id, mode, notes, files, created_at, stage) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(input.jobId, actor.name, actor.principal, input.sessionId, input.mode, input.notes, files, new Date().toISOString(), 'staging')
    return { id: input.jobId, stage: 'staging' }
  }

  private touchStaging(id: string): void {
    this.db.prepare('UPDATE jobs SET staging_activity_at = ? WHERE id = ?').run(new Date().toISOString(), id)
  }

  private async reclaimStaging(actor: Account): Promise<void> {
    const cutoff = new Date(Date.now() - STAGING_IDLE_MS).toISOString()
    const expired = this.db.prepare("SELECT id FROM jobs WHERE owner = ? AND principal = ? AND stage = 'staging' "
      + 'AND COALESCE(staging_activity_at, created_at) <= ?').all(actor.name, actor.principal, cutoff)
    const stillExpired = this.db.prepare("SELECT 1 FROM jobs WHERE id = ? AND owner = ? AND principal = ? AND stage = 'staging' "
      + 'AND COALESCE(staging_activity_at, created_at) <= ?')
    for (const { id } of expired) {
      if (typeof id !== 'string' || this.busy.has(id) || stillExpired.get(id, actor.name, actor.principal, cutoff) === undefined) continue
      await this.exclusive(id, async () => {
        await rm(join(this.settings.stateDir, 'materials', id), { recursive: true, force: true })
        this.db.prepare('DELETE FROM jobs WHERE id = ?').run(id)
      })
    }
  }

  private async exclusive<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw new VideoRemakeError(409, '此任务正在更新，请稍后重试')
    this.busy.add(id)
    try { return await run() } finally { this.busy.delete(id) }
  }

  private materialPath(job: JobRow, index: number): string { return join(this.settings.stateDir, 'materials', job.id, String(index)) }

  private async upload(req: IncomingMessage, id: string, actor: Account, index: number): Promise<void> {
    const job = this.ownedJob(id, actor)
    if (job.stage !== 'staging') throw new VideoRemakeError(409, '任务已经提交')
    const file = this.files(job)[index]
    if (file === undefined) throw new VideoRemakeError(404, '素材不存在')
    const type = (req.headers['content-type'] ?? '').split(';', 1)[0]
    if (type !== file.mediaType && type !== 'application/octet-stream' && type !== '') {
      throw new VideoRemakeError(415, '素材格式与声明不符')
    }
    if (req.headers['content-length'] !== undefined && Number(req.headers['content-length']) !== file.size) {
      throw new VideoRemakeError(413, '素材实际大小与声明不符')
    }
    const target = this.materialPath(job, index)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const temp = target + '.' + randomUUID() + '.upload'
    try {
      await pipeline(Readable.from(exactRequestBytes(req, file.size)), createWriteStream(temp, { flags: 'wx', mode: 0o600 }))
      this.assertCurrent(actor)
      this.assertCanSubmit(actor)
      await rename(temp, target)
      this.touchStaging(id)
    } finally {
      await rm(temp, { force: true })
    }
  }

  private async submit(id: string, actor: Account): Promise<object> {
    const job = this.ownedJob(id, actor)
    if (job.stage !== 'staging' && job.stage !== 'submitting') return { id, stage: job.stage }
    const files = this.files(job)
    for (let i = 0; i < files.length; i++) {
      const material = await stat(this.materialPath(job, i)).catch(() => undefined)
      if (material?.isFile() !== true || material.size !== files[i]?.size) throw new VideoRemakeError(409, '请先上传全部素材')
    }
    this.assertCurrent(actor)
    this.assertCanSubmit(actor)
    if (job.stage === 'staging') this.acceptSubmission(job)
    try { await this.finishSubmission(job) } finally { this.scheduleOutbox(0) }
    return { id, stage: 'pending' }
  }

  private acceptSubmission(job: JobRow): void {
    const target = this.settings.jalen
    const now = new Date()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare("UPDATE jobs SET stage = 'submitting' WHERE id = ?").run(job.id)
      if (target !== undefined) {
        const tenant = this.tenantFolder(job)
        this.db.prepare('INSERT INTO jalen_jobs (job_id, operator, principal, workspace_id, work_dir, work_client_dir, '
          + "delivery_dir, delivery_client_dir, date, submitted_at, phase, tenant_folder, tenant_name) VALUES (?,?,?,?,?,?,?,?,?,?,'waiting',?,?)")
          .run(job.id, target.operator, target.operatorPrincipal, target.workspaceId, target.workDir, target.workClientDir,
            join(this.settings.deliveryDir, tenant.folder), win32.join(target.deliveryClientDir, tenant.folder),
            videoRemakeLocalDate(now), now.toISOString(), tenant.folder, tenant.name)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private tenantFolder(job: JobRow): { folder: string; name: string } {
    const users = loadUsers(this.usersFile)
    const currentName = users.get(job.owner)?.displayName?.trim() || job.owner
    const matches = [...users.values()].filter(user => (user.displayName?.trim() || user.name) === currentName)
    const keyLabel = matches.length === 1 ? currentName : job.owner
    const previous = this.db.prepare('SELECT folder, display_name FROM remake_tenant_folders WHERE principal = ?').get(job.principal)
    if (previous !== undefined && typeof previous.folder === 'string' && typeof previous.display_name === 'string') {
      return { folder: previous.folder, name: keyLabel }
    }
    const name = currentName
    const preferred = safeFileName(name) ? name : job.owner
    const conflictsWithWork = this.settings.jalen !== undefined
      && overlappingRoots(join(this.settings.deliveryDir, preferred), this.settings.jalen.workDir)
    const collision = this.db.prepare('SELECT principal FROM remake_tenant_folders WHERE folder = ? COLLATE NOCASE').get(preferred)
    const folder = collision === undefined && !conflictsWithWork ? preferred : `${preferred}（${job.owner}）`
    if (!safeFileName(folder) || this.db.prepare('SELECT principal FROM remake_tenant_folders WHERE folder = ? COLLATE NOCASE').get(folder)) {
      throw new Error('video remake tenant folder collision')
    }
    this.db.prepare('INSERT INTO remake_tenant_folders (principal, owner, folder, display_name) VALUES (?,?,?,?)')
      .run(job.principal, job.owner, folder, name)
    return { folder, name: keyLabel }
  }

  private async finishSubmission(job: JobRow): Promise<void> {
    await this.postEvent(job, 'submitted')
    this.stopping.signal.throwIfAborted()
    this.db.prepare("UPDATE jobs SET stage = 'pending' WHERE id = ?").run(job.id)
  }

  private async claim(id: string, actor: Account): Promise<object> {
    const job = this.operatorJob(id, actor)
    if (job.stage === 'rejected') throw new VideoRemakeError(409, '任务已拒接')
    if (job.stage !== 'pending') return { id, stage: job.stage }
    this.db.prepare("UPDATE jobs SET stage = 'claimed', operator = ?, operator_principal = ? WHERE id = ?")
      .run(actor.name, actor.principal, id)
    return { id, stage: 'claimed' }
  }

  private reject(id: string, operator: Account): void {
    const job = this.job(id)
    const target = this.jalenJob(id)
    if (target === undefined || !this.routedTo(target, operator) || target.session_id === null
      || (job.operator !== null && (job.operator !== operator.name || job.operator_principal !== operator.principal))) {
      throw new VideoRemakeError(404, '任务不存在')
    }
    this.assertOperatorDispatch(job, target, operator)
    if (job.stage === 'rejected') return
    if (job.stage !== 'pending' && job.stage !== 'claimed') throw new VideoRemakeError(409, '当前任务无法拒接')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare("UPDATE jobs SET stage = 'rejected' WHERE id = ?").run(id)
      this.db.prepare('UPDATE jalen_jobs SET retry_at = 0, attempts = 0 WHERE job_id = ?').run(id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.scheduleOutbox(0)
  }

  private enqueueReply(id: string, actor: Account, message: string): string {
    const job = this.operatorJob(id, actor)
    if (job.stage === 'rejected') throw new VideoRemakeError(409, '任务已拒接')
    const target = this.jalenJob(id)
    if (target === undefined || target.session_id === null || !this.routedTo(target, actor)) {
      throw new VideoRemakeError(404, '任务不存在')
    }
    this.assertOperatorDispatch(job, target, actor)
    const replyId = randomUUID()
    const repliedAt = new Date().toISOString()
    this.db.prepare('INSERT INTO remake_replies (reply_id, job_id, message, replied_at, sender, synced, created_at) VALUES (?,?,?,?,?,0,?)')
      .run(replyId, id, message, repliedAt, actor.name, repliedAt)
    this.db.prepare('UPDATE jalen_jobs SET retry_at = 0, attempts = 0 WHERE job_id = ?').run(id)
    this.scheduleOutbox(0)
    return replyId
  }

  private async deliveryActor(req: IncomingMessage, actor: Account | undefined, operates: boolean): Promise<DeliveryActor> {
    if (req.headers.authorization === undefined && actor !== undefined && operates) {
      assertSameOrigin(req.headers, req.method ?? '')
      return { account: actor, verifyOnGateway: true }
    }
    const token = await credential(this.settings.deliveryTokenFile)
    if (token !== undefined && bearerMatches(req.headers.authorization, token)
      && !bearerMatches(req.headers.authorization, await credential(this.settings.notificationTokenFile))) {
      const operator = this.account(this.settings.deliveryOperator)
      if (operator !== undefined) return { account: operator, verifyOnGateway: false }
    }
    throw new VideoRemakeError(401, '需要交付权限')
  }

  private async deliver(id: string, { account: operator, verifyOnGateway }: DeliveryActor, requestedFilename?: string): Promise<object> {
    const job = this.operatorJob(id, operator)
    if (job.stage === 'rejected') throw new VideoRemakeError(409, '任务已拒接')
    if (job.stage === 'pending') throw new VideoRemakeError(409, '请先领取任务')
    if (job.stage === 'delivered') {
      if (requestedFilename !== undefined && job.filename !== requestedFilename) throw new VideoRemakeError(409, '任务已交付其他文件')
      return { id, stage: 'delivered', filename: job.filename, directory: job.directory }
    }
    const target = this.jalenJob(id)
    const recordedFilename = job.stage === 'delivering' ? job.filename ?? undefined
      : target === undefined ? undefined : await this.readDeliveryFilename(target.work_dir, id, target.tenant_folder)
    if (target !== undefined && requestedFilename !== undefined && recordedFilename !== requestedFilename) {
      throw new VideoRemakeError(409, '终稿文件名与本任务的 delivery.json 不匹配')
    }
    const filename = recordedFilename ?? requestedFilename
    if (filename === undefined) throw new VideoRemakeError(400, '请提供此任务的终稿文件名')
    if (job.stage === 'delivering' && job.filename !== filename) throw new VideoRemakeError(409, '请用同一个终稿重试交付')
    const directory = job.directory ?? target?.delivery_client_dir ?? this.settings.deliveryDir
    if (verifyOnGateway) await this.deliveryFile(target?.delivery_dir ?? directory, filename)
    this.assertCurrent(operator)
    this.db.prepare("UPDATE jobs SET stage = 'delivering', filename = ?, directory = ? WHERE id = ?").run(filename, directory, id)
    try { await this.finishDelivery(id, operator) } finally { this.scheduleOutbox(0) }
    return { id, stage: 'delivered', filename, directory }
  }

  private async readDeliveryFilename(workDir: string, jobId: string, tenantFolder: string | null): Promise<string> {
    const manifest = tenantFolder === null ? join(workDir, jobId, 'delivery.json') : join(workDir, tenantFolder, jobId + '-delivery.json')
    const file = await lstat(manifest).catch(() => undefined)
    if (file?.isFile() !== true || file.size === 0 || file.size > 4096) {
      throw new VideoRemakeError(409, '请先在交付目录中保存本任务的 delivery.json')
    }
    let value: unknown
    try { value = JSON.parse(await readFile(manifest, 'utf8')) }
    catch { throw new VideoRemakeError(409, '本任务的 delivery.json 无法读取') }
    if (!isRecord(value) || value.version !== 1 || value.jobId !== jobId || typeof value.filename !== 'string'
      || !safeFileName(value.filename) || !/\.mp4$/iu.test(value.filename)) {
      throw new VideoRemakeError(409, '本任务的 delivery.json 与交付文件名不匹配')
    }
    return value.filename
  }

  private async deliveryPrepared(job: JobRow): Promise<boolean> {
    if (job.stage !== 'pending' && job.stage !== 'claimed' && job.stage !== 'delivering') return false
    const target = this.jalenJob(job.id)
    if (target === undefined) return false
    try {
      const filename = job.stage === 'delivering' && job.filename !== null
        ? job.filename : await this.readDeliveryFilename(target.work_dir, job.id, target.tenant_folder)
      await this.deliveryFile(target.delivery_dir, filename)
      return true
    } catch (error) {
      if (error instanceof VideoRemakeError) return false
      throw error
    }
  }

  private async finishDelivery(id: string, operator: Account): Promise<void> {
    const job = this.job(id)
    if (job.filename === null || job.directory === null) throw new Error('incomplete video remake delivery')
    await this.postEvent(job, 'delivered', { filename: job.filename, directory: job.directory }, operator)
    this.stopping.signal.throwIfAborted()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare("UPDATE jobs SET stage = 'delivered' WHERE id = ?").run(id)
      this.db.prepare('UPDATE jalen_jobs SET retry_at = 0, attempts = 0 WHERE job_id = ?').run(id)
      this.db.prepare('INSERT OR IGNORE INTO remake_cleanup (job_id) SELECT job_id FROM jalen_jobs WHERE job_id = ? AND tenant_folder IS NOT NULL').run(id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private async deliveryFile(directory: string, filename: string) {
    const requested = await lstat(directory).catch(() => undefined)
    const root = await realpath(directory).catch(() => undefined)
    const folder = root === undefined ? undefined : await lstat(root).catch(() => undefined)
    if (root === undefined || folder?.isDirectory() !== true || requested?.isDirectory() !== true) {
      throw new VideoRemakeError(409, '网关无法打开交付目录，请用本机发布终稿')
    }
    if (overlappingRoots(await realpath(this.settings.stateDir), root)) {
      throw new VideoRemakeError(409, '交付目录与素材存储重叠')
    }
    const path = join(root, filename)
    const entry = await lstat(path).catch(() => undefined)
    if (entry?.isFile() !== true || entry.size === 0) {
      throw new VideoRemakeError(409, '请确认终稿已放入交付目录，且文件名和 .mp4 扩展名完整')
    }
    return { path, entry }
  }

  private async preview(req: IncomingMessage, res: ServerResponse, actor: Account, id: string): Promise<void> {
    const job = this.ownedJob(id, actor)
    const filename = job.filename
    if (job.stage !== 'delivered' || job.directory === null || filename === null || !safeFileName(filename) || !/\.mp4$/iu.test(filename)) {
      throw new VideoRemakeError(404, '成片暂不可用')
    }
    const directory = this.jalenJob(id)?.delivery_dir ?? job.directory
    const { path, entry } = await this.deliveryFile(directory, filename)
    const file = await open(path, 'r').catch(() => undefined)
    if (file === undefined) throw new VideoRemakeError(404, '成片暂不可用')
    try {
      const opened = await file.stat()
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino || opened.size !== entry.size) {
        throw new VideoRemakeError(404, '成片暂不可用')
      }
      this.assertCurrent(actor)
      await streamMedia(req, res, { name: filename, size: opened.size, mediaType: 'video/mp4' }, true,
        range => file.createReadStream(range))
    } finally {
      await file.close()
    }
  }

  private async download(req: IncomingMessage, res: ServerResponse, job: JobRow, operator: Account, index: number, inline: boolean): Promise<void> {
    const item = this.files(job)[index]
    if (item === undefined) throw new VideoRemakeError(404, '素材不存在')
    const target = this.materialPath(job, index)
    const file = await lstat(target).catch(() => undefined)
    if (file?.isFile() !== true || file.size !== item.size) throw new VideoRemakeError(404, '素材不存在')
    this.assertCurrent({ name: job.owner, principal: job.principal })
    this.assertCurrent(operator)
    await streamMedia(req, res, item, inline, range => createReadStream(target, range))
  }

  private scheduleOutbox(delay: number): void {
    if (this.closed || this.settings.jalen === undefined) return
    if (this.outboxRunning) {
      if (delay === 0) this.outboxWake = true
      return
    }
    if (this.outboxTimer !== undefined && delay !== 0) return
    clearTimeout(this.outboxTimer)
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = undefined
      void this.drainOutbox()
    }, delay)
    this.outboxTimer.unref()
  }

  private async drainOutbox(): Promise<void> {
    if (this.closed || this.outboxRunning) return
    this.outboxRunning = true
    try {
      const due = this.db.prepare('SELECT r.job_id, r.attempts FROM jalen_jobs r JOIN jobs j ON j.id = r.job_id '
        + "WHERE r.retry_at <= ? AND (j.stage IN ('submitting','delivering') OR "
        + "(j.stage = 'rejected' AND r.phase <> 'rejected') OR "
        + "(j.stage = 'pending' AND r.phase = 'waiting') OR (j.stage = 'delivered' AND (r.phase = 'ready' "
        + 'OR EXISTS (SELECT 1 FROM remake_cleanup c WHERE c.job_id = j.id))) OR '
        + 'EXISTS (SELECT 1 FROM remake_replies q WHERE q.job_id = j.id AND q.synced = 0)) '
        + 'ORDER BY r.retry_at, r.submitted_at, r.job_id LIMIT ?').all(Date.now(), OUTBOX_BATCH)
      for (const row of due) {
        if (this.closed) return
        const { job_id: id, attempts } = row
        if (typeof id !== 'string' || typeof attempts !== 'number' || this.busy.has(id)) continue
        try { await this.exclusive(id, () => this.runOutboxJob(id)) } catch (error) {
          if (this.closed) return
          const delay = OUTBOX_RETRY_MS * 2 ** Math.min(attempts, 4)
          this.db.prepare('UPDATE jalen_jobs SET retry_at = ?, attempts = attempts + 1 WHERE job_id = ?').run(Date.now() + delay, id)
          if (attempts === 0) console.warn('gateway: video remake queued for retry:', id, error instanceof Error ? error.name : 'unknown')
        }
      }
    } catch (error) {
      if (!this.closed) console.error('gateway: video remake outbox failed:', error instanceof Error ? error.name : 'unknown')
    } finally {
      this.outboxRunning = false
      const immediate = this.outboxWake
      this.outboxWake = false
      this.scheduleOutbox(immediate ? 0 : OUTBOX_RETRY_MS)
    }
  }

  private assertOperatorDispatch(job: JobRow, target: JalenJob, operator: Account): void {
    this.stopping.signal.throwIfAborted()
    this.assertCurrent({ name: job.owner, principal: job.principal })
    this.assertCurrent(operator)
    if (!this.routedTo(target, operator)) throw new Error('video remake operator target changed')
  }

  private async runOutboxJob(id: string): Promise<void> {
    let job = this.job(id)
    const target = this.jalenJob(id)
    if (target === undefined) return
    if (job.stage === 'submitting') {
      await this.finishSubmission(job)
      job = this.job(id)
    }
    const operator = { name: target.operator, principal: target.principal }
    this.assertOperatorDispatch(job, target, operator)
    if (job.stage === 'rejected') {
      if (target.phase !== 'rejected') {
        await this.postOperatorEvent(job, target, operator, { stage: 'rejected' })
        await this.postEvent(job, 'rejected', undefined, operator)
        this.db.prepare("UPDATE jalen_jobs SET phase = 'rejected', retry_at = 0, attempts = 0 WHERE job_id = ?").run(id)
      }
      await this.flushReplies(job, this.jalenJob(id) ?? target, operator)
      return
    }
    if (job.stage === 'delivering') {
      await this.finishDelivery(job.id, operator)
      job = this.job(id)
    }
    if (job.stage === 'pending' && target.phase === 'waiting') {
      const files = this.files(job)
      const task = {
        workDirectory: win32.join(target.work_client_dir, target.tenant_folder ?? id), deliveryDirectory: target.delivery_client_dir,
        ...(target.tenant_folder === null ? {} : { tenantName: target.tenant_name,
          requestManifest: win32.join(target.work_client_dir, target.tenant_folder, id + '-request.json'),
          deliveryManifest: win32.join(target.work_client_dir, target.tenant_folder, id + '-delivery.json') }),
        submittedAt: target.submitted_at, submitter: job.owner, notes: job.notes, files: files.map(({ name, role }) => ({ name, role })),
      }
      try {
        await publishWorkPackage({
          id, mode: job.mode, notes: job.notes, submittedAt: target.submitted_at, files,
          root: target.work_dir, privateRoot: this.settings.stateDir,
          inputPath: index => this.materialPath(job, index),
          check: () => { this.assertOperatorDispatch(job, target, operator) },
          ...(target.tenant_folder === null ? {} : { tenantFolder: target.tenant_folder }),
        })
      } catch (error) {
        this.assertOperatorDispatch(job, target, operator)
        const sessionId = await this.postOperatorEvent(job, target, operator, { stage: 'waiting', ...task })
        this.db.prepare('UPDATE jalen_jobs SET session_id = ? WHERE job_id = ?').run(sessionId, id)
        throw error
      }
      this.assertOperatorDispatch(job, target, operator)
      const sessionId = await this.postOperatorEvent(job, target, operator, { stage: 'ready', ...task })
      this.db.prepare("UPDATE jalen_jobs SET phase = 'ready', session_id = ?, retry_at = 0, attempts = 0 WHERE job_id = ?").run(sessionId, id)
    }
    if (job.stage === 'delivered' && target.phase === 'ready') {
      if (job.filename === null || job.directory === null) throw new Error('incomplete video remake delivery')
      await this.postOperatorEvent(job, target, operator, { stage: 'delivered', filename: job.filename, directory: job.directory })
      this.db.prepare("UPDATE jalen_jobs SET phase = 'delivered', retry_at = 0, attempts = 0 WHERE job_id = ?").run(id)
    }
    if (job.stage === 'delivered' && target.tenant_folder !== null
      && this.db.prepare('SELECT 1 FROM remake_cleanup WHERE job_id = ?').get(id) !== undefined) {
      try {
        await cleanTenantWork({
          id, mode: job.mode, notes: job.notes, submittedAt: target.submitted_at, files: this.files(job),
          root: target.work_dir, privateRoot: this.settings.stateDir, tenantFolder: target.tenant_folder,
          inputPath: index => this.materialPath(job, index),
          check: () => { this.assertOperatorDispatch(job, target, operator) },
        })
      } catch (error) {
        console.warn('gateway: video remake work cleanup failed; will retry:', id, error instanceof Error ? error.message : 'unknown')
        throw error
      }
      this.db.prepare('DELETE FROM remake_cleanup WHERE job_id = ?').run(id)
    }
    const current = this.jalenJob(id)
    if (current !== undefined) await this.flushReplies(job, current, operator)
  }

  private async flushReplies(job: JobRow, target: JalenJob, operator: Account): Promise<void> {
    if (target.phase === 'waiting' || target.session_id === null) return
    const pending = this.db.prepare('SELECT reply_id, message, replied_at, sender FROM remake_replies '
      + 'WHERE job_id = ? AND synced = 0 ORDER BY created_at, reply_id').all(job.id) as Array<{
      reply_id: string
      message: string
      replied_at: string
      sender: string
    }>
    for (const row of pending) {
      const reply = { replyId: row.reply_id, message: row.message, repliedAt: row.replied_at, sender: row.sender }
      await this.postOperatorEvent(job, target, operator, { stage: 'reply', ...reply })
      await this.postEvent(job, 'reply', reply, operator)
      this.db.prepare('UPDATE remake_replies SET synced = 1 WHERE reply_id = ?').run(row.reply_id)
    }
  }

  private async postOperatorEvent(job: JobRow, target: JalenJob, operator: Account, data: object): Promise<string> {
    const receipt = await this.postCallback(operator, VIDEO_REMAKE_OPERATOR_EVENT_PATH, {
      workspaceId: target.workspace_id, date: target.date, record: { jobId: job.id, mode: job.mode, ...data },
    }, () => { this.assertOperatorDispatch(job, target, operator) })
    if (receipt.sessionId !== 'video-remake-' + target.date) throw new Error('unexpected video remake operator Session')
    return receipt.sessionId
  }

  private async postEvent(job: JobRow, stage: 'submitted' | 'delivered' | 'rejected' | 'reply', extras?: { filename: string; directory: string } | { replyId: string; message: string; repliedAt: string; sender: string }, operator?: Account): Promise<void> {
    const actor = { name: job.owner, principal: job.principal }
    await this.postCallback(actor, VIDEO_REMAKE_EVENT_PATH, { jobId: job.id, sessionId: job.session_id, mode: job.mode, stage, ...extras }, () => {
      this.assertCurrent(actor)
      if (operator !== undefined) this.assertCurrent(operator)
    })
  }

  private async postCallback(actor: Account, path: string, data: object, check: () => void): Promise<Record<string, unknown>> {
    this.stopping.signal.throwIfAborted()
    check()
    let backend
    try { backend = await this.supervisor.ensureReady(actor.name) } catch (error) {
      console.warn('gateway: video remake tenant could not start:', error instanceof Error ? error.name : 'unknown')
      throw new VideoRemakeError(503, '原会话暂不可用，请重试')
    }
    this.stopping.signal.throwIfAborted()
    check()
    const token = currentShareToken(actor.name, actor.principal === `legacy:${actor.name}` ? undefined : actor.principal)
    if (token === undefined || !this.supervisor.beginShare(actor.name)) throw new VideoRemakeError(503, '原会话暂不可用，请重试')
    backend.activeSockets += 1
    try {
      const headers = new Headers({ 'content-type': 'application/json',
        authorization: 'Bearer ' + createHmac('sha256', token).update('video-remake-event-v1').digest('hex') })
      if (backend.cookies.size > 0) headers.set('cookie', [...backend.cookies].map(([name, value]) => name + '=' + value).join('; '))
      const upstream = await fetch('http://127.0.0.1:' + backend.port + path, {
        method: 'POST', headers, body: JSON.stringify(data),
        redirect: 'error', signal: AbortSignal.any([this.stopping.signal, AbortSignal.timeout(15_000)]),
      })
      const accepted = await acknowledged(upstream)
      this.stopping.signal.throwIfAborted()
      check()
      if (accepted === undefined) throw new VideoRemakeError(upstream.status === 404 ? 409 : 502,
        upstream.status === 404 ? '原会话不存在，无法写入任务' : '原会话尚未确认更新，请重试')
      return accepted
    } catch (error) {
      if (error instanceof VideoRemakeError) throw error
      throw new VideoRemakeError(502, '原会话尚未确认更新，请重试')
    } finally {
      backend.activeSockets = Math.max(0, backend.activeSockets - 1)
      this.supervisor.touch(backend)
      this.supervisor.endShare(actor.name)
    }
  }
}
