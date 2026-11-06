/** Read tenant-owned usage counters without starting tenant backends or rewriting their data. */
import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { assertAdmin } from './admin-authorization.ts'
import type { GatewayConfig } from './config.ts'
import { isValidUsername, loadUsers } from './users.ts'
import { readTemplateCreators, validTemplateId } from './product-template-metadata.ts'

const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024
const PRODUCT_USAGE_FILE = 'product_template_usage.json'
const INSPIRATION_USAGE_FILE = 'image_inspiration_template_usage.json'
const validId = validTemplateId
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const validName = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value)
const inspirationId = (value: unknown): value is string => typeof value === 'string' && validId(value)
const inspirationOrigin = (value: unknown): value is 'builtin' | 'saved' => value === 'builtin' || value === 'saved'
const isoTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/u.test(value) && Number.isFinite(Date.parse(value))

interface Counter { workflowId: string; useCount: number; firstUsedAt: number; lastUsedAt: number }
type TemplateRelease = 'stable' | 'beta'
interface CatalogTemplate { workflowId: string; name: string; brand: string; category: string; available: boolean | null; release: TemplateRelease | null }
interface TenantUsage { user: string; displayName: string; useCount: number; firstUsedAt: number; lastUsedAt: number }
interface TemplateUsage extends CatalogTemplate {
  creator: string
  useCount: number; tenantCount: number; firstUsedAt: number | null; lastUsedAt: number | null; tenants: TenantUsage[]
}
interface TenantStatus { user: string; displayName: string; recorded: boolean; error?: string }
export interface ImageInspirationUsage {
  id: string; origin: 'builtin' | 'saved'; name: string; count: number; updatedAt: string
}
export interface TenantImageInspirationUsage {
  user: string; displayName: string; entries: ImageInspirationUsage[]; error?: string
}

/** Management response includes read failures so missing evidence is not presented as zero usage. */
export interface ProductTemplateUsageReport {
  generatedAt: number; catalogError?: string; metadataError?: string; templates: TemplateUsage[]; tenants: TenantStatus[]
  imageInspirations: TenantImageInspirationUsage[]
}

/** Login names are the only path segment under tenantRoot. Both usage files share this. */
function tenantStorageFile(tenantRoot: string, user: string, file: typeof PRODUCT_USAGE_FILE | typeof INSPIRATION_USAGE_FILE): string {
  if (!isValidUsername(user)) throw new Error('租户名称无效')
  return join(tenantRoot, user, 'storages', file)
}

/** Read one atomically published JSON document with a fixed allocation limit. */
async function document(file: string): Promise<unknown> {
  const handle = await open(file, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_DOCUMENT_BYTES) throw new Error('统计文件大小或类型无效')
    const bytes = await handle.readFile()
    if (bytes.length > MAX_DOCUMENT_BYTES) throw new Error('统计文件过大')
    const value: unknown = JSON.parse(bytes.toString('utf8'))
    return value
  } finally {
    await handle.close()
  }
}

function text(value: unknown): string {
  return object(value) && typeof value.zh === 'string' ? value.zh : ''
}

/** Picker-visible templates from the configured installed package, including unused successors. */
async function catalog(root: string): Promise<{ templates: CatalogTemplate[]; releases: Map<string, TemplateRelease> }> {
  const templates: CatalogTemplate[] = []
  const releases = new Map<string, TemplateRelease>()
  const replaced = new Set<string>()
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (!validId(entry.name)) throw new Error('模板目录中的模板标识无效')
    const raw = await document(join(root, entry.name, 'template.json'))
    if (!object(raw) || raw.version !== entry.name) throw new Error('模板目录中的版本标识无效')
    if (typeof raw.replaces === 'string') replaced.add(raw.replaces)
    const detail = raw.detail
    if (!object(detail)) continue
    if (detail.release !== undefined && detail.release !== 'stable' && detail.release !== 'beta') throw new Error('模板版本分类无效')
    const release = detail.release === 'stable' ? 'stable' : 'beta'
    releases.set(entry.name, release)
    if (detail.listed === false) continue
    const taxonomy = object(detail.taxonomy) ? detail.taxonomy : {}
    templates.push({ workflowId: entry.name, name: text(detail.name) || entry.name,
      brand: text(taxonomy.brand), category: text(taxonomy.category), available: true, release })
  }
  return { templates: templates.filter(template => !replaced.has(template.workflowId)), releases }
}

/** Decode the product kernel's version-1 single-document storage format. */
function counters(raw: unknown): Counter[] {
  if (!object(raw) || !object(raw.unit) || raw.unit.name !== 'product_template_usage' || raw.unit.version !== 1
    || !object(raw.tables) || !object(raw.tables.templates)) throw new Error('统计文件格式或版本无效')
  return Object.values(raw.tables.templates).map(value => {
    if (!object(value) || typeof value.workspaceId !== 'string' || value.workspaceId.length === 0
      || typeof value.workflowId !== 'string' || !validId(value.workflowId)
      || !integer(value.useCount) || value.useCount === 0 || !integer(value.firstUsedAt) || !integer(value.lastUsedAt)) {
      throw new Error('模板使用记录中的字段无效')
    }
    return { workflowId: value.workflowId, useCount: value.useCount, firstUsedAt: value.firstUsedAt, lastUsedAt: value.lastUsedAt }
  })
}

