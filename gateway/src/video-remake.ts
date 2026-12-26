/** Gateway-owned, manually handled video remake requests. */

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, realpathSync } from 'node:fs'
import { copyFile, lstat, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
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
import { VideoRemakeFolderTickets } from './video-remake-folders.ts'
import { RemakeComparisons } from './video-remake-comparison.ts'
import { VIDEO_REMAKE_INBOX } from './video-remake-inbox.ts'
import { isTestDeliveryEligible } from './video-remake-test-delivery.ts'
export { isTestDeliveryEligible } from './video-remake-test-delivery.ts'
import {
  cleanTenantWork, overlappingRoots, publishWorkPackage, realpath, VIDEO_REMAKE_OPERATOR_EVENT_PATH, videoRemakeDailyPath, videoRemakeLocalDate,
  windowsDriveDirectory, workDirectoryParts, type WorkRepair,
} from './video-remake-jalen.ts'

const API = '/api/video-remake'
export const VIDEO_REMAKE_INBOX_PATH = '/video-remake/inbox'
export const VIDEO_REMAKE_EVENT_PATH = '/api/internal/video-remake/events'
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const FILE_NAME = /^[^<>:"/\\|?*\x00-\x1f\x7f]{1,180}$/u
const MAX_JSON_BYTES = 48 * 1024
const MAX_STAGED = 12
const STAGING_IDLE_MS = 24 * 60 * 60 * 1000
const MAX_FILES = 16
const NOTIFICATION_LIMIT = 200
const OUTBOX_RETRY_MS = 15_000
const OUTBOX_BATCH = 24
const JOB_ROUTE = /^\/api\/video-remake\/jobs\/([^/]+)(?:\/(claim|submit|deliver|reject|reply|cancel|repair|feedback|seen|preview|delivery-target|directory-open|files\/([0-9]{1,2})))?$/
const DIRECTORY_TICKET_ROUTE = /^\/api\/video-remake\/directory-open\/([a-f0-9]{64})$/
const EDIT_ROUTE = /^\/api\/video-remake\/jobs\/([^/]+)\/edit(?:\/([^/]+)\/(commit|files\/([0-9]{1,2})))?$/
const VIDEO_TYPES: Readonly<Record<string, string>> = {
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
}
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif',
}

type Stage = 'staging' | 'submitting' | 'pending' | 'claimed' | 'delivering' | 'delivered' | 'rejected' | 'cancelled'
type Mode = 'product' | 'person' | 'both'
type Role = 'source' | 'product' | 'person'
interface Material { role: Role; name: string; size: number; mediaType: string }
interface RequestContents { mode: Mode; notes: string; files: Material[] }
interface BatchFields { batchId: string; batchIndex: number; batchSize: number; itemNotes: string }
interface JobInput extends RequestContents { jobId: string; sessionId: string; revisioned: boolean; batch?: BatchFields }
interface EditInput extends RequestContents {
  editId: string
  revision: number
  previousIndices: (number | null)[]
}
interface StoredEdit {
  job_id: string
  id: string
  base_revision: number
  contents: string
  committed_revision: number | null
}
type RevisionRow = Record<string, SQLOutputValue> & { revision: number; files: string; material_refs: string }
interface JobRow {
  simulated: number
  batch_id: string | null
  batch_index: number | null
  batch_size: number | null
  item_notes: string | null
  id: string
  owner: string
  principal: string
  session_id: string
  mode: Mode
  notes: string
  files: string
  created_at: string
  stage: Stage
  revision: number | null
  operator: string | null
  operator_principal: string | null
  filename: string | null
  directory: string | null
  repair: string | null
  root_job_id: string | null
  base_job_id: string | null
  base_version: number | null
  previous_delivery_index: number | null
  delivery_version: number | null
  cancel_sync_required: number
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
  phase: 'waiting' | 'ready' | 'delivered' | 'rejected' | 'cancelled'
  ready_revision: number | null
  tenant_revision: number | null
  start_synced: number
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

function parseFeedback(value: unknown): string {
  if (typeof value !== 'string') throw new VideoRemakeError(400, '请填写 1 到 2000 字的修改点')
  const feedback = value.trim()
  if (feedback.length < 1 || feedback.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(feedback)) {
    throw new VideoRemakeError(400, '请填写 1 到 2000 字的修改点')
  }
  return feedback
}

function parseRepairRequest(raw: unknown): { jobId: string; deliveryVersion: number; feedback: string } {
  if (!isRecord(raw) || typeof raw.jobId !== 'string' || !JOB_ID.test(raw.jobId) || !isRevision(raw.deliveryVersion)) {
    throw new VideoRemakeError(400, '返修信息不正确')
  }
  return { jobId: raw.jobId, deliveryVersion: raw.deliveryVersion, feedback: parseFeedback(raw.feedback) }
}

function parseFeedbackUpdate(raw: unknown): { revision: number; feedback: string } {
  if (!isRecord(raw) || !isRevision(raw.revision) || raw.revision === Number.MAX_SAFE_INTEGER) {
    throw new VideoRemakeError(400, '修改信息不正确')
  }
  return { revision: raw.revision, feedback: parseFeedback(raw.feedback) }
}

function parseOptionalRevision(raw: unknown): number | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) throw new VideoRemakeError(400, '任务版本不正确')
  if (raw.revision === undefined) return undefined
  if (!isRevision(raw.revision)) throw new VideoRemakeError(400, '任务版本不正确')
  return raw.revision
}

function storedRepair(job: Pick<JobRow, 'repair'>): WorkRepair | undefined {
  if (job.repair === null) return undefined
  const value: unknown = JSON.parse(job.repair)
  if (!isRecord(value) || typeof value.rootJobId !== 'string' || typeof value.baseJobId !== 'string'
    || !isRevision(value.baseVersion) || typeof value.feedback !== 'string') throw new Error('invalid video remake repair metadata')
  return { rootJobId: value.rootJobId, baseJobId: value.baseJobId, baseVersion: value.baseVersion, feedback: value.feedback }
}

function parseContents(raw: Record<string, unknown>, settings: VideoRemakeConfig): RequestContents {
  const { mode, notes, files } = raw
  if ((mode !== 'product' && mode !== 'person' && mode !== 'both') || typeof notes !== 'string' || notes.length > 4000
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
  return { mode, notes, files: materials }
}

function parseJob(raw: unknown, settings: VideoRemakeConfig): JobInput {
  if (!isRecord(raw)) throw new VideoRemakeError(400, '任务信息不完整')
  const { jobId, sessionId, revision } = raw
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId) || typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)
    || (revision !== undefined && revision !== 1)) throw new VideoRemakeError(400, '任务信息不正确')
  const { batchId, batchIndex, batchSize, itemNotes = '' } = raw
  const input = { jobId, sessionId, revisioned: revision === 1 && settings.jalen !== undefined, ...parseContents(raw, settings) }
  if (batchId === undefined && batchIndex === undefined && batchSize === undefined && itemNotes === '') return input
  if (typeof batchId !== 'string' || !JOB_ID.test(batchId) || !isRevision(batchIndex)
    || !isRevision(batchSize) || batchIndex > batchSize || typeof itemNotes !== 'string' || itemNotes.length > 4000) {
    throw new VideoRemakeError(400, '批次信息不正确')
  }
  return { ...input, batch: { batchId, batchIndex, batchSize, itemNotes } }
}

