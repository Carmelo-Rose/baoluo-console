/**
 * Tenant feedback for the Console: reads each tenant's DSH feedback ledger
 * (`<tenantRoot>/<login>/storages/feedback_ledger.jsonl`, written by
 * `@deepseek-ai/dsh-experimental-feedback-ledger`) without starting backends,
 * folds it to current entries, and joins the Gateway-owned triage state.
 */
import { randomUUID } from 'node:crypto'
import { open, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertAdmin } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import type { GatewayConfig } from './config.ts'
import { listProductFeedback, productScope, readProductScreenshot } from './product-feedback.ts'
import { loadUsers } from './users.ts'

const MAX_LEDGER_BYTES = 64 * 1024 * 1024
const MAX_TRIAGE_BYTES = 16 * 1024 * 1024
const PREVIEW_CHARS = 160
const MAX_PAGE = 200
const MAX_TAGS = 10
const MAX_TAG_CHARS = 20
const MAX_REMARK_CHARS = 2000
const MAX_QUERY_CHARS = 200
const DAY_ZONE = 'Asia/Shanghai'

export const TRIAGE_STATUSES = ['new', 'confirmed', 'planned', 'resolved', 'ignored'] as const
export type TriageStatus = typeof TRIAGE_STATUSES[number]
const CATEGORIES = new Set(['task-result', 'instruction-following', 'product-interaction', 'service-stability',
  'resource-cost', 'security-privacy-permission', 'other'])

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string'
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** Triage an administrator recorded for one feedback entry. */
export interface FeedbackTriage {
  status: TriageStatus
  tags: string[]
  remark: string
  updatedBy?: string
  updatedAt?: number
  /** Optimistic token; null until the entry is first triaged. */
  revision: string | null
}

/** One current feedback entry with its exchange and triage. */
export interface FeedbackItem {
  /** `<login>/<ledger id>`, stable across reads. */
  key: string
  tenant: string
  tenantName: string
  kind: 'message' | 'session' | 'product'
  rating?: 'positive' | 'negative'
  category?: string
  note?: string
  sessionId?: string
  productId?: string
  hasScreenshot?: boolean
  /** Present only on the administrator's individual detail response. */
  screenshot?: string
  messageId?: string
  seq?: number
  createdAt: number
  updatedAt: number
  prompt?: string
  promptTruncated?: boolean
  response?: string
  responseTruncated?: boolean
  provider?: string
  model?: string
  tools?: string[]
  sessionTitle?: string
  cwd?: string
  triage: FeedbackTriage
}

/** List row: the exchange is cut to a preview; read the item for full text. */
export type FeedbackRow = Omit<FeedbackItem, 'prompt' | 'response' | 'screenshot'> & { prompt?: string; response?: string }

interface TenantStatus { user: string; displayName: string; recorded: boolean; entries: number; invalidLines: number; error?: string }
interface Tally { positive: number; negative: number; session: number; product: number }

/** Filtered statistics; computed over every match, independent of pagination. */
export interface FeedbackStats extends Tally {
  total: number
  /** positive / (positive + negative), or null without ratings. */
  positiveRate: number | null
  byStatus: Record<TriageStatus, number>
  byCategory: ({ category: string } & Tally)[]
  byTenant: ({ user: string; displayName: string } & Tally)[]
  byModel: ({ model: string } & Tally)[]
  /** Calendar days in Asia/Shanghai by `createdAt`, oldest first. */
  daily: ({ date: string } & Tally)[]
}

export interface FeedbackListReport {
  generatedAt: number
  total: number
  offset: number
  limit: number
  items: FeedbackRow[]
  stats: FeedbackStats
  tenants: TenantStatus[]
  /** Every tag currently used by any triage, sorted. */
  tags: string[]
  models: string[]
}

export interface FeedbackFilter {
  tenant?: string
  kind?: 'message' | 'session' | 'product'
  rating?: 'positive' | 'negative'
  category?: string
  status?: TriageStatus
  tag?: string
  model?: string
  from?: number
  to?: number
  q?: string
}

