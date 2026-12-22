/** Gateway-owned product feedback. Account incarnations have separate stores. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GatewayConfig } from './config.ts'
import type { UserSubject } from './users.ts'

export const PRODUCT_FEEDBACK_PATH = '/api/baoluo/product-feedback'
export const MAX_PRODUCT_IMAGE_BYTES = 2 * 1024 * 1024
// Base64 expansion, JSON escaping of the note, and the remaining fields.
export const MAX_PRODUCT_BODY_BYTES = Math.ceil(MAX_PRODUCT_IMAGE_BYTES / 3) * 4 + 16 * 1024

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
type ImageType = typeof IMAGE_TYPES[number]
export type ProductCategory = 'bug' | 'suggestion'

export interface ProductFeedback {
  id: string
  category: ProductCategory
  note: string
  createdAt: number
  hasScreenshot: boolean
}

interface Image { type: ImageType; bytes: Buffer }
interface StoredProduct extends ProductFeedback { v: 1; imageType?: ImageType }
export interface ProductSubmission { id: string; category: ProductCategory; note: string; image?: Image }

export class ProductFeedbackConflictError extends Error {
  constructor() { super('此反馈编号已用于不同内容') }
}

export class ProductFeedbackPageError extends Error {}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function imageMatches(type: ImageType, bytes: Buffer): boolean {
  if (type === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  if (type === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
}

/** Validate the JSON body and decode only the supported, size-limited image formats. */
export function parseProductSubmission(raw: unknown): ProductSubmission {
  if (!object(raw) || typeof raw.id !== 'string' || !UUID.test(raw.id)) throw new Error('反馈编号必须是 UUID')
  if (raw.category !== 'bug' && raw.category !== 'suggestion') throw new Error('反馈类别无效')
  if (typeof raw.note !== 'string' || raw.note.length > 2000 || raw.note.trim().length === 0) throw new Error('反馈内容须为 1 至 2000 字')
  const result: ProductSubmission = { id: raw.id.toLowerCase(), category: raw.category, note: raw.note.trim() }
  if (raw.screenshot === undefined) return result
  if (typeof raw.screenshot !== 'string') throw new Error('截图格式无效')
  const match = /^data:(image\/png|image\/jpeg|image\/webp);base64,([A-Za-z0-9+/]*={0,2})$/u.exec(raw.screenshot)
  if (match === null || match[2] === undefined || match[1] === undefined || match[2].length > Math.ceil(MAX_PRODUCT_IMAGE_BYTES / 3) * 4) {
    throw new Error('截图须为不超过 2 MiB 的 PNG、JPEG 或 WebP')
  }
  const type = match[1] as ImageType
  const bytes = Buffer.from(match[2], 'base64')
  if (bytes.length > MAX_PRODUCT_IMAGE_BYTES || bytes.toString('base64') !== match[2] || !imageMatches(type, bytes)) {
    throw new Error('截图内容或大小无效')
  }
  result.image = { type, bytes }
  return result
}

/** A stable scope for the current account incarnation, including legacy accounts without an ID. */
export function productScope(user: UserSubject): string {
  return createHash('sha256').update(JSON.stringify([user.name, user.sessionPrincipalId ?? null])).digest('hex')
}

function directory(config: GatewayConfig, user: UserSubject): string {
  return join(`${config.feedbackTriageFile}.products`, productScope(user))
}

function publicFields(record: StoredProduct): ProductFeedback {
  const { id, category, note, createdAt, hasScreenshot } = record
  return { id, category, note, createdAt, hasScreenshot }
}

async function readRecord(dir: string, id: string): Promise<StoredProduct> {
  if (!UUID.test(id)) throw new Error('反馈编号无效')
  const raw: unknown = JSON.parse(await readFile(join(dir, id, 'record.json'), 'utf8'))
  if (!object(raw) || raw.v !== 1 || raw.id !== id || (raw.category !== 'bug' && raw.category !== 'suggestion')
    || typeof raw.note !== 'string' || raw.note.length > 2000 || raw.note.trim() === ''
    || typeof raw.createdAt !== 'number' || !Number.isSafeInteger(raw.createdAt) || raw.createdAt < 0
    || typeof raw.hasScreenshot !== 'boolean' || (raw.hasScreenshot && !IMAGE_TYPES.includes(raw.imageType as ImageType))) {
    throw new Error('产品反馈记录格式无效')
  }
  return raw as unknown as StoredProduct
}

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT' }

/** Read metadata only. Screenshots are stored separately and never included here. */
export async function listProductFeedback(config: GatewayConfig, user: UserSubject): Promise<ProductFeedback[]> {
  const dir = directory(config, user)
  let names: string[]
  try { names = await readdir(dir) } catch (error) { if (missing(error)) return []; throw error }
  // A large account must not open one file descriptor per past submission.
  // Records are immutable, so only the current batch needs to stay in flight.
  const ids = names.filter(name => UUID.test(name))
  const entries: ProductFeedback[] = []
  for (let offset = 0; offset < ids.length; offset += 8) {
    const batch = await Promise.all(ids.slice(offset, offset + 8).map(id => readRecord(dir, id)))
    entries.push(...batch.map(publicFields))
  }
  return entries.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
}