/** Sibling counter written by dsh. A missing file is no usage, not a page failure. */
function inspirationEntries(raw: unknown): ImageInspirationUsage[] {
  if (!object(raw) || raw.version !== 1 || !Array.isArray(raw.entries)) throw new Error('灵感模板统计文件格式或版本无效')
  const entries: ImageInspirationUsage[] = []
  for (const value of raw.entries) {
    if (!object(value) || !inspirationId(value.id) || !inspirationOrigin(value.origin)
      || (value.name !== undefined && !validName(value.name)) || !integer(value.count) || !isoTime(value.updatedAt)) {
      throw new Error('灵感模板使用记录中的字段无效')
    }
    entries.push({ id: value.id, origin: value.origin, name: typeof value.name === 'string' ? value.name.trim() : '',
      count: value.count, updatedAt: value.updatedAt })
  }
  return entries.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
}

/**
 * Aggregate counters across registered Baoluo tenant homes, including offline tenants.
 * Tenant identity is the Gateway user directory, independent of Workbench workspace ids.
 * @param config - deployment paths, including the optional template directory override.
 * @param actor - authenticated Console administrator.
 * @param tenant - optional registered login name; arbitrary paths are rejected.
 * @returns count-ranked templates, tenant breakdowns, collection status, and explicit read failures.
 */
export async function readProductTemplateUsage(config: GatewayConfig, actor: string, tenant?: string): Promise<ProductTemplateUsageReport> {
  assertAdmin(config, actor)
  const users = loadUsers(config.usersFile)
  if (tenant !== undefined && !users.has(tenant)) throw new Error('所选租户不存在')
  const report: ProductTemplateUsageReport = { generatedAt: Date.now(), templates: [], tenants: [], imageInspirations: [] }
  const rows = new Map<string, TemplateUsage>()
  let releases = new Map<string, TemplateRelease>(), creators: Record<string, string> = {}
  try { creators = readTemplateCreators(config) }
  catch { report.metadataError = '模板创建者信息无法读取或格式无效，请检查管理台状态文件；暂时不能编辑创建者' }
  try {
    const root = config.productTemplatesDir ?? join(config.repoRoot, 'node_modules/@deepseek-ai/dsh-product-pipeline/templates')
    const listed = await catalog(root)
    releases = listed.releases
    for (const template of listed.templates) rows.set(template.workflowId, {
      ...template, creator: '', useCount: 0, tenantCount: 0, firstUsedAt: null, lastUsedAt: null, tenants: [],
    })
  } catch {
    report.catalogError = '模板目录无法读取或格式无效，仅显示已有使用记录；请检查 harness.productTemplatesDir 配置'
  }
  const selected = [...users.values()].filter(user => tenant === undefined || user.name === tenant)
  const reads = await Promise.all(selected.map(async user => {
    const status: TenantStatus = { user: user.name, displayName: user.displayName ?? '', recorded: false }
    const inspiration: TenantImageInspirationUsage = { user: user.name, displayName: user.displayName ?? '', entries: [] }
    let records: Counter[] = []
    try {
      records = counters(await document(tenantStorageFile(config.tenantRoot, user.name, PRODUCT_USAGE_FILE)))
      status.recorded = true
    } catch (error) {
      if (!object(error) || error.code !== 'ENOENT') status.error = '统计文件无法读取或格式无效'
    }
    try {
      inspiration.entries = inspirationEntries(await document(tenantStorageFile(config.tenantRoot, user.name, INSPIRATION_USAGE_FILE)))
    } catch (error) {
      if (!object(error) || error.code !== 'ENOENT') inspiration.error = '灵感模板统计文件无法读取或格式无效'
    }
    return { status, records, inspiration }
  }))
  for (const { status, records, inspiration } of reads) {
    report.tenants.push(status)
    report.imageInspirations.push(inspiration)
    for (const record of records) {
      let row = rows.get(record.workflowId)
      if (row === undefined) {
        row = { workflowId: record.workflowId, name: record.workflowId, brand: '', category: '',
          available: report.catalogError === undefined ? false : null,
          release: releases.get(record.workflowId) ?? null, creator: '',
          useCount: 0, tenantCount: 0, firstUsedAt: null, lastUsedAt: null, tenants: [] }
        rows.set(record.workflowId, row)
      }
      row.useCount += record.useCount
      if (!Number.isSafeInteger(row.useCount)) throw new Error('模板累计次数超过可表示范围')
      row.firstUsedAt = Math.min(row.firstUsedAt ?? record.firstUsedAt, record.firstUsedAt)
      row.lastUsedAt = Math.max(row.lastUsedAt ?? record.lastUsedAt, record.lastUsedAt)
      const existing = row.tenants.find(item => item.user === status.user)
      if (existing === undefined) row.tenants.push({ user: status.user, displayName: status.displayName,
        useCount: record.useCount, firstUsedAt: record.firstUsedAt, lastUsedAt: record.lastUsedAt })
      else {
        existing.useCount += record.useCount
        existing.firstUsedAt = Math.min(existing.firstUsedAt, record.firstUsedAt)
        existing.lastUsedAt = Math.max(existing.lastUsedAt, record.lastUsedAt)
      }
    }
  }
  report.templates = [...rows.values()].sort((a, b) => b.useCount - a.useCount || a.workflowId.localeCompare(b.workflowId))
  for (const row of report.templates) {
    row.creator = Object.hasOwn(creators, row.workflowId) ? creators[row.workflowId]! : ''
    row.tenantCount = row.tenants.length
    row.tenants.sort((a, b) => b.useCount - a.useCount || a.user.localeCompare(b.user))
  }
  return report
}