/** Stale triage token; the response carries the current triage. */
export class FeedbackConflictError extends Error {
  constructor(readonly current: FeedbackTriage) { super('这条反馈已被其他管理员处理，已显示最新状态') }
}

// ── ledger ────────────────────────────────────────────────────────────────────

type LedgerEntry = Omit<FeedbackItem, 'key' | 'tenant' | 'tenantName' | 'triage'> & { id: string }
interface ParsedLedger { entries: LedgerEntry[]; invalidLines: number }
const cache = new Map<string, { mtimeMs: number; size: number; parsed: ParsedLedger }>()

function optionalText(line: Record<string, unknown>, key: string): string | undefined {
  return text(line[key]) && line[key] !== '' ? line[key] : undefined
}

/** Validate one version-1 ledger line; undefined rejects it. */
function decodeLine(raw: unknown): { id: string; at: number; entry?: LedgerEntry } | undefined {
  if (!object(raw) || raw.v !== 1 || !text(raw.id) || raw.id === '' || !time(raw.at) || !text(raw.sessionId)) return undefined
  if (raw.op === 'delete') return raw.kind === 'message' ? { id: raw.id, at: raw.at } : undefined
  if (raw.op !== 'put' || (raw.kind !== 'message' && raw.kind !== 'session') || !time(raw.createdAt)) return undefined
  if (raw.kind === 'message' && (!text(raw.messageId) || (raw.rating !== 'positive' && raw.rating !== 'negative') || !time(raw.updatedAt))) return undefined
  if (raw.kind === 'session' && !time(raw.seq)) return undefined
  const category = optionalText(raw, 'category')
  const tools = Array.isArray(raw.tools) ? raw.tools.filter(text) : undefined
  const entry: LedgerEntry = {
    id: raw.id, kind: raw.kind, sessionId: raw.sessionId,
    createdAt: raw.createdAt, updatedAt: raw.kind === 'message' ? raw.updatedAt as number : raw.createdAt,
    ...(raw.kind === 'message' ? { messageId: raw.messageId as string, rating: raw.rating as 'positive' | 'negative' } : { seq: raw.seq as number }),
    ...(category !== undefined && CATEGORIES.has(category) ? { category } : {}),
  }
  for (const key of ['note', 'prompt', 'response', 'provider', 'model', 'sessionTitle', 'cwd'] as const) {
    const value = optionalText(raw, key)
    if (value !== undefined) entry[key] = value
  }
  if (raw.promptTruncated === true) entry.promptTruncated = true
  if (raw.responseTruncated === true) entry.responseTruncated = true
  if (tools !== undefined && tools.length > 0) entry.tools = tools
  return { id: raw.id, at: raw.at, entry }
}

/** Fold by id: greatest `at` wins, later line on ties; a winning delete removes the entry. */
function fold(content: string): ParsedLedger {
  const current = new Map<string, { at: number; entry?: LedgerEntry }>()
  let invalidLines = 0
  for (const line of content.split('\n')) {
    if (line.trim() === '') continue
    let decoded: ReturnType<typeof decodeLine>
    try { decoded = decodeLine(JSON.parse(line)) } catch { decoded = undefined }
    if (decoded === undefined) { invalidLines += 1; continue }
    const previous = current.get(decoded.id)
    if (previous === undefined || decoded.at >= previous.at) current.set(decoded.id, decoded)
  }
  const entries: LedgerEntry[] = []
  for (const { entry } of current.values()) if (entry !== undefined) entries.push(entry)
  return { entries, invalidLines }
}

async function readLedger(file: string): Promise<ParsedLedger> {
  const info = await stat(file)
  if (!info.isFile() || info.size > MAX_LEDGER_BYTES) throw new Error('反馈台账大小或类型无效')
  const cached = cache.get(file)
  if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.parsed
  const handle = await open(file, 'r')
  let content: string
  try { content = (await handle.readFile()).toString('utf8') } finally { await handle.close() }
  const parsed = fold(content)
  cache.set(file, { mtimeMs: info.mtimeMs, size: info.size, parsed })
  return parsed
}