/** Read a screenshot only for the administrator's detail view. */
export async function readProductScreenshot(config: GatewayConfig, user: UserSubject, id: string): Promise<string | undefined> {
  const dir = directory(config, user)
  const record = await readRecord(dir, id)
  if (!record.hasScreenshot || record.imageType === undefined) return undefined
  const bytes = await readFile(join(dir, id, 'screenshot.bin'))
  return `data:${record.imageType};base64,${bytes.toString('base64')}`
}

async function sameSubmission(dir: string, submission: ProductSubmission): Promise<boolean> {
  const current = await readRecord(dir, submission.id)
  if (current.category !== submission.category || current.note !== submission.note || current.hasScreenshot !== (submission.image !== undefined)) return false
  if (submission.image === undefined) return true
  if (current.imageType !== submission.image.type) return false
  return (await readFile(join(dir, submission.id, 'screenshot.bin'))).equals(submission.image.bytes)
}

/** Publish an immutable record atomically. Repeated IDs must carry the same content. */
export async function saveProductFeedback(config: GatewayConfig, user: UserSubject, submission: ProductSubmission): Promise<{ id: string }> {
  if (!UUID.test(submission.id) || submission.id !== submission.id.toLowerCase()) throw new Error('反馈编号无效')
  const dir = directory(config, user)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, submission.id)
  const checkExisting = async (): Promise<boolean> => {
    try {
      if (!await sameSubmission(dir, submission)) throw new ProductFeedbackConflictError()
      return true
    } catch (error) { if (missing(error)) return false; throw error }
  }
  if (await checkExisting()) return { id: submission.id }
  const temp = await mkdtemp(join(dir, '.tmp-'))
  const record: StoredProduct = { v: 1, id: submission.id, category: submission.category, note: submission.note,
    createdAt: Date.now(), hasScreenshot: submission.image !== undefined,
    ...(submission.image === undefined ? {} : { imageType: submission.image.type }) }
  try {
    await writeFile(join(temp, 'record.json'), JSON.stringify(record), { mode: 0o600, flag: 'wx' })
    if (submission.image !== undefined) await writeFile(join(temp, 'screenshot.bin'), submission.image.bytes, { mode: 0o600, flag: 'wx' })
    try { await rename(temp, target) } catch (error) {
      // Another request may have published the same ID while we wrote the temporary directory.
      if (!await checkExisting()) throw error
    }
    return { id: submission.id }
  } finally {
    // Only these files in the directory created above can be removed.
    for (const file of ['record.json', 'screenshot.bin']) {
      try { await unlink(join(temp, file)) } catch (error) { if (!missing(error)) throw error }
    }
    try { await rmdir(temp) } catch (error) { if (!missing(error)) throw error }
  }
}

/** Page the signed-in account's feedback without exposing triage or images. */
export async function productFeedbackPage(
  config: GatewayConfig, user: UserSubject, params: URLSearchParams,
  readStatuses: (config: GatewayConfig, user: UserSubject) => Promise<Record<string, import('./feedback-ledger.ts').TriageStatus>>,
): Promise<{
  items: (Omit<ProductFeedback, 'hasScreenshot'> & { status: import('./feedback-ledger.ts').TriageStatus })[]; nextCursor?: string
}> {
  const limitText = params.get('limit') ?? '100'
  const limit = Number(limitText)
  if (!/^\d+$/u.test(limitText) || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new ProductFeedbackPageError('分页数量须为 1 至 200')
  let cursor: { createdAt: number; id: string } | undefined
  const token = params.get('cursor')
  if (token !== null) {
    try {
      const raw: unknown = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
      if (!object(raw) || typeof raw.createdAt !== 'number' || !Number.isSafeInteger(raw.createdAt)
        || typeof raw.id !== 'string' || !UUID.test(raw.id)) throw new Error()
      cursor = { createdAt: raw.createdAt, id: raw.id }
    } catch { throw new ProductFeedbackPageError('分页游标无效') }
  }
  const [entries, statuses] = await Promise.all([listProductFeedback(config, user), readStatuses(config, user)])
  const filter = params.get('filter') ?? 'all'
  if (filter !== 'all' && filter !== 'open' && filter !== 'resolved') throw new ProductFeedbackPageError('筛选条件无效')
  const matching = filter === 'all' ? entries : entries.filter(entry => {
    const status = statuses[entry.id] ?? 'new'
    const closed = status === 'resolved' || status === 'ignored'
    return filter === 'resolved' ? closed : !closed
  })
  const remaining = cursor === undefined ? matching : matching.filter(entry => entry.createdAt < cursor!.createdAt
    || (entry.createdAt === cursor!.createdAt && entry.id.localeCompare(cursor!.id) < 0))
  const page = remaining.slice(0, limit)
  const items = page.map(({ id, category, note, createdAt }) => ({ id, category, note, createdAt, status: statuses[id] ?? 'new' as const }))
  const last = page.at(-1)
  return { items, ...(remaining.length > limit && last !== undefined
    ? { nextCursor: Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id })).toString('base64url') } : {}) }
}