function batchFields(job: JobRow) {
  return job.batch_id == null ? {} : {
    batchId: job.batch_id, batchIndex: job.batch_index, batchSize: job.batch_size, itemNotes: job.item_notes ?? '',
  }
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function parseEdit(raw: unknown, settings: VideoRemakeConfig): EditInput {
  if (!isRecord(raw) || typeof raw.editId !== 'string' || !JOB_ID.test(raw.editId) || !isRevision(raw.revision)
    || !Array.isArray(raw.files)) throw new VideoRemakeError(400, '修改信息不正确')
  const contents = parseContents(raw, settings)
  const seen = new Set<number>()
  const previousIndices = raw.files.map((file: unknown) => {
    const index = isRecord(file) ? file.previousIndex : undefined
    if (index === undefined) return null
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= MAX_FILES || seen.has(index)) {
      throw new VideoRemakeError(400, '保留的素材无效')
    }
    seen.add(index)
    return index
  })
  return { editId: raw.editId, revision: raw.revision, ...contents, previousIndices }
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
  private readonly comparisons: RemakeComparisons
  private readonly db: DatabaseSync
  private readonly folderTickets = new VideoRemakeFolderTickets()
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
    this.comparisons = new RemakeComparisons(settings.stateDir)
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS jobs ('
      + 'id TEXT PRIMARY KEY, owner TEXT NOT NULL, principal TEXT NOT NULL, session_id TEXT NOT NULL, mode TEXT NOT NULL, notes TEXT NOT NULL, '
      + 'files TEXT NOT NULL, created_at TEXT NOT NULL, staging_activity_at TEXT, stage TEXT NOT NULL, '
      + 'operator TEXT, operator_principal TEXT, filename TEXT, directory TEXT, repair TEXT, root_job_id TEXT, base_job_id TEXT, '
      + 'base_version INTEGER, previous_delivery_index INTEGER, delivery_version INTEGER, '
      + 'cancel_sync_required INTEGER NOT NULL DEFAULT 0) STRICT; '
      + 'CREATE INDEX IF NOT EXISTS remake_jobs_stage ON jobs(stage, created_at);')
    const jobColumns = this.db.prepare('PRAGMA table_info(jobs)').all()
    if (!jobColumns.some(column => column.name === 'staging_activity_at')) this.db.exec('ALTER TABLE jobs ADD COLUMN staging_activity_at TEXT')
    if (!jobColumns.some(column => column.name === 'revision')) this.db.exec('ALTER TABLE jobs ADD COLUMN revision INTEGER')
    for (const [column, type] of Object.entries({ repair: 'TEXT', root_job_id: 'TEXT', base_job_id: 'TEXT', base_version: 'INTEGER',
      previous_delivery_index: 'INTEGER', delivery_version: 'INTEGER', simulated: 'INTEGER NOT NULL DEFAULT 0',
      batch_id: 'TEXT', batch_index: 'INTEGER', batch_size: 'INTEGER', item_notes: 'TEXT',
      cancel_sync_required: 'INTEGER NOT NULL DEFAULT 0' })) {
      if (!jobColumns.some(value => value.name === column)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${column} ${type}`)
    }
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS remake_one_active_repair ON jobs(root_job_id) "
      + "WHERE root_job_id IS NOT NULL AND stage IN ('staging','submitting','pending','claimed','delivering')")
    this.db.exec('CREATE TABLE IF NOT EXISTS jalen_jobs ('
      + 'job_id TEXT PRIMARY KEY, operator TEXT NOT NULL, principal TEXT NOT NULL, workspace_id TEXT NOT NULL, '
      + 'work_dir TEXT NOT NULL, work_client_dir TEXT NOT NULL, delivery_dir TEXT NOT NULL, delivery_client_dir TEXT NOT NULL, '
      + 'date TEXT NOT NULL, submitted_at TEXT NOT NULL, phase TEXT NOT NULL, session_id TEXT, '
      + 'retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0) STRICT; '
      + 'CREATE INDEX IF NOT EXISTS remake_jalen_retry ON jalen_jobs(retry_at); '
      + 'CREATE INDEX IF NOT EXISTS remake_jalen_daily ON jalen_jobs(operator, principal, date) WHERE session_id IS NOT NULL;')
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS remake_batch_slot ON jobs(batch_id,batch_index) WHERE batch_id IS NOT NULL; '
      + 'CREATE INDEX IF NOT EXISTS remake_history ON jobs(owner,principal,created_at DESC,id DESC)')
    const jalenColumns = this.db.prepare('PRAGMA table_info(jalen_jobs)').all()
    if (!jalenColumns.some(column => column.name === 'tenant_folder')) this.db.exec('ALTER TABLE jalen_jobs ADD COLUMN tenant_folder TEXT')
    if (!jalenColumns.some(column => column.name === 'tenant_name')) this.db.exec('ALTER TABLE jalen_jobs ADD COLUMN tenant_name TEXT')
    if (!jalenColumns.some(column => column.name === 'ready_revision')) this.db.exec('ALTER TABLE jalen_jobs ADD COLUMN ready_revision INTEGER')
    if (!jalenColumns.some(column => column.name === 'tenant_revision')) this.db.exec('ALTER TABLE jalen_jobs ADD COLUMN tenant_revision INTEGER')
    if (!jalenColumns.some(column => column.name === 'start_synced')) this.db.exec('ALTER TABLE jalen_jobs ADD COLUMN start_synced INTEGER NOT NULL DEFAULT 0')
    this.db.exec('CREATE TABLE IF NOT EXISTS remake_edits (job_id TEXT NOT NULL, id TEXT NOT NULL, base_revision INTEGER NOT NULL, '
      + 'contents TEXT NOT NULL, touched_at TEXT NOT NULL, committed_revision INTEGER, PRIMARY KEY (job_id, id)) STRICT; '
      + 'CREATE TABLE IF NOT EXISTS remake_revisions (job_id TEXT NOT NULL, revision INTEGER NOT NULL, files TEXT NOT NULL, '
      + 'material_refs TEXT NOT NULL, PRIMARY KEY (job_id, revision)) STRICT')
    this.db.exec('CREATE TABLE IF NOT EXISTS remake_tenant_folders (principal TEXT PRIMARY KEY, owner TEXT NOT NULL, '
      + 'folder TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL) STRICT')
    this.db.exec('CREATE TABLE IF NOT EXISTS remake_cleanup (job_id TEXT PRIMARY KEY) STRICT')
    this.db.exec('CREATE TABLE IF NOT EXISTS remake_replies ('
      + 'reply_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, message TEXT NOT NULL, replied_at TEXT NOT NULL, '
      + 'sender TEXT NOT NULL, synced INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, repair TEXT) STRICT; '
      + 'CREATE INDEX IF NOT EXISTS remake_replies_pending ON remake_replies(job_id) WHERE synced = 0')
    const replyColumns = this.db.prepare('PRAGMA table_info(remake_replies)').all()
    if (!replyColumns.some(column => column.name === 'revision')) this.db.exec('ALTER TABLE remake_replies ADD COLUMN revision INTEGER')
    if (!replyColumns.some(column => column.name === 'mode')) this.db.exec('ALTER TABLE remake_replies ADD COLUMN mode TEXT')
    if (!replyColumns.some(column => column.name === 'repair')) this.db.exec('ALTER TABLE remake_replies ADD COLUMN repair TEXT')
    this.db.exec('CREATE TABLE IF NOT EXISTS remake_feedback_versions (job_id TEXT NOT NULL, revision INTEGER NOT NULL, '
      + 'feedback TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (job_id, revision)) STRICT; '
      + 'CREATE TABLE IF NOT EXISTS remake_deliveries (job_id TEXT PRIMARY KEY, root_job_id TEXT NOT NULL, '
      + 'session_id TEXT NOT NULL, seq INTEGER, version INTEGER NOT NULL, created_at TEXT NOT NULL, seen_at TEXT) STRICT; '
      + 'CREATE INDEX IF NOT EXISTS remake_deliveries_unread ON remake_deliveries(session_id, seen_at) WHERE seen_at IS NULL')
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
    const folderTicket = DIRECTORY_TICKET_ROUTE.exec(path)?.[1]
    if (folderTicket !== undefined && method === 'POST') {
      const folder = this.folderTickets.redeem(folderTicket)
      if (folder === undefined) throw new VideoRemakeError(404, '目录请求已失效')
      sendJson(res, 200, folder)
      return
    }
    if (folderTicket !== undefined && method === 'PUT') {
      const result = await readJson(req)
      if (!isRecord(result) || typeof result.opened !== 'boolean') throw new VideoRemakeError(400, '无效的目录回执')
      if (!this.folderTickets.finish(folderTicket, result.opened)) throw new VideoRemakeError(404, '目录请求已失效')
      sendJson(res, 200, { accepted: true })
      return
    }
    const actor = this.account(user)
    const submits = actor !== undefined && this.canSubmit(actor)
    const operates = actor !== undefined && actor.principal !== `legacy:${actor.name}` && this.settings.operators.includes(actor.name)
    if (path === API + '/access' && method === 'GET') { sendJson(res, 200, { submit: submits, operator: operates }); return }
    if (path === API + '/history' && method === 'GET' && submits && actor !== undefined) {
      sendJson(res, 200, this.history(actor, url.searchParams))
      return
    }
    const comparison = /^\/api\/video-remake\/jobs\/([a-f0-9-]+)\/comparison(\/status)?$/.exec(path)
    if (comparison?.[1] && JOB_ID.test(comparison[1]) && method === 'GET' && actor !== undefined) {
      await this.comparison(req, res, this.ownedJob(comparison[1], actor), actor, comparison[2] !== undefined)
      return
    }
    if (path === API + '/deliveries' && method === 'GET') {
      if (actor === undefined) throw new VideoRemakeError(401, '请先登录')
      sendJson(res, 200, { jobs: this.unreadDeliveries(actor) })
      return
    }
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
    const edit = EDIT_ROUTE.exec(path)
    if (edit !== null) {
      if (actor === undefined) throw new VideoRemakeError(401, '请先登录')
      const [, id, editId, action, index] = edit
      if (id === undefined || !JOB_ID.test(id) || (editId !== undefined && !JOB_ID.test(editId))) {
        throw new VideoRemakeError(404, 'not found')
      }
      if (method === 'GET' && editId === undefined) {
        sendJson(res, 200, this.editView(this.ownedJob(id, actor), actor))
        return
      }
      this.assertCanSubmit(actor)
      assertSameOrigin(req.headers, method)
      if (method === 'POST' && editId === undefined) {
        const input = parseEdit(await readJson(req), this.settings)
        const staged = await this.exclusive(this.editKey(id, input.editId), async () => {
          await this.reclaimEdits(actor)
          return this.stageEdit(id, actor, input)
        })
        sendJson(res, 200, staged)
        return
      }
      if (method === 'PUT' && editId !== undefined && index !== undefined) {
        await this.exclusive(this.editKey(id, editId), () => this.uploadEdit(req, id, actor, editId, Number(index)))
        sendJson(res, 200, { index: Number(index) })
        return
      }
      if (method === 'POST' && editId !== undefined && action === 'commit') {
        const result = await this.exclusive(this.editKey(id, editId), () =>
          this.exclusive(id, () => this.commitEdit(id, actor, editId)))
        sendJson(res, 200, result)
        return
      }
      throw new VideoRemakeError(404, 'not found')
    }
    const match = JOB_ROUTE.exec(path)
    const id = match?.[1]
    if (id === undefined || !JOB_ID.test(id)) throw new VideoRemakeError(404, 'not found')
    const action = match?.[2]
    if (action === 'repair' && method === 'POST' && submits && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      const input = parseRepairRequest(await readJson(req))
      this.assertCurrent(actor)
      this.assertCanSubmit(actor)
      const root = this.rootFor(this.ownedJob(id, actor))
      const result = await this.exclusive('repair-root:' + root,
        () => this.exclusive(input.jobId, () => this.createRepair(id, actor, input)))
      sendJson(res, 200, result)
      return
    }
    if (action === 'cancel' && method === 'POST' && submits && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      const body = req.headers['content-type'] === undefined ? undefined : await readJson(req)
      const revision = parseOptionalRevision(body)
      const result = this.ownedJob(id, actor).stage === 'cancelled'
        ? await this.cancel(id, actor, revision)
        : await this.exclusive(id, () => this.cancel(id, actor, revision))
      sendJson(res, 200, result)
      return
    }
    if (action === 'feedback' && method === 'POST' && submits && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      const input = parseFeedbackUpdate(await readJson(req))
      const result = await this.exclusive(id, () => this.updateRepairFeedback(id, actor, input))
      sendJson(res, 200, result)
      return
    }
    if (action === 'seen' && method === 'POST' && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      this.markDeliverySeen(id, actor)
      res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      res.end()
      return
    }
    if (action === 'directory-open' && operates && actor !== undefined) {
      const owner = JSON.stringify([id, actor.name, actor.principal])
      if (method === 'GET') {
        this.operatorJob(id, actor)
        const ticket = url.searchParams.get('ticket')
        const status = ticket === null ? undefined : this.folderTickets.status(ticket, owner)
        if (status === undefined) throw new VideoRemakeError(404, '目录请求已失效')
        sendJson(res, 200, { status })
        return
      }
      if (method === 'POST') {
        assertSameOrigin(req.headers, method)
        const input = await readJson(req)
        if (!isRecord(input) || (input.kind !== 'materials' && input.kind !== 'delivery')) {
          throw new VideoRemakeError(400, '请选择素材目录或交付目录')
        }
        const { kind, revision } = input
        const resolve = () => this.operatorDirectory(id, actor, kind, revision)
        resolve()
        sendJson(res, 200, { ticket: this.folderTickets.issue(resolve, owner) })
        return
      }
    }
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
    if ((action === 'claim' || action === 'reject') && method === 'POST' && operates && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      const body = req.headers['content-type'] === undefined ? undefined : await readJson(req)
      const revision = isRecord(body) ? body.revision : undefined
      if (revision !== undefined && !isRevision(revision)) throw new VideoRemakeError(400, '任务版本不正确')
      if (action === 'claim') {
        sendJson(res, 200, await this.exclusive(id, () => this.claim(id, actor, revision)))
      } else {
        await this.exclusive(id, async () => { this.reject(id, actor, revision) })
        sendJson(res, 202, { id, stage: 'rejected' })
      }
      return
    }
    if (action === 'reply' && method === 'POST' && operates && actor !== undefined) {
      assertSameOrigin(req.headers, method)
      const message = parseReplyMessage(await readJson(req))
      const replyId = await this.exclusive(id, async () => this.enqueueReply(id, actor, message))
      sendJson(res, 200, { id, replyId })
      return
    }
    if (match?.[3] !== undefined && method === 'GET' && actor !== undefined) {
      const job = this.job(id)
      const historyPreview = submits && url.searchParams.get('inline') === '1' && url.searchParams.get('revision') === '1'
      const owned = (job.revision !== null || historyPreview) && job.owner === actor.name && job.principal === actor.principal
      if (!owned && !operates) throw new VideoRemakeError(404, '任务不存在')
      const authorized = owned ? this.ownedJob(id, actor) : this.operatorJob(id, actor)
      if (authorized.stage === 'staging' || authorized.stage === 'submitting'
        || (authorized.revision !== null && url.searchParams.get('revision') !== String(authorized.revision))) {
        throw new VideoRemakeError(404, '该版本的素材不可用')
      }
      await this.download(req, res, authorized, actor, Number(match[3]), url.searchParams.get('inline') === '1')
      return
    }
    if (action === undefined && method === 'GET' && operates && actor !== undefined) {
      const job = this.operatorJob(id, actor)
      const tenantDisplayName = loadUsers(this.usersFile).get(job.owner)?.displayName?.trim()
      const deliveryPrepared = await this.deliveryPrepared(job)
      const current = this.operatorJob(id, actor)
      sendJson(res, 200, { ...this.view(current), tenantDisplayName,
        testDeliveryEligible: isTestDeliveryEligible(current),
        deliveryPrepared: current.stage === job.stage && current.revision === job.revision && deliveryPrepared }); return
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

  private rootFor(job: JobRow): string { return job.root_job_id ?? job.id }

  private deliveryVersion(job: JobRow): number {
    if (job.delivery_version !== null) return job.delivery_version
    if (job.repair !== null && job.base_version !== null) return job.base_version + 1
    return 1
  }

  private unreadDeliveries(actor: Account): object[] {
    const rows = this.db.prepare('SELECT d.job_id, d.session_id, d.seq, j.simulated FROM remake_deliveries d '
      + 'JOIN jobs j ON j.id = d.job_id WHERE j.owner = ? AND j.principal = ? AND j.stage = \'delivered\' '
      + 'AND d.seen_at IS NULL ORDER BY d.version DESC, d.created_at DESC').all(actor.name, actor.principal) as Array<{
        job_id: string; session_id: string; seq: number | null; simulated: number
      }>
    return rows.map(row => ({ jobId: row.job_id, sessionId: row.session_id, seq: row.seq,
      ...(row.simulated === 1 ? { simulated: true } : {}) }))
  }

  private markDeliverySeen(id: string, actor: Account): void {
    const job = this.ownedJob(id, actor)
    if (job.stage !== 'delivered') throw new VideoRemakeError(409, '成片尚未交付')
    this.db.prepare('UPDATE remake_deliveries SET seen_at = COALESCE(seen_at, ?) WHERE job_id = ?')
      .run(new Date().toISOString(), id)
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
      || (target !== undefined && ((target.phase === 'waiting' && job.stage !== 'cancelled') || !this.routedTo(target, actor)))
      || (job.operator !== null && (job.operator !== actor.name || job.operator_principal !== actor.principal))) {
      throw new VideoRemakeError(404, '任务不存在')
    }
    return job
  }

  private operatorDirectory(id: string, actor: Account, kind: 'materials' | 'delivery', revision: unknown) {
    if (!this.settings.operators.includes(actor.name)) throw new VideoRemakeError(404, '任务不存在')
    const job = this.operatorJob(id, actor)
    if ((job.revision ?? undefined) !== revision) throw new VideoRemakeError(409, '工单版本已变化')
    const target = this.jalenJob(id)
    if (kind === 'materials' && (target === undefined || (job.revision !== null && target.ready_revision !== job.revision))) {
      throw new VideoRemakeError(409, '素材目录尚未就绪')
    }
    const directory = kind === 'materials' && target !== undefined
      ? win32.join(target.work_client_dir, ...workDirectoryParts(job.id, target.tenant_folder, job.revision))
      : job.directory ?? target?.delivery_client_dir ?? this.settings.deliveryDir
    const normalized = windowsDriveDirectory(directory)
    if (normalized === undefined) throw new VideoRemakeError(409, '目录未配置为 Windows 共享路径')
    return { directory: normalized, createDirectory: kind === 'delivery' && target?.tenant_folder != null }
  }

  private editView(job: JobRow, actor: Account): object {
    const repair = storedRepair(job)
    return { jobId: job.id, revision: job.revision, stage: job.stage, ...batchFields(job),
      editable: job.repair === null && job.revision !== null && job.stage === 'pending' && this.canSubmit(actor),
      mode: job.mode, notes: job.notes, files: this.files(job),
      ...(repair === undefined ? {} : { repair }),
    }
  }

  private view(job: JobRow): object {
    const target = this.jalenJob(job.id)
    const repair = storedRepair(job)
    return { id: job.id, submitter: job.owner, mode: job.mode, notes: job.notes, files: this.files(job), ...batchFields(job),
      createdAt: target?.submitted_at ?? job.created_at, stage: job.stage, filename: job.filename, directory: job.directory,
      ...(job.revision === null ? {} : { revision: job.revision }),
      ...(job.delivery_version === null ? {} : { deliveryVersion: job.delivery_version }),
      ...(repair === undefined ? {} : { repair }),
      ...(target === undefined ? {} : { workDirectory: win32.join(target.work_client_dir,
        ...workDirectoryParts(job.id, target.tenant_folder, job.revision)) }) }
  }

  private files(job: JobRow): Material[] { return JSON.parse(job.files) as Material[] }

  /** Only published jobs belonging to this account incarnation participate in pagination. */
  private history(actor: Account, params: URLSearchParams): object {
    this.assertCurrent(actor)
    const offset = Number(params.get('offset') ?? 0)
    const limit = Number(params.get('limit') ?? 30)
    const stage = params.get('stage')
    if (!Number.isSafeInteger(offset) || offset < 0 || !isRevision(limit) || limit > 100
      || (stage !== null && !['pending', 'claimed', 'delivering', 'delivered', 'cancelled', 'rejected'].includes(stage))) {
      throw new VideoRemakeError(400, '无效的历史记录筛选条件')
    }
    const filter = " FROM jobs WHERE owner=? AND principal=? AND stage NOT IN ('staging','submitting')"
      + (stage === null ? '' : ' AND stage=?')
    const args = [actor.name, actor.principal, ...(stage === null ? [] : [stage])]
    const total = this.db.prepare('SELECT count(*) AS n' + filter).get(...args)?.n
    const jobs = this.db.prepare('SELECT *' + filter + ' ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?')
      .all(...args, limit, offset) as DatabaseRow[]
    return { total, items: jobs.map(job => ({
      id: job.id, stage: job.stage, mode: job.mode, createdAt: job.created_at, files: this.files(job),
      ...(job.revision === null ? {} : { revision: job.revision }),
      ...(job.simulated ? { simulated: true } : {}), ...batchFields(job),
    })) }
  }

  private prepareComparison(id: string): void {
    // The status endpoint can reschedule after a temporary share outage or restart.
    void this.comparisonPath(this.job(id)).catch(() => undefined)
  }

  private async comparisonPath(job: JobRow): Promise<string | undefined> {
    if (job.stage !== 'delivered' || job.simulated || !job.filename || !job.directory || !safeFileName(job.filename)) return undefined
    const sourceIndex = this.files(job).findIndex(file => file.role === 'source')
    const ref = this.materialRefs(job)[sourceIndex]
    if (ref === undefined) return undefined
    const target = this.jalenJob(job.id)
    const final = await this.deliveryFile(target?.delivery_dir ?? job.directory, job.filename)
    const binding = target?.tenant_folder == null ? undefined
      : join(target.work_dir, ...workDirectoryParts(job.id, target.tenant_folder, job.revision), job.id + '-request')
    return this.comparisons.ensure({ id: job.id, version: this.deliveryVersion(job),
      ...(binding === undefined ? {} : { binding }),
      source: join(this.settings.stateDir, 'materials', job.id, ref), final: final.path })
  }

  private async comparison(req: IncomingMessage, res: ServerResponse, job: JobRow, actor: Account, status: boolean): Promise<void> {
    const file = await this.comparisonPath(job).catch(() => undefined)
    this.assertCurrent(actor)
    if (status) { sendJson(res, 200, { ready: file !== undefined }); return }
    if (file === undefined) throw new VideoRemakeError(404, '对比视频暂不可用')
    const entry = await lstat(file)
    if (!entry.isFile() || !entry.size) throw new VideoRemakeError(404, '对比视频暂不可用')
    this.assertCurrent(actor)
    await streamMedia(req, res, { name: 'comparison.mp4', size: entry.size, mediaType: 'video/mp4' }, true,
      range => createReadStream(file, range))
  }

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
      results.push({ ...this.view(row), testDeliveryEligible: isTestDeliveryEligible(row) })
      if (results.length >= NOTIFICATION_LIMIT) break
    }
    return results
  }

  private startJob(actor: Account, input: JobInput): object {
    if (this.busy.has(input.jobId)) throw new VideoRemakeError(409, '此任务正在更新，请稍后重试')
    const existing = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(input.jobId) as JobRow | undefined
    const files = JSON.stringify(input.files)
    if (existing !== undefined) {
      if (existing.owner !== actor.name || existing.principal !== actor.principal) throw new VideoRemakeError(404, '任务不存在')
      if (existing.session_id !== input.sessionId || existing.mode !== input.mode || existing.notes !== input.notes
        || existing.batch_id !== (input.batch?.batchId ?? null) || existing.batch_index !== (input.batch?.batchIndex ?? null)
        || existing.batch_size !== (input.batch?.batchSize ?? null) || existing.item_notes !== (input.batch?.itemNotes ?? null)
        || existing.files !== files) throw new VideoRemakeError(409, '任务内容已经变更，请重新提交')
      if (existing.stage === 'staging') this.touchStaging(existing.id)
      return { id: existing.id, stage: existing.stage }
    }
    const count = this.db.prepare("SELECT count(*) AS n FROM jobs WHERE owner = ? AND principal = ? AND stage IN ('staging','submitting')")
      .get(actor.name, actor.principal)?.n
    if (typeof count === 'number' && count >= MAX_STAGED) throw new VideoRemakeError(429, '未提交的任务过多，请联系负责人')
    const batch = input.batch
    if (batch && this.db.prepare('SELECT 1 FROM jobs WHERE batch_id=? AND (owner<>? OR principal<>? OR session_id<>? OR batch_size<>? OR batch_index=?) LIMIT 1')
      .get(batch.batchId, actor.name, actor.principal, input.sessionId, batch.batchSize, batch.batchIndex)) {
      throw new VideoRemakeError(409, '批次信息已变化，请重新选择视频')
    }
    this.db.prepare('INSERT INTO jobs (id, owner, principal, session_id, mode, notes, files, created_at, stage, revision, '
      + 'batch_id,batch_index,batch_size,item_notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(input.jobId, actor.name, actor.principal, input.sessionId, input.mode, input.notes, files, new Date().toISOString(),
        'staging', input.revisioned ? 1 : null, batch?.batchId ?? null, batch?.batchIndex ?? null, batch?.batchSize ?? null, batch?.itemNotes ?? null)
    return { id: input.jobId, stage: 'staging' }
  }

  private async createRepair(baseId: string, actor: Account,
    input: { jobId: string; deliveryVersion: number; feedback: string }): Promise<object> {
    this.assertCurrent(actor)
    this.assertCanSubmit(actor)
    const existing = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(input.jobId) as JobRow | undefined
    if (existing !== undefined) {
      if (existing.owner !== actor.name || existing.principal !== actor.principal || existing.base_job_id !== baseId
        || existing.base_version !== input.deliveryVersion || existing.repair === null || existing.root_job_id === null) {
        throw new VideoRemakeError(409, '返修编号已用于其他任务')
      }
      const firstFeedback = this.db.prepare('SELECT feedback FROM remake_feedback_versions WHERE job_id = ? AND revision = 1')
        .get(input.jobId)?.feedback
      const repair = storedRepair(existing)
      if (firstFeedback !== input.feedback || repair?.rootJobId !== existing.root_job_id) {
        throw new VideoRemakeError(409, '返修内容已经变更，请使用同一份请求重试')
      }
      if (existing.stage === 'submitting') await this.finishSubmission(existing)
      this.scheduleOutbox(0)
      return { id: existing.id, stage: this.job(existing.id).stage }
    }

    const base = this.ownedJob(baseId, actor)
    if (base.stage !== 'delivered' || base.delivery_version === null || base.delivery_version !== input.deliveryVersion) {
      throw new VideoRemakeError(409, '只有最新已交付的成片可以返修，请刷新后重试')
    }
    if (base.delivery_version === Number.MAX_SAFE_INTEGER) throw new VideoRemakeError(409, '交付版本已达上限，无法继续返修')
    const rootJobId = this.rootFor(base)
    const latest = this.db.prepare("SELECT id, delivery_version FROM jobs WHERE stage = 'delivered' "
      + 'AND (id = ? OR root_job_id = ?) ORDER BY delivery_version DESC, created_at DESC LIMIT 1').get(rootJobId, rootJobId)
    if (latest?.id !== base.id || latest.delivery_version !== base.delivery_version) {
      throw new VideoRemakeError(409, '已有更新的成片，请从最新成片申请返修')
    }
    const active = this.db.prepare("SELECT id FROM jobs WHERE root_job_id = ? "
      + "AND stage IN ('staging','submitting','pending','claimed','delivering') LIMIT 1").get(rootJobId)
    if (active !== undefined) throw new VideoRemakeError(409, '当前已有一轮返修，请等待完成或撤回')
    const baseTarget = this.jalenJob(base.id)
    if (baseTarget === undefined || baseTarget.session_id === null) {
      throw new VideoRemakeError(409, '原负责人工作区尚未确认交付，暂不能返修')
    }
    const baseOperator = this.account(baseTarget.operator)
    if (baseOperator === undefined || !this.routedTo(baseTarget, baseOperator)) {
      throw new VideoRemakeError(409, '原负责人工作区已不可用，暂不能返修')
    }
    try {
      await this.postCallback(baseOperator, VIDEO_REMAKE_OPERATOR_EVENT_PATH,
        { workspaceId: baseTarget.workspace_id, checkWorkspace: true },
        () => this.assertOperatorDispatch(base, baseTarget, baseOperator))
    } catch (error) {
      if (!(error instanceof VideoRemakeError)) throw error
      throw new VideoRemakeError(503, '暂时无法联系原负责人工作区，请稍后重试或联系管理员')
    }

    const originalJob = this.ownedJob(rootJobId, actor)
    const sourceRefs = this.materialRefs(originalJob)
    const original = this.files(originalJob).map((file, index) => {
      const ref = sourceRefs[index]
      if (ref === undefined) throw new Error('video remake original material reference missing')
      return { file, source: join(this.settings.stateDir, 'materials', originalJob.id, ref) }
    })
    const deliveryDirectory = baseTarget.delivery_dir
    if (base.filename === null || !safeFileName(base.filename) || (!base.simulated && !/\.mp4$/iu.test(base.filename))) {
      throw new VideoRemakeError(409, '最近成片记录无效，暂不能返修')
    }
    const delivered = base.simulated ? await this.testDeliveryFile(base) : await this.deliveryFile(deliveryDirectory, base.filename)
    if (delivered.entry.size > this.settings.maxSourceBytes) throw new VideoRemakeError(413, '最近成片超过返修素材大小限制')
    const previous: Material = { role: 'source', name: base.filename, size: delivered.entry.size,
      mediaType: VIDEO_TYPES[extname(base.filename).slice(1).toLowerCase()] ?? 'video/mp4' }
    const files = [...original.map(item => item.file), previous]
    if (files.reduce((total, file) => total + file.size, 0) > this.settings.maxJobBytes) {
      throw new VideoRemakeError(413, '原始素材和最近成片总大小超过限制')
    }
    const repair: WorkRepair = { rootJobId, baseJobId: base.id, baseVersion: base.delivery_version, feedback: input.feedback }
    const repairJson = JSON.stringify(repair)
    const filesJson = JSON.stringify(files)
    const materialDirectory = join(this.settings.stateDir, 'materials', input.jobId)
    let ownsMaterialDirectory = false
    try {
      if (this.db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(input.jobId) !== undefined) {
        throw new VideoRemakeError(409, '返修编号已用于其他任务')
      }
      await mkdir(join(this.settings.stateDir, 'materials'), { recursive: true, mode: 0o700 })
      await mkdir(materialDirectory, { mode: 0o700 })
      ownsMaterialDirectory = true
      for (const [index, item] of original.entries()) {
        const info = await lstat(item.source).catch(() => undefined)
        if (info?.isFile() !== true || info.size !== item.file.size) throw new VideoRemakeError(409, '原始素材已不可用，暂不能返修')
        const destination = join(materialDirectory, String(index))
        await copyFile(item.source, destination)
        const copied = await lstat(destination)
        if (!copied.isFile() || copied.size !== item.file.size) throw new Error('video remake original material copy differs')
      }
      const previousIndex = files.length - 1
      const previousPath = join(materialDirectory, String(previousIndex))
      const sourceAfter = await lstat(delivered.path).catch(() => undefined)
      if (sourceAfter?.isFile() !== true || sourceAfter.size !== delivered.entry.size
        || sourceAfter.dev !== delivered.entry.dev || sourceAfter.ino !== delivered.entry.ino) {
        throw new VideoRemakeError(409, '最近成片已变化，请刷新后重试')
      }
      await copyFile(delivered.path, previousPath)
      const copiedPrevious = await lstat(previousPath)
      if (!copiedPrevious.isFile() || copiedPrevious.size !== previous.size) throw new Error('video remake latest delivery copy differs')

      this.assertOperatorDispatch(base, baseTarget, baseOperator)
      this.assertCanSubmit(actor)
      if (this.db.prepare("SELECT 1 FROM jobs WHERE root_job_id = ? AND stage IN "
        + "('staging','submitting','pending','claimed','delivering') LIMIT 1").get(rootJobId) !== undefined) {
        throw new VideoRemakeError(409, '当前已有一轮返修，请等待完成或撤回')
      }
      const createdAt = new Date().toISOString()
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db.prepare('INSERT INTO jobs (id, owner, principal, session_id, mode, notes, files, created_at, stage, revision, '
          + 'repair, root_job_id, base_job_id, base_version, previous_delivery_index, delivery_version) '
          + 'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)')
          .run(input.jobId, actor.name, actor.principal, base.session_id, base.mode, base.notes, filesJson, createdAt, 'submitting', 1,
            repairJson, rootJobId, base.id, base.delivery_version, previousIndex)
        this.recordRevision(input.jobId, 1, filesJson, files.map((_, index) => String(index)))
        this.db.prepare('INSERT INTO remake_feedback_versions (job_id, revision, feedback, created_at) VALUES (?,?,?,?)')
          .run(input.jobId, 1, input.feedback, createdAt)
        this.db.prepare('INSERT INTO jalen_jobs (job_id, operator, principal, workspace_id, work_dir, work_client_dir, '
          + 'delivery_dir, delivery_client_dir, date, submitted_at, phase, session_id, tenant_folder, tenant_name) '
          + "VALUES (?,?,?,?,?,?,?,?,?,?,'waiting',?,?,?)")
          .run(input.jobId, baseTarget.operator, baseTarget.principal, baseTarget.workspace_id, baseTarget.work_dir,
            baseTarget.work_client_dir, baseTarget.delivery_dir, baseTarget.delivery_client_dir, videoRemakeLocalDate(new Date()),
            createdAt, null, baseTarget.tenant_folder, baseTarget.tenant_name)
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    } catch (error) {
      if (ownsMaterialDirectory && this.db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(input.jobId) === undefined) {
        await rm(materialDirectory, { recursive: true, force: true })
      }
      throw error
    }
    try { await this.finishSubmission(this.job(input.jobId)) } finally { this.scheduleOutbox(0) }
    return { id: input.jobId, stage: this.job(input.jobId).stage }
  }

  private async cancel(id: string, actor: Account, revision: number | undefined): Promise<object> {
    const job = this.ownedJob(id, actor)
    if (revision !== undefined && job.revision !== revision) throw new VideoRemakeError(409, '任务内容已更新，请刷新后撤回')
    if (job.stage !== 'pending' && job.stage !== 'cancelled') {
      throw new VideoRemakeError(409, job.stage === 'claimed' || job.stage === 'delivering'
        ? '任务已经开工，无法取消' : '当前任务无法取消')
    }
    if (job.stage !== 'cancelled') {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const changed = this.db.prepare("UPDATE jobs SET stage = 'cancelled', cancel_sync_required = 1 "
          + "WHERE id = ? AND stage = 'pending'").run(id)
        if (changed.changes !== 1) throw new VideoRemakeError(409, '任务状态已变化，请刷新后重试')
        this.db.prepare('UPDATE jalen_jobs SET retry_at = 0, attempts = 0 WHERE job_id = ?').run(id)
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
    this.scheduleOutbox(0)
    return { id, stage: 'cancelled' }
  }

  private async updateRepairFeedback(id: string, actor: Account, input: { revision: number; feedback: string }): Promise<object> {
    let job = this.ownedJob(id, actor)
    const repair = storedRepair(job)
    if (repair === undefined) throw new VideoRemakeError(404, '返修任务不存在')
    const nextRevision = input.revision + 1
    const prior = this.db.prepare('SELECT feedback FROM remake_feedback_versions WHERE job_id = ? AND revision = ?')
      .get(id, nextRevision)?.feedback
    if (prior !== undefined) {
      if (prior !== input.feedback) throw new VideoRemakeError(409, '该修改版本已经用于其他内容')
      this.scheduleOutbox(0)
      return { id, stage: job.stage, revision: nextRevision }
    }
    if (job.stage !== 'pending') throw new VideoRemakeError(409, '返修已开工或结束，修改点已锁定')
    if (job.revision === null || job.revision !== input.revision) throw new VideoRemakeError(409, '修改点版本已变化，请刷新后重试')
    const updated: WorkRepair = { ...repair, feedback: input.feedback }
    const files = job.files
    const refs = this.materialRefs(job)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const changed = this.db.prepare("UPDATE jobs SET repair = ?, revision = ? WHERE id = ? "
        + "AND stage = 'pending' AND revision = ?").run(JSON.stringify(updated), nextRevision, id, input.revision)
      if (changed.changes !== 1) throw new VideoRemakeError(409, '返修已开工或修改点已更新')
      this.recordRevision(id, nextRevision, files, refs)
      this.db.prepare('INSERT INTO remake_feedback_versions (job_id, revision, feedback, created_at) VALUES (?,?,?,?)')
        .run(id, nextRevision, input.feedback, new Date().toISOString())
      this.db.prepare('UPDATE jalen_jobs SET retry_at = 0, attempts = 0 WHERE job_id = ?').run(id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    job = this.job(id)
    this.scheduleOutbox(0)
    return { id, stage: job.stage, revision: job.revision }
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

  private materialPath(job: JobRow, index: number): string {
    return join(this.settings.stateDir, 'materials', job.id, String(index))
  }

  private materialRefs(job: JobRow): string[] {
    if (job.revision === null) return this.files(job).map((_, index) => String(index))
    const version = this.db.prepare('SELECT material_refs FROM remake_revisions WHERE job_id = ? AND revision = ?')
      .get(job.id, job.revision)
    if (typeof version?.material_refs !== 'string') throw new Error('video remake revision missing')
    return JSON.parse(version.material_refs) as string[]
  }

  private recordRevision(id: string, revision: number, files: string, refs: string[]): void {
    this.db.prepare('INSERT INTO remake_revisions (job_id, revision, files, material_refs) VALUES (?,?,?,?)')
      .run(id, revision, files, JSON.stringify(refs))
  }

  private editKey(id: string, editId: string): string { return 'edit:' + id + ':' + editId }

  private edit(id: string, editId: string): StoredEdit | undefined {
    return this.db.prepare('SELECT * FROM remake_edits WHERE job_id = ? AND id = ?').get(id, editId) as StoredEdit | undefined
  }

  private editOrThrow(id: string, editId: string): StoredEdit {
    const draft = this.edit(id, editId)
    if (draft === undefined) throw new VideoRemakeError(404, '修改草稿不存在，请重新保存')
    return draft
  }

  private assertEditable(job: JobRow, actor: Account, revision: number): void {
    this.assertCanSubmit(actor)
    if (job.repair !== null || job.revision === null || job.stage !== 'pending') throw new VideoRemakeError(409, '当前工单无法修改')
    if (job.revision !== revision) throw new VideoRemakeError(409, '工单内容已更新，请重新打开')
  }

  private fileReferences(job: JobRow, input: EditInput): string[] {
    const files = this.files(job)
    const refs = this.materialRefs(job)
    return input.files.map((file, index) => {
      const previous = input.previousIndices[index]
      if (previous === null) return 'edits/' + input.editId + '/' + index
      const old = previous === undefined ? undefined : files[previous]
      const ref = previous === undefined ? undefined : refs[previous]
      if (old === undefined || ref === undefined || old.name !== file.name || old.size !== file.size || old.mediaType !== file.mediaType) {
        throw new VideoRemakeError(400, '保留的素材与原文件不一致')
      }
      return ref
    })
  }

  private async reclaimEdits(actor: Account): Promise<void> {
    const cutoff = new Date(Date.now() - STAGING_IDLE_MS).toISOString()
    const expired = this.db.prepare('SELECT e.job_id, e.id FROM remake_edits e JOIN jobs j ON j.id = e.job_id '
      + 'WHERE j.owner = ? AND j.principal = ? AND e.committed_revision IS NULL AND e.touched_at <= ?')
      .all(actor.name, actor.principal, cutoff)
    for (const { job_id, id } of expired) {
      if (typeof job_id !== 'string' || typeof id !== 'string') continue
      const key = this.editKey(job_id, id)
      if (this.busy.has(key)) continue
      await this.exclusive(key, async () => {
        const stillExpired = this.db.prepare('SELECT 1 FROM remake_edits WHERE job_id = ? AND id = ? '
          + 'AND committed_revision IS NULL AND touched_at <= ?').get(job_id, id, cutoff)
        if (stillExpired === undefined) return
        await rm(join(this.settings.stateDir, 'materials', job_id, 'edits', id), { recursive: true, force: true })
        this.db.prepare('DELETE FROM remake_edits WHERE job_id = ? AND id = ?').run(job_id, id)
      })
    }
  }

  private stageEdit(id: string, actor: Account, input: EditInput): object {
    const job = this.ownedJob(id, actor)
    const existing = this.edit(id, input.editId)
    const contents = JSON.stringify(input)
    if (existing !== undefined && existing.contents !== contents) throw new VideoRemakeError(409, '修改草稿内容不一致')
    if (existing?.committed_revision != null) return { editId: input.editId, committed: true, view: this.editView(job, actor) }
    this.assertEditable(job, actor, input.revision)
    this.fileReferences(job, input)
    const now = new Date().toISOString()
    if (existing === undefined) {
      const count = this.db.prepare('SELECT COUNT(*) AS n FROM remake_edits e JOIN jobs j ON j.id = e.job_id '
        + 'WHERE j.owner = ? AND j.principal = ? AND e.committed_revision IS NULL').get(actor.name, actor.principal)?.n
      if (typeof count === 'number' && count >= MAX_STAGED) throw new VideoRemakeError(429, '未保存的修改过多，请稍后再试')
      this.db.prepare('INSERT INTO remake_edits (job_id, id, base_revision, contents, touched_at) VALUES (?,?,?,?,?)')
        .run(id, input.editId, input.revision, contents, now)
    } else {
      this.db.prepare('UPDATE remake_edits SET touched_at = ? WHERE job_id = ? AND id = ?').run(now, id, input.editId)
    }
    return { editId: input.editId, committed: false }
  }

  private async uploadEdit(req: IncomingMessage, id: string, actor: Account, editId: string, index: number): Promise<void> {
    const job = this.ownedJob(id, actor)
    const draft = this.editOrThrow(id, editId)
    this.assertEditable(job, actor, draft.base_revision)
    const input = JSON.parse(draft.contents) as EditInput
    const file = input.files[index]
    if (file === undefined || input.previousIndices[index] !== null) throw new VideoRemakeError(404, '待上传的素材不存在')
    const target = join(this.settings.stateDir, 'materials', id, 'edits', editId, String(index))
    await this.writeUpload(req, file, target, () => this.assertEditable(this.ownedJob(id, actor), actor, draft.base_revision))
    this.db.prepare('UPDATE remake_edits SET touched_at = ? WHERE job_id = ? AND id = ?').run(new Date().toISOString(), id, editId)
  }

  private async commitEdit(id: string, actor: Account, editId: string): Promise<object> {
    const job = this.ownedJob(id, actor)
    const draft = this.editOrThrow(id, editId)
    if (draft.committed_revision !== null) return this.editView(job, actor)
    this.assertEditable(job, actor, draft.base_revision)
    const input = JSON.parse(draft.contents) as EditInput
    const refs = this.fileReferences(job, input)
    for (const [index, ref] of refs.entries()) {
      const material = await lstat(join(this.settings.stateDir, 'materials', id, ref)).catch(() => undefined)
      if (material?.isFile() !== true || material.size !== input.files[index]?.size) {
        throw new VideoRemakeError(409, '请先上传全部新素材')
      }
    }
    this.assertEditable(this.ownedJob(id, actor), actor, draft.base_revision)
    const revision = draft.base_revision + 1
    const files = JSON.stringify(input.files)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const changed = this.db.prepare("UPDATE jobs SET mode = ?, notes = ?, files = ?, revision = ? WHERE id = ? "
        + "AND revision = ? AND stage = 'pending'").run(input.mode, input.notes, files, revision, id, draft.base_revision)
      if (changed.changes !== 1) throw new VideoRemakeError(409, '工单已更新或开工')
      this.recordRevision(id, revision, files, refs)
      this.db.prepare('UPDATE remake_edits SET committed_revision = ? WHERE job_id = ? AND id = ?').run(revision, id, editId)
      this.db.prepare('UPDATE jalen_jobs SET retry_at = 0, attempts = 0 WHERE job_id = ?').run(id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.scheduleOutbox(0)
    return this.editView(this.ownedJob(id, actor), actor)
  }

  private async upload(req: IncomingMessage, id: string, actor: Account, index: number): Promise<void> {
    const job = this.ownedJob(id, actor)
    if (job.stage !== 'staging') throw new VideoRemakeError(409, '任务已经提交')
    const file = this.files(job)[index]
    if (file === undefined) throw new VideoRemakeError(404, '素材不存在')
    await this.writeUpload(req, file, this.materialPath(job, index), () => {
      this.assertCurrent(actor)
      this.assertCanSubmit(actor)
    })
    this.touchStaging(id)
  }

  private async writeUpload(req: IncomingMessage, file: Material, target: string, check: () => void): Promise<void> {
    const type = (req.headers['content-type'] ?? '').split(';', 1)[0]
    if (type !== file.mediaType && type !== 'application/octet-stream' && type !== '') {
      throw new VideoRemakeError(415, '素材格式与声明不符')
    }
    if (req.headers['content-length'] !== undefined && Number(req.headers['content-length']) !== file.size) {
      throw new VideoRemakeError(413, '素材实际大小与声明不符')
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const temp = target + '.' + randomUUID() + '.upload'
    try {
      await pipeline(Readable.from(exactRequestBytes(req, file.size)), createWriteStream(temp, { flags: 'wx', mode: 0o600 }))
      check()
      await rename(temp, target)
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
      if (job.revision !== null) {
        const refs = this.files(job).map((_, index) => String(index))
        this.recordRevision(job.id, job.revision, job.files, refs)
      }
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
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare("UPDATE jobs SET stage = 'pending' WHERE id = ?").run(job.id)
      if (job.revision !== null) this.db.prepare('UPDATE jalen_jobs SET tenant_revision = ? WHERE job_id = ?').run(job.revision, job.id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private async claim(id: string, actor: Account, revision: number | undefined): Promise<object> {
    const job = this.operatorJob(id, actor)
    if (job.stage === 'cancelled') return { id, stage: 'cancelled' }
    if (job.stage === 'rejected') throw new VideoRemakeError(409, '任务已拒接')
    if (job.revision !== null && job.revision !== revision) throw new VideoRemakeError(409, '任务已更新，请刷新后开工')
    const version = job.revision === null ? {} : { revision: job.revision }
    if (job.stage !== 'pending') return { id, stage: job.stage, ...version }
    if (job.revision !== null) {
      const target = this.jalenJob(id)
      if (target === undefined || target.ready_revision !== job.revision) {
        throw new VideoRemakeError(409, '最新素材尚未准备完成，请稍后开工')
      }
      const manifest = join(target.work_dir, ...workDirectoryParts(id, target.tenant_folder, job.revision),
        target.tenant_folder === null ? 'request.json' : id + '-request.json')
      const file = await lstat(manifest).catch(() => undefined)
      if (file?.isFile() !== true) throw new VideoRemakeError(409, '最新素材尚未准备完成，请稍后开工')
      this.operatorJob(id, actor)
    }
    const claimed = this.db.prepare("UPDATE jobs SET stage = 'claimed', operator = ?, operator_principal = ? "
      + "WHERE id = ? AND stage = 'pending' AND revision IS ?").run(actor.name, actor.principal, id, job.revision)
    if (claimed.changes !== 1) throw new VideoRemakeError(409, '任务已更新，请刷新后开工')
    if (job.revision !== null) this.scheduleOutbox(0)
    return { id, stage: 'claimed', ...version }
  }

  private reject(id: string, operator: Account, revision: number | undefined): void {
    const job = this.job(id)
    const target = this.jalenJob(id)
    if (target === undefined || !this.routedTo(target, operator) || target.session_id === null
      || (job.operator !== null && (job.operator !== operator.name || job.operator_principal !== operator.principal))) {
      throw new VideoRemakeError(404, '任务不存在')
    }
    this.assertOperatorDispatch(job, target, operator)
    if (job.revision !== null && job.revision !== revision) throw new VideoRemakeError(409, '工单版本已变化')
    if (job.stage === 'cancelled') throw new VideoRemakeError(409, '任务已撤回')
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
    if (job.stage === 'cancelled') throw new VideoRemakeError(409, '任务已撤回')
    if (job.stage === 'rejected') throw new VideoRemakeError(409, '任务已拒接')
    const target = this.jalenJob(id)
    if (target === undefined || target.session_id === null || !this.routedTo(target, actor)) {
      throw new VideoRemakeError(404, '任务不存在')
    }
    this.assertOperatorDispatch(job, target, actor)
    if (job.revision !== null && target.ready_revision !== job.revision) {
      throw new VideoRemakeError(409, '最新素材尚未准备完成，请稍后回复')
    }
    const replyId = randomUUID()
    const repliedAt = new Date().toISOString()
    this.db.prepare('INSERT INTO remake_replies (reply_id, job_id, message, replied_at, sender, synced, created_at, revision, mode, repair) '
      + 'VALUES (?,?,?,?,?,0,?,?,?,?)').run(replyId, id, message, repliedAt, actor.name, repliedAt, job.revision, job.mode, job.repair)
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
    let job = this.operatorJob(id, operator)
    if (job.stage === 'cancelled') throw new VideoRemakeError(409, '任务已撤回')
    if (job.stage === 'rejected') throw new VideoRemakeError(409, '任务已拒接')
    if (job.stage === 'delivered') {
      if (job.simulated !== 1 && requestedFilename !== undefined && job.filename !== requestedFilename) throw new VideoRemakeError(409, '任务已交付其他文件')
      return { id, stage: 'delivered', filename: job.filename, directory: job.directory, ...(job.simulated === 1 ? { simulated: true } : {}) }
    }
    if (job.stage === 'pending') {
      if (!isTestDeliveryEligible(job)) throw new VideoRemakeError(409, '请先领取任务')
      await this.claim(id, operator, job.revision ?? undefined)
      job = this.operatorJob(id, operator)
    }
    if (job.stage !== 'claimed' && job.stage !== 'delivering') throw new VideoRemakeError(409, '当前任务无法交付')
    const target = this.jalenJob(id)
    let filename: string | undefined
    let directory = job.directory ?? target?.delivery_client_dir ?? this.settings.deliveryDir
    let simulated = job.simulated === 1
    let copiedSource = false
    if (job.stage === 'delivering') {
      filename = job.filename ?? undefined
      if (filename === undefined || (!simulated && requestedFilename !== undefined && requestedFilename !== filename)) {
        throw new VideoRemakeError(409, '请用同一个终稿重试交付')
      }
      if (simulated) await this.testDeliveryFile(job)
    } else {
      try {
        const recorded = target === undefined ? undefined : await this.readDeliveryFilename(job, target)
        if (target !== undefined && requestedFilename !== undefined && recorded !== requestedFilename) {
          throw new VideoRemakeError(409, '终稿文件名与本任务的 delivery.json 不匹配')
        }
        filename = recorded ?? requestedFilename
        if (filename === undefined) throw new VideoRemakeError(400, '请提供此任务的终稿文件名')
        if (job.repair !== null && job.base_job_id !== null) {
          const baseFilename = this.job(job.base_job_id).filename
          if (baseFilename !== null && baseFilename.toLowerCase() === filename.toLowerCase()) {
            throw new VideoRemakeError(409, '返修成片请另存为新文件名，不能覆盖上一版')
          }
        }
        if (verifyOnGateway || isTestDeliveryEligible(job)) {
          const file = await this.deliveryFile(target?.delivery_dir ?? directory, filename)
          if (isTestDeliveryEligible(job) && !await this.validTestMp4(file.path, file.entry)) {
            throw new VideoRemakeError(409, '终稿不是有效的 MP4 文件')
          }
        }
      } catch (error) {
        if (!isTestDeliveryEligible(job) || !(error instanceof VideoRemakeError)) throw error
        filename = undefined
      }
    }
    this.assertCurrent(operator)
    if (target !== undefined) await this.flushStarted(job, target, operator)
    if (filename === undefined) {
      if (!isTestDeliveryEligible(job)) throw new VideoRemakeError(409, '请提供此任务的终稿文件名')
      filename = await this.copyTestSource(job)
      directory = '测试交付'
      simulated = true
      copiedSource = true
    }
    try {
      this.operatorJob(id, operator)
      const result = this.db.prepare("UPDATE jobs SET stage = 'delivering', filename = ?, directory = ?, simulated = ? WHERE id = ? AND stage IN ('claimed','delivering')")
        .run(filename, directory, simulated ? 1 : 0, id)
      if (result.changes !== 1) throw new VideoRemakeError(409, '任务状态已变化，请刷新后重试')
    } catch (error) {
      if (copiedSource) {
        const copied = await this.testDeliveryFile({ id, filename }).catch(() => undefined)
        if (copied !== undefined) await rm(copied.path, { force: true }).catch(() => undefined)
      }
      throw error
    }
    try { await this.finishDelivery(id, operator) } finally { this.scheduleOutbox(0) }
    return { id, stage: 'delivered', filename, directory, ...(simulated ? { simulated: true } : {}) }
  }

  private async testDeliveryDirectory(id: string, create: boolean): Promise<string> {
    if (!JOB_ID.test(id)) throw new VideoRemakeError(404, '成片暂不可用')
    const root = await realpath(this.settings.stateDir)
    let directory = root
    for (const part of ['test-deliveries', id]) {
      directory = join(directory, part)
      if (create) {
        try { await mkdir(directory, { mode: 0o700 }) } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
        }
      }
      const entry = await lstat(directory).catch(() => undefined)
      const resolved = await realpath(directory).catch(() => undefined)
      const same = resolved !== undefined && (process.platform === 'win32'
        ? resolved.toLowerCase() === directory.toLowerCase() : resolved === directory)
      if (entry?.isDirectory() !== true || !same) throw new VideoRemakeError(404, '测试交付目录不可用')
    }
    return directory
  }

  private async testDeliveryFile(job: Pick<JobRow, 'id' | 'filename'>) {
    const filename = job.filename
    if (filename === null || !safeFileName(filename) || fileType('source', filename) === undefined) {
      throw new VideoRemakeError(404, '成片暂不可用')
    }
    const directory = await this.testDeliveryDirectory(job.id, false)
    const path = join(directory, filename)
    const entry = await lstat(path).catch(() => undefined)
    if (entry?.isFile() !== true || entry.size === 0) throw new VideoRemakeError(404, '成片暂不可用')
    return { path, entry }
  }

  private async validTestMp4(path: string, entry: { dev: number; ino: number; size: number }): Promise<boolean> {
    const file = await open(path, 'r').catch(() => undefined)
    if (file === undefined) return false
    try {
      const current = await file.stat()
      if (!current.isFile() || current.dev !== entry.dev || current.ino !== entry.ino || current.size !== entry.size || current.size < 12) return false
      const header = Buffer.alloc(16)
      let offset = 0
      let hasType = false
      let hasMovie = false
      let hasMedia = false
      for (let count = 0; count < 4096 && offset < current.size; count++) {
        const first = await file.read(header, 0, 8, offset)
        if (first.bytesRead !== 8) return false
        let size = header.readUInt32BE(0)
        const type = header.toString('ascii', 4, 8)
        let minimum = 8
        if (size === 1) {
          const extended = await file.read(header, 8, 8, offset + 8)
          if (extended.bytesRead !== 8) return false
          const large = header.readBigUInt64BE(8)
          if (large > BigInt(Number.MAX_SAFE_INTEGER)) return false
          size = Number(large)
          minimum = 16
        } else if (size === 0) size = current.size - offset
        if (size < minimum || size > current.size - offset) return false
        if (type === 'ftyp' && size >= minimum + 4) hasType = true
        if (type === 'moov' && size > minimum) hasMovie = true
        if (type === 'mdat' && size > minimum) hasMedia = true
        offset += size
      }
      return offset === current.size && hasType && hasMovie && hasMedia
    } catch { return false } finally { await file.close() }
  }

  private async copyTestSource(job: JobRow): Promise<string> {
    const files = this.files(job)
    const index = files.findIndex(file => file.role === 'source')
    const item = files[index]
    const ref = this.materialRefs(job)[index]
    if (item === undefined || ref === undefined || !/^(?:[0-9]+|edits\/[0-9a-f-]{36}\/[0-9]+)$/u.test(ref)
      || fileType('source', item.name) === undefined) {
      throw new VideoRemakeError(409, '本任务的原片不可用，无法测试交付')
    }
    const root = await realpath(this.settings.stateDir)
    const path = join(root, 'materials', job.id, ref)
    const resolvedParent = await realpath(dirname(path)).catch(() => undefined)
    const expectedParent = dirname(path)
    const same = resolvedParent !== undefined && (process.platform === 'win32'
      ? resolvedParent.toLowerCase() === expectedParent.toLowerCase() : resolvedParent === expectedParent)
    const entry = await lstat(path).catch(() => undefined)
    if (!same || entry?.isFile() !== true || entry.size !== item.size || entry.size === 0) {
      throw new VideoRemakeError(409, '本任务的原片不可用，无法测试交付')
    }
    const source = await open(path, 'r').catch(() => undefined)
    if (source === undefined) throw new VideoRemakeError(409, '本任务的原片不可用，无法测试交付')
    try {
      const current = await source.stat()
      if (!current.isFile() || current.dev !== entry.dev || current.ino !== entry.ino || current.size !== item.size) {
        throw new VideoRemakeError(409, '本任务的原片已变更，无法测试交付')
      }
      const directory = await this.testDeliveryDirectory(job.id, true)
      const filename = 'test-' + job.id + '-' + randomUUID() + extname(item.name).toLowerCase()
      const destination = join(directory, filename)
      const output = await open(destination, 'wx', 0o600)
      try {
        await pipeline(source.createReadStream(), output.createWriteStream())
        const copied = await lstat(destination)
        if (!copied.isFile() || copied.size !== item.size) throw new Error('video remake test copy size differs')
      } catch (error) {
        await rm(destination, { force: true }).catch(() => undefined)
        throw error
      } finally { await output.close().catch(() => undefined) }
      return filename
    } finally { await source.close().catch(() => undefined) }
  }

  private async readDeliveryFilename(job: JobRow, target: JalenJob): Promise<string> {
    const work = join(target.work_dir, ...workDirectoryParts(job.id, target.tenant_folder, job.revision))
    const manifest = join(work, target.tenant_folder === null ? 'delivery.json' : job.id + '-delivery.json')
    const file = await lstat(manifest).catch(() => undefined)
    if (file?.isFile() !== true || file.size === 0 || file.size > 4096) {
      throw new VideoRemakeError(409, '请先在交付目录中保存本任务的 delivery.json')
    }
    let value: unknown
    try { value = JSON.parse(await readFile(manifest, 'utf8')) }
    catch { throw new VideoRemakeError(409, '本任务的 delivery.json 无法读取') }
    if (!isRecord(value) || value.version !== 1 || value.jobId !== job.id || typeof value.filename !== 'string'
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
        ? job.filename : await this.readDeliveryFilename(job, target)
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
    const version = this.deliveryVersion(job)
    const root = this.rootFor(job)
    const deliveryVersion = this.jalenJob(id) === undefined ? null : version
    const seq = await this.postEvent({ ...job, delivery_version: deliveryVersion }, 'delivered',
      { filename: job.filename, directory: job.directory, ...(job.simulated === 1 ? { simulated: true } : {}) }, operator)
    this.stopping.signal.throwIfAborted()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const now = new Date().toISOString()
      this.db.prepare("UPDATE jobs SET stage = 'delivered', delivery_version = ? WHERE id = ?").run(deliveryVersion, id)
      this.db.prepare('UPDATE remake_deliveries SET seen_at = ? WHERE root_job_id = ? AND seen_at IS NULL').run(now, root)
      this.db.prepare('INSERT INTO remake_deliveries (job_id, root_job_id, session_id, seq, version, created_at) VALUES (?,?,?,?,?,?)')
        .run(id, root, job.session_id, seq, version, now)
      this.db.prepare('UPDATE jalen_jobs SET retry_at = 0, attempts = 0 WHERE job_id = ?').run(id)
      this.db.prepare('INSERT OR IGNORE INTO remake_cleanup (job_id) SELECT job_id FROM jalen_jobs WHERE job_id = ? AND tenant_folder IS NOT NULL').run(id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.prepareComparison(id)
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
    if (job.stage !== 'delivered' || job.directory === null || filename === null || !safeFileName(filename)
      || (job.simulated !== 1 && !/\.mp4$/iu.test(filename))) {
      throw new VideoRemakeError(404, '成片暂不可用')
    }
    const directory = this.jalenJob(id)?.delivery_dir ?? job.directory
    const { path, entry } = job.simulated === 1
      ? await this.testDeliveryFile(job) : await this.deliveryFile(directory, filename)
    const file = await open(path, 'r').catch(() => undefined)
    if (file === undefined) throw new VideoRemakeError(404, '成片暂不可用')
    try {
      const opened = await file.stat()
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino || opened.size !== entry.size) {
        throw new VideoRemakeError(404, '成片暂不可用')
      }
      this.assertCurrent(actor)
      await streamMedia(req, res, { name: filename, size: opened.size, mediaType: fileType('source', filename) ?? 'video/mp4' }, true,
        range => file.createReadStream(range))
    } finally {
      await file.close()
    }
  }

  private async download(req: IncomingMessage, res: ServerResponse, job: JobRow, operator: Account, index: number, inline: boolean): Promise<void> {
    const item = this.files(job)[index]
    if (item === undefined) throw new VideoRemakeError(404, '素材不存在')
    const ref = this.materialRefs(job)[index]
    if (ref === undefined) throw new Error('video remake material reference missing')
    const target = join(this.settings.stateDir, 'materials', job.id, ref)
    const file = await lstat(target).catch(() => undefined)
    if (file?.isFile() !== true || file.size !== item.size) throw new VideoRemakeError(404, '素材不存在')
    this.assertCurrent({ name: job.owner, principal: job.principal })
    this.assertCurrent(operator)
    if (job.revision !== null && this.job(job.id).revision !== job.revision) {
      throw new VideoRemakeError(404, '该版本的素材不可用')
    }
    await streamMedia(req, res, item, inline, range => createReadStream(target, range))
  }

  private scheduleOutbox(delay: number): void {
    if (this.closed) return
    if (this.settings.jalen === undefined && this.db.prepare('SELECT 1 FROM jobs WHERE cancel_sync_required = 1 LIMIT 1').get() === undefined) return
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
      const due = this.db.prepare('SELECT j.id AS job_id, COALESCE(r.attempts, 0) AS attempts FROM jobs j LEFT JOIN jalen_jobs r ON j.id = r.job_id '
        + 'WHERE COALESCE(r.retry_at, 0) <= ? AND (j.cancel_sync_required = 1 OR (r.job_id IS NOT NULL AND ('
        + "j.stage IN ('submitting','delivering') OR (j.stage = 'cancelled' AND r.phase <> 'cancelled') OR "
        + "(j.stage = 'rejected' AND r.phase <> 'rejected') OR "
        + "(j.stage = 'pending' AND (r.phase = 'waiting' OR (j.revision IS NOT NULL AND r.ready_revision IS NOT j.revision))) OR "
        + "(j.stage = 'claimed' AND j.revision IS NOT NULL AND r.start_synced = 0) OR "
        + "(j.stage = 'delivered' AND (r.phase = 'ready' "
        + 'OR EXISTS (SELECT 1 FROM remake_cleanup c WHERE c.job_id = j.id))) OR '
        + 'EXISTS (SELECT 1 FROM remake_replies q WHERE q.job_id = j.id AND q.synced = 0)))) '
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

  private async syncTenantRevision(job: JobRow, target: JalenJob): Promise<void> {
    if (job.revision === null || job.revision <= 1 || (target.tenant_revision ?? 0) >= job.revision) return
    await this.postEvent(job, 'updated')
    this.db.prepare('UPDATE jalen_jobs SET tenant_revision = ? WHERE job_id = ?').run(job.revision, job.id)
  }

  private async syncCancellation(job: JobRow, target: JalenJob | undefined): Promise<void> {
    if (job.cancel_sync_required === 0) return
    if (target !== undefined) await this.syncTenantRevision(job, target)
    await this.postEvent(job, 'cancelled')
    this.db.prepare('UPDATE jobs SET cancel_sync_required = 0 WHERE id = ?').run(job.id)
  }

  private async runOutboxJob(id: string): Promise<void> {
    const job = this.job(id)
    const target = this.jalenJob(id)
    if (job.stage === 'cancelled') {
      // Either Host can be offline. Keep each acknowledgement and finish both attempts before releasing the job.
      const results = await Promise.allSettled([
        this.syncCancellation(job, target),
        target === undefined ? undefined : this.syncOperatorJob(job, target),
      ])
      for (const result of results) if (result.status === 'rejected') throw result.reason
    } else if (target !== undefined) {
      await this.syncOperatorJob(job, target)
    }
  }

  private async syncOperatorJob(job: JobRow, target: JalenJob): Promise<void> {
    const id = job.id
    if (job.stage === 'submitting') {
      await this.finishSubmission(job)
      job = this.job(id)
    }
    const operator = { name: target.operator, principal: target.principal }
    this.assertOperatorDispatch(job, target, operator)
    if (job.stage !== 'cancelled') await this.syncTenantRevision(job, target)
    await this.flushStarted(job, target, operator)
    if (job.stage === 'rejected' || job.stage === 'cancelled') {
      if (target.phase !== job.stage) {
        if (target.session_id === null || (job.revision !== null && target.ready_revision !== job.revision)) {
          await this.postOperatorEvent(job, target, operator, { stage: 'waiting', ...this.operatorTask(job, target) })
        }
        const sessionId = await this.postOperatorEvent(job, target, operator, { stage: job.stage })
        if (job.stage === 'rejected') await this.postEvent(job, 'rejected', undefined, operator)
        this.db.prepare('UPDATE jalen_jobs SET phase = ?, session_id = ?, retry_at = 0, attempts = 0 WHERE job_id = ?')
          .run(job.stage, sessionId, id)
      }
      await this.flushReplies(job, this.jalenJob(id) ?? target, operator)
      return
    }
    if (job.stage === 'delivering') {
      await this.finishDelivery(job.id, operator)
      job = this.job(id)
    }
    if (job.stage === 'pending' && (target.phase === 'waiting'
      || (job.revision !== null && target.ready_revision !== job.revision))) {
      const task = this.operatorTask(job, target)
      try {
        await publishWorkPackage(this.workPackage(job, target, operator))
      } catch (error) {
        this.assertOperatorDispatch(job, target, operator)
        const sessionId = await this.postOperatorEvent(job, target, operator, { stage: 'waiting', ...task })
        this.db.prepare('UPDATE jalen_jobs SET session_id = ? WHERE job_id = ?').run(sessionId, id)
        throw error
      }
      this.assertOperatorDispatch(job, target, operator)
      const sessionId = await this.postOperatorEvent(job, target, operator, { stage: 'ready', ...task })
      this.db.prepare("UPDATE jalen_jobs SET phase = 'ready', ready_revision = ?, session_id = ?, retry_at = 0, attempts = 0 WHERE job_id = ?")
        .run(job.revision, sessionId, id)
    }
    if (job.stage === 'delivered' && target.phase === 'ready') {
      if (job.filename === null || job.directory === null) throw new Error('incomplete video remake delivery')
      await this.postOperatorEvent(job, target, operator, { stage: 'delivered', filename: job.filename, directory: job.directory,
        ...(job.simulated === 1 ? { simulated: true } : {}) })
      this.db.prepare("UPDATE jalen_jobs SET phase = 'delivered', retry_at = 0, attempts = 0 WHERE job_id = ?").run(id)
    }
    if (job.stage === 'delivered' && target.tenant_folder !== null
      && this.db.prepare('SELECT 1 FROM remake_cleanup WHERE job_id = ?').get(id) !== undefined) {
      try {
        if (job.revision === null) await cleanTenantWork(this.workPackage(job, target, operator))
        else {
          const revisions = this.db.prepare('SELECT revision, files, material_refs FROM remake_revisions WHERE job_id = ?')
            .all(id) as RevisionRow[]
          for (const revision of revisions) {
            const refs = JSON.parse(revision.material_refs) as string[]
            await cleanTenantWork(this.workPackage({ ...job, revision: revision.revision, files: revision.files }, target, operator, refs))
          }
        }
      } catch (error) {
        console.warn('gateway: video remake work cleanup failed; will retry:', id, error instanceof Error ? error.message : 'unknown')
        throw error
      }
      this.db.prepare('DELETE FROM remake_cleanup WHERE job_id = ?').run(id)
    }
    const current = this.jalenJob(id)
    if (current !== undefined) await this.flushReplies(job, current, operator)
  }

  private operatorTask(job: JobRow, target: JalenJob) {
    const workDirectory = win32.join(target.work_client_dir, ...workDirectoryParts(job.id, target.tenant_folder, job.revision))
    return {
      workDirectory, deliveryDirectory: target.delivery_client_dir,
      ...(job.owner === 'test' ? { testDeliveryEligible: true } : {}),
      ...(target.tenant_folder === null ? {} : { tenantName: target.tenant_name,
        requestManifest: win32.join(workDirectory, job.id + '-request.json'),
        deliveryManifest: win32.join(workDirectory, job.id + '-delivery.json') }),
      submittedAt: target.submitted_at, submitter: job.owner, notes: job.notes,
      files: this.files(job).map(({ name, role }) => ({ name, role })),
    }
  }

  private workPackage(job: JobRow, target: JalenJob, operator: Account, refs = this.materialRefs(job)) {
    const repair = storedRepair(job)
    return {
      id: job.id, mode: job.mode, notes: job.notes, ...batchFields(job), submittedAt: target.submitted_at, files: this.files(job),
      ...(repair === undefined ? {} : { repair }),
      ...(job.previous_delivery_index === null ? {} : { previousDeliveryIndex: job.previous_delivery_index }),
      root: target.work_dir, privateRoot: this.settings.stateDir,
      inputPath: (index: number) => {
        const ref = refs[index]
        if (ref === undefined) throw new Error('video remake material reference missing')
        return join(this.settings.stateDir, 'materials', job.id, ref)
      },
      check: () => { this.assertOperatorDispatch(job, target, operator) },
      ...(target.tenant_folder === null ? {} : { tenantFolder: target.tenant_folder }),
      ...(job.revision === null ? {} : { revision: job.revision }),
    }
  }

  private async flushStarted(job: JobRow, target: JalenJob, operator: Account): Promise<void> {
    if (job.revision === null || job.operator === null || target.start_synced !== 0) return
    await this.postEvent(job, 'started', undefined, operator)
    await this.postOperatorEvent(job, target, operator, { stage: 'ready', started: true, ...this.operatorTask(job, target) })
    this.db.prepare('UPDATE jalen_jobs SET start_synced = 1, retry_at = 0, attempts = 0 WHERE job_id = ?').run(job.id)
  }

  private async flushReplies(job: JobRow, target: JalenJob, operator: Account): Promise<void> {
    if (target.phase === 'waiting' || target.session_id === null) return
    const pending = this.db.prepare('SELECT reply_id, message, replied_at, sender, revision, mode, repair FROM remake_replies '
      + 'WHERE job_id = ? AND synced = 0 ORDER BY created_at, reply_id').all(job.id) as Array<{
      reply_id: string
      message: string
      replied_at: string
      sender: string
      revision: number | null
      mode: Mode | null
      repair: string | null
    }>
    for (const row of pending) {
      const reply = { replyId: row.reply_id, message: row.message, repliedAt: row.replied_at, sender: row.sender }
      const replyJob = { ...job, revision: row.revision, mode: row.mode ?? job.mode, repair: row.repair }
      await this.postOperatorEvent(replyJob, target, operator, { stage: 'reply', ...reply })
      await this.postEvent(replyJob, 'reply', reply, operator)
      this.db.prepare('UPDATE remake_replies SET synced = 1 WHERE reply_id = ?').run(row.reply_id)
    }
  }

  private async postOperatorEvent(job: JobRow, target: JalenJob, operator: Account, data: object): Promise<string> {
    const receipt = await this.postCallback(operator, VIDEO_REMAKE_OPERATOR_EVENT_PATH, {
      workspaceId: target.workspace_id, date: target.date,
      record: { ...this.recordFields(job), ...data },
    }, () => { this.assertOperatorDispatch(job, target, operator) })
    if (receipt.sessionId !== 'video-remake-' + target.date) throw new Error('unexpected video remake operator Session')
    return receipt.sessionId
  }

  private recordFields(job: JobRow) {
    return { jobId: job.id, mode: job.mode, ...batchFields(job), ...(job.simulated ? { simulated: true } : {}),
      ...(job.revision === null ? {} : { revision: job.revision }),
      ...(job.repair === null ? {} : { repair: storedRepair(job) }),
      ...(job.delivery_version === null ? {} : { deliveryVersion: job.delivery_version }) }
  }

  private async postEvent(job: JobRow, stage: 'submitted' | 'updated' | 'started' | 'delivered' | 'rejected' | 'cancelled' | 'reply',
    extras?: { filename: string; directory: string; simulated?: boolean } | { replyId: string; message: string; repliedAt: string; sender: string },
    operator?: Account): Promise<number | null> {
    const actor = { name: job.owner, principal: job.principal }
    const receipt = await this.postCallback(actor, VIDEO_REMAKE_EVENT_PATH, { ...this.recordFields(job), sessionId: job.session_id, stage, ...extras }, () => {
      this.assertCurrent(actor)
      if (operator !== undefined) this.assertCurrent(operator)
    })
    return typeof receipt.seq === 'number' && Number.isSafeInteger(receipt.seq) && receipt.seq >= 0 ? receipt.seq : null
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