// ── triage ────────────────────────────────────────────────────────────────────

type TriageStore = Record<string, Required<Omit<FeedbackTriage, 'revision'>> & { revision: string }>
const triageWrites = new Map<string, Promise<void>>()

async function withTriageWrite<T>(config: GatewayConfig, action: () => Promise<T>): Promise<T> {
  const file = config.feedbackTriageFile
  const previous = triageWrites.get(file) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  triageWrites.set(file, current)
  await previous
  try { return await action() } finally {
    release()
    if (triageWrites.get(file) === current) triageWrites.delete(file)
  }
}

async function readTriage(config: GatewayConfig): Promise<TriageStore> {
  let content: string
  try {
    const info = await stat(config.feedbackTriageFile)
    if (info.size > MAX_TRIAGE_BYTES) throw new Error('反馈处理状态文件过大')
    content = await readFile(config.feedbackTriageFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const raw: unknown = JSON.parse(content)
  if (!object(raw) || raw.v !== 1 || !object(raw.items)) throw new Error('反馈处理状态文件格式无效')
  const store: TriageStore = {}
  for (const [key, value] of Object.entries(raw.items)) {
    if (!object(value) || !TRIAGE_STATUSES.includes(value.status as TriageStatus) || !Array.isArray(value.tags)
      || !text(value.remark) || !text(value.updatedBy) || !time(value.updatedAt) || !text(value.revision)) continue
    store[key] = { status: value.status as TriageStatus, tags: value.tags.filter(text), remark: value.remark,
      updatedBy: value.updatedBy, updatedAt: value.updatedAt, revision: value.revision }
  }
  return store
}

async function writeTriage(config: GatewayConfig, store: TriageStore): Promise<void> {
  const temp = `${config.feedbackTriageFile}.${randomUUID()}.tmp`
  await writeFile(temp, `${JSON.stringify({ v: 1, items: store }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(temp, config.feedbackTriageFile)
}

const untriaged = (): FeedbackTriage => ({ status: 'new', tags: [], remark: '', revision: null })

function productKey(user: { name: string; sessionPrincipalId?: string }, id: string): string {
  return `${user.name}/p:${productScope(user)}:${id}`
}

/** Return only public status values for the current account's product reports. */
export async function productStatuses(config: GatewayConfig, user: { name: string; sessionPrincipalId?: string }): Promise<Record<string, TriageStatus>> {
  const store = await readTriage(config)
  const prefix = `${user.name}/p:${productScope(user)}:`
  const statuses: Record<string, TriageStatus> = {}
  for (const [key, value] of Object.entries(store)) if (key.startsWith(prefix)) statuses[key.slice(prefix.length)] = value.status
  return statuses
}

// ── reads ─────────────────────────────────────────────────────────────────────

async function collect(config: GatewayConfig, tenant?: string): Promise<{ items: FeedbackItem[]; tenants: TenantStatus[]; triage: TriageStore }> {
  const users = loadUsers(config.usersFile)
  if (tenant !== undefined && !users.has(tenant)) throw new Error('所选租户不存在')
  const triage = await readTriage(config)
  const selected = [...users.values()].filter(user => tenant === undefined || user.name === tenant)
  const reads = await Promise.all(selected.map(async user => {
    const status: TenantStatus = { user: user.name, displayName: user.displayName ?? '', recorded: false, entries: 0, invalidLines: 0 }
    let entries: LedgerEntry[] = []
    try {
      const parsed = await readLedger(join(config.tenantRoot, user.name, 'storages', 'feedback_ledger.jsonl'))
      entries = parsed.entries
      Object.assign(status, { recorded: true, entries: entries.length, invalidLines: parsed.invalidLines })
    } catch (error) {
      if (!object(error) || error.code !== 'ENOENT') status.error = '反馈台账无法读取或格式无效'
    }
    let products: Awaited<ReturnType<typeof listProductFeedback>> = []
    try {
      products = await listProductFeedback(config, user)
      if (products.length > 0) status.recorded = true
      status.entries += products.length
    } catch { status.error = '产品反馈无法读取或格式无效' }
    return { status, entries, products, user }
  }))
  const items: FeedbackItem[] = []
  for (const { status, entries, products, user } of reads) {
    for (const { id, ...entry } of entries) {
      const key = `${status.user}/${id}`
      const stored = triage[key]
      items.push({ ...entry, key, tenant: status.user, tenantName: status.displayName,
        triage: stored === undefined ? untriaged() : { ...stored, tags: [...stored.tags] } })
    }
    for (const product of products) {
      const key = productKey(user, product.id)
      const stored = triage[key]
      items.push({ key, tenant: user.name, tenantName: status.displayName, kind: 'product', productId: product.id,
        category: product.category, note: product.note, createdAt: product.createdAt, updatedAt: product.createdAt,
        hasScreenshot: product.hasScreenshot, triage: stored === undefined ? untriaged() : { ...stored, tags: [...stored.tags] } })
    }
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
  return { items, tenants: reads.map(read => read.status), triage }
}

function matches(item: FeedbackItem, filter: FeedbackFilter): boolean {
  if (filter.kind !== undefined && item.kind !== filter.kind) return false
  if (filter.rating !== undefined && item.rating !== filter.rating) return false
  if (filter.category !== undefined && (item.category ?? '') !== filter.category) return false
  if (filter.status !== undefined && item.triage.status !== filter.status) return false
  if (filter.tag !== undefined && !item.triage.tags.includes(filter.tag)) return false
  if (filter.model !== undefined && (item.model ?? '') !== filter.model) return false
  if (filter.from !== undefined && item.createdAt < filter.from) return false
  if (filter.to !== undefined && item.createdAt > filter.to) return false
  if (filter.q !== undefined) {
    const needle = filter.q.toLocaleLowerCase()
    if (![item.note, item.prompt, item.response, item.sessionTitle, item.triage.remark]
      .some(value => value?.toLocaleLowerCase().includes(needle))) return false
  }
  return true
}

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: DAY_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })

function tally(target: Tally, item: FeedbackItem): void {
  if (item.kind === 'product') target.product += 1
  else if (item.kind === 'session') target.session += 1
  else if (item.rating === 'positive') target.positive += 1
  else target.negative += 1
}

function statistics(items: readonly FeedbackItem[]): FeedbackStats {
  const zero = (): Tally => ({ positive: 0, negative: 0, session: 0, product: 0 })
  const total = zero()
  const byStatus = Object.fromEntries(TRIAGE_STATUSES.map(status => [status, 0])) as Record<TriageStatus, number>
  const byCategory = new Map<string, Tally>()
  const byTenant = new Map<string, { displayName: string } & Tally>()
  const byModel = new Map<string, Tally>()
  const daily = new Map<string, Tally>()
  for (const item of items) {
    tally(total, item)
    byStatus[item.triage.status] += 1
    const group = <K>(map: Map<K, Tally>, key: K, make: () => Tally): void => {
      let row = map.get(key)
      if (row === undefined) { row = make(); map.set(key, row) }
      tally(row, item)
    }
    group(byCategory, item.category ?? '', zero)
    group(byTenant, item.tenant, () => ({ displayName: item.tenantName, ...zero() }))
    if (item.model !== undefined) group(byModel, item.model, zero)
    group(daily, dayFormat.format(item.createdAt), zero)
  }
  const ranked = (a: Tally, b: Tally): number => (b.positive + b.negative + b.session + b.product) - (a.positive + a.negative + a.session + a.product)
  return {
    total: items.length, ...total,
    positiveRate: total.positive + total.negative === 0 ? null : total.positive / (total.positive + total.negative),
    byStatus,
    byCategory: [...byCategory].map(([category, row]) => ({ category, ...row })).sort(ranked),
    byTenant: [...byTenant].map(([user, row]) => ({ user, ...row })).sort(ranked),
    byModel: [...byModel].map(([model, row]) => ({ model, ...row })).sort(ranked),
    daily: [...daily].map(([date, row]) => ({ date, ...row })).sort((a, b) => a.date.localeCompare(b.date)),
  }
}

function preview(value: string | undefined): string | undefined {
  return value === undefined || value.length <= PREVIEW_CHARS ? value : `${value.slice(0, PREVIEW_CHARS)}…`
}

/**
 * Parse list and export filters from a query string; unknown values are rejected.
 * @param params - request search parameters.
 * @returns the validated filter.
 */
export function parseFeedbackFilter(params: URLSearchParams): FeedbackFilter {
  const filter: FeedbackFilter = {}
  const value = (name: string): string | undefined => {
    const raw = params.get(name)
    return raw === null || raw === '' ? undefined : raw
  }
  const tenant = value('tenant')
  if (tenant !== undefined) filter.tenant = tenant
  const kind = value('kind')
  if (kind !== undefined) {
    if (kind !== 'message' && kind !== 'session' && kind !== 'product') throw new Error('kind 只能是 message、session 或 product')
    filter.kind = kind
  }
  const rating = value('rating')
  if (rating !== undefined) {
    if (rating !== 'positive' && rating !== 'negative') throw new Error('rating 只能是 positive 或 negative')
    filter.rating = rating
  }
  const category = value('category')
  if (category !== undefined) filter.category = category === 'none' ? '' : category
  const status = value('status')
  if (status !== undefined) {
    if (!TRIAGE_STATUSES.includes(status as TriageStatus)) throw new Error('未知的处理状态')
    filter.status = status as TriageStatus
  }
  const tag = value('tag')
  if (tag !== undefined) filter.tag = tag
  const model = value('model')
  if (model !== undefined) filter.model = model
  for (const name of ['from', 'to'] as const) {
    const raw = value(name)
    if (raw === undefined) continue
    const parsed = Number(raw)
    if (!time(parsed)) throw new Error(`${name} 必须是毫秒时间戳`)
    filter[name] = parsed
  }
  const q = value('q')?.trim()
  if (q !== undefined && q !== '') {
    if (q.length > MAX_QUERY_CHARS) throw new Error('搜索词过长')
    filter.q = q
  }
  return filter
}

/**
 * Filtered, newest-first feedback page with statistics over every match.
 * @param config - deployment paths.
 * @param actor - authenticated Console administrator.
 * @param filter - validated filter; `tenant` must name a registered login.
 * @param offset - first row of the page.
 * @param limit - page size, at most 200.
 * @returns the page, statistics, tenant read status, and filter vocabularies.
 */
export async function listFeedback(config: GatewayConfig, actor: string, filter: FeedbackFilter, offset = 0, limit = 50): Promise<FeedbackListReport> {
  assertAdmin(config, actor)
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new Error('分页参数无效')
  const { items, tenants, triage } = await collect(config, filter.tenant)
  const matched = items.filter(item => matches(item, filter))
  return {
    generatedAt: Date.now(), total: matched.length, offset, limit,
    items: matched.slice(offset, offset + limit).map(item => ({ ...item, prompt: preview(item.prompt), response: preview(item.response) })),
    stats: statistics(matched),
    tenants,
    tags: [...new Set(Object.values(triage).flatMap(entry => entry.tags))].sort(),
    models: [...new Set(items.flatMap(item => item.model === undefined ? [] : [item.model]))].sort(),
  }
}

/**
 * Every filtered entry with its full exchange, for export.
 * @param config - deployment paths.
 * @param actor - authenticated Console administrator.
 * @param filter - validated filter.
 * @returns entries newest first.
 */
export async function exportFeedback(config: GatewayConfig, actor: string, filter: FeedbackFilter): Promise<{ generatedAt: number; items: FeedbackItem[] }> {
  assertAdmin(config, actor)
  const { items } = await collect(config, filter.tenant)
  return { generatedAt: Date.now(), items: items.filter(item => matches(item, filter)) }
}

function splitKey(key: string): { tenant: string; id: string } {
  const slash = key.indexOf('/')
  if (slash <= 0 || slash === key.length - 1) throw new Error('反馈标识无效')
  return { tenant: key.slice(0, slash), id: key.slice(slash + 1) }
}

/**
 * One entry with its full exchange.
 * @param config - deployment paths.
 * @param actor - authenticated Console administrator.
 * @param key - `<login>/<ledger id>`.
 * @returns the entry; a missing entry rejects.
 */
export async function readFeedbackItem(config: GatewayConfig, actor: string, key: string): Promise<FeedbackItem> {
  assertAdmin(config, actor)
  const item = await findFeedbackItem(config, key)
  if (item.kind === 'product' && item.productId !== undefined && item.hasScreenshot) {
    const user = loadUsers(config.usersFile).get(item.tenant)
    if (user === undefined || productKey(user, item.productId) !== key) throw new Error('这条反馈不存在或已被用户撤回')
    const screenshot = await readProductScreenshot(config, user, item.productId)
    if (screenshot !== undefined) item.screenshot = screenshot
  }
  return item
}

async function findFeedbackItem(config: GatewayConfig, key: string): Promise<FeedbackItem> {
  const { tenant } = splitKey(key)
  const { items } = await collect(config, tenant)
  const item = items.find(entry => entry.key === key)
  if (item === undefined) throw new Error('这条反馈不存在或已被用户撤回')
  return item
}

/**
 * Validate a triage request body.
 * @param body - parsed JSON request body.
 * @returns key, desired triage, and the caller's observed revision.
 */
export function parseTriageRequest(body: unknown): { key: string; status: TriageStatus; tags: string[]; remark: string; expected: string | null } {
  if (!object(body) || !text(body.key)) throw new Error('需要 key')
  if (!TRIAGE_STATUSES.includes(body.status as TriageStatus)) throw new Error('未知的处理状态')
  if (!Array.isArray(body.tags) || !body.tags.every(text)) throw new Error('tags 必须是字符串列表')
  const tags = [...new Set(body.tags.map(tag => tag.trim()).filter(tag => tag !== ''))]
  if (tags.length > MAX_TAGS || tags.some(tag => tag.length > MAX_TAG_CHARS)) throw new Error(`最多 ${MAX_TAGS} 个标签，每个不超过 ${MAX_TAG_CHARS} 字`)
  const remark = body.remark === undefined ? '' : body.remark
  if (!text(remark) || remark.length > MAX_REMARK_CHARS) throw new Error(`处理说明不超过 ${MAX_REMARK_CHARS} 字`)
  if (body.expected !== null && !text(body.expected)) throw new Error('需要 expected（首次处理传 null）')
  return { key: body.key, status: body.status as TriageStatus, tags, remark: remark.trim(), expected: body.expected }
}

/**
 * Record triage for one existing entry. Writes in this Gateway are serialized.
 * @param config - deployment paths.
 * @param actor - authenticated Console administrator.
 * @param request - validated request from {@link parseTriageRequest}.
 * @returns the stored triage.
 * @throws {FeedbackConflictError} when `expected` is not the current revision.
 */
export async function putFeedbackTriage(config: GatewayConfig, actor: string, request: ReturnType<typeof parseTriageRequest>): Promise<FeedbackTriage> {
  assertAdmin(config, actor)
  return withTriageWrite(config, async () => {
    await findFeedbackItem(config, request.key)
    const store = await readTriage(config)
    const current = store[request.key]
    if ((current?.revision ?? null) !== request.expected) throw new FeedbackConflictError(current === undefined ? untriaged() : current)
    const next = { status: request.status, tags: request.tags, remark: request.remark, updatedBy: actor, updatedAt: Date.now(), revision: randomUUID() }
    store[request.key] = next
    await writeTriage(config, store)
    appendAudit(config, { actor, action: 'feedback.triage', target: request.key,
      summary: `status=${next.status}${next.tags.length === 0 ? '' : ` tags=${next.tags.join(',')}`}` })
    return next
  })
}
