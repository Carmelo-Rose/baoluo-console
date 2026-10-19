/**
 * Console-owned display names for product templates and template shelves.
 *
 * Bundles stay untouched: their template.json is hash-pinned and renaming
 * inside it would invalidate paid recovery images. The Console instead
 * publishes `product-template-names.json` (published-documents.ts), which each
 * tenant's product-pipeline applies to the Chinese picker labels when it lists
 * templates. A shelf is one `brand.id/category.id` pair, matching the picker's
 * grouping, so renaming one shelf never relabels another shelf of the same brand.
 */

import { appendAudit } from './admin-audit.ts'
import { assertAdmin } from './admin-authorization.ts'
import type { GatewayConfig } from './config.ts'
import { type CatalogTemplate, productTemplatesRoot, readProductTemplateCatalog } from './product-template-catalog.ts'
import { readPublished, writePublished } from './published-documents.ts'

/** Published document name; the tenant overlay names the same file. */
export const PRODUCT_TEMPLATE_NAMES_DOCUMENT = 'product-template-names'

/** Upper bound on one display name, in UTF-16 code units. */
const MAX_NAME_LENGTH = 40

/** One Chinese display-name override. */
interface NameOverride { zh: string }

/** Version 1 of the published document; tenants reject any other version. */
export interface ProductTemplateNames {
  version: 1
  /** Workflow id → template display name. */
  templates: Record<string, NameOverride>
  /** `brandId/categoryId` → shelf heading. */
  shelves: Record<string, NameOverride>
}

/** One template row of the Console page. */
export interface TemplateNameRow { workflowId: string; original: string; name: string | null }

/** One shelf of the Console page, in picker order. */
export interface ShelfNameRow {
  key: string; brandId: string; categoryId: string; original: string; name: string | null; templates: TemplateNameRow[]
}

/** `GET /product-template-names` response. */
export interface ProductTemplateNamesReport { catalogError?: string; shelves: ShelfNameRow[] }

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function overrides(value: unknown): Record<string, NameOverride> {
  if (!object(value)) throw new Error('模板名称文件格式无效')
  const result: Record<string, NameOverride> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!object(entry) || typeof entry.zh !== 'string' || entry.zh.trim() === '') throw new Error('模板名称文件格式无效')
    result[key] = { zh: entry.zh }
  }
  return result
}

/**
 * Read the published names.
 * @param config - resolved deployment settings.
 * @returns the stored overrides; empty when nothing was published yet.
 * @throws when the file exists but is not a version-1 document.
 */
export function loadProductTemplateNames(config: GatewayConfig): ProductTemplateNames {
  const raw = readPublished(config, PRODUCT_TEMPLATE_NAMES_DOCUMENT)
  if (raw === undefined) return { version: 1, templates: {}, shelves: {} }
  if (!object(raw) || raw.version !== 1) throw new Error('模板名称文件格式或版本无效')
  return { version: 1, templates: overrides(raw.templates), shelves: overrides(raw.shelves) }
}

/**
 * Shelf key shared with the tenant reader.
 * @param brandId - bundle `detail.taxonomy.brand.id`.
 * @param categoryId - bundle `detail.taxonomy.category.id`.
 * @returns `brandId/categoryId`.
 */
export function shelfKey(brandId: string, categoryId: string): string {
  return `${brandId}/${categoryId}`
}

function shelfOriginal(template: CatalogTemplate): string {
  return `${template.brand.zh}-${template.category.zh}`
}

/**
 * Catalog shelves and templates with their original and overridden names.
 * @param config - resolved deployment settings.
 * @param actor - authenticated Console administrator.
 * @returns rows in picker order, or an explicit catalog error with no rows.
 */
export async function readProductTemplateNames(config: GatewayConfig, actor: string): Promise<ProductTemplateNamesReport> {
  assertAdmin(config, actor)
  const names = loadProductTemplateNames(config)
  let catalog: CatalogTemplate[]
  try {
    catalog = await readProductTemplateCatalog(productTemplatesRoot(config))
  } catch {
    return { catalogError: '模板目录无法读取或格式无效；请检查 harness.productTemplatesDir 配置', shelves: [] }
  }
  const shelves = new Map<string, ShelfNameRow>()
  for (const template of catalog) {
    const key = shelfKey(template.brand.id, template.category.id)
    let shelf = shelves.get(key)
    if (shelf === undefined) {
      shelf = { key, brandId: template.brand.id, categoryId: template.category.id,
        original: shelfOriginal(template), name: names.shelves[key]?.zh ?? null, templates: [] }
      shelves.set(key, shelf)
    }
    shelf.templates.push({ workflowId: template.workflowId, original: template.name, name: names.templates[template.workflowId]?.zh ?? null })
  }
  return { shelves: [...shelves.values()] }
}

/** Validate a requested name: null or a name equal to the original clears the override. */
function requestedName(value: unknown, original: string): string | null {
  if (value === null) return null
  if (typeof value !== 'string') throw new Error('名称必须是字符串或 null')
  const name = value.trim()
  if (name === '') throw new Error('名称不能为空；恢复默认请使用“恢复默认”')
  if (name.length > MAX_NAME_LENGTH) throw new Error(`名称不能超过 ${String(MAX_NAME_LENGTH)} 个字`)
  if (/\p{Cc}/u.test(name)) throw new Error('名称不能包含控制字符')
  return name === original ? null : name
}

function store(table: Record<string, NameOverride>, key: string, name: string | null): void {
  if (name === null) delete table[key]
  else table[key] = { zh: name }
}

/**
 * Set or clear one template's display name.
 * @param config - resolved deployment settings.
 * @param actor - authenticated Console administrator.
 * @param workflowId - a picker-visible template.
 * @param value - the new name, or null to restore the bundle name.
 */
export async function setProductTemplateName(config: GatewayConfig, actor: string, workflowId: string, value: unknown): Promise<void> {
  assertAdmin(config, actor)
  const template = (await readProductTemplateCatalog(productTemplatesRoot(config))).find(item => item.workflowId === workflowId)
  if (template === undefined) throw new Error('模板不存在或未在选择器中展示')
  const name = requestedName(value, template.name)
  const names = loadProductTemplateNames(config)
  store(names.templates, workflowId, name)
  writePublished(config, PRODUCT_TEMPLATE_NAMES_DOCUMENT, names)
  appendAudit(config, { actor, action: 'content.template-name', target: workflowId,
    summary: name === null ? `template name restored to ${template.name}` : `template name set to ${name}` })
}

/**
 * Set or clear one shelf's heading.
 * @param config - resolved deployment settings.
 * @param actor - authenticated Console administrator.
 * @param brandId - shelf brand id.
 * @param categoryId - shelf category id.
 * @param value - the new heading, or null to restore `品牌-品类`.
 */
export async function setProductShelfName(config: GatewayConfig, actor: string, brandId: string, categoryId: string, value: unknown): Promise<void> {
  assertAdmin(config, actor)
  const template = (await readProductTemplateCatalog(productTemplatesRoot(config)))
    .find(item => item.brand.id === brandId && item.category.id === categoryId)
  if (template === undefined) throw new Error('模板组不存在')
  const key = shelfKey(brandId, categoryId)
  const name = requestedName(value, shelfOriginal(template))
  const names = loadProductTemplateNames(config)
  store(names.shelves, key, name)
  writePublished(config, PRODUCT_TEMPLATE_NAMES_DOCUMENT, names)
  appendAudit(config, { actor, action: 'content.shelf-name', target: key,
    summary: name === null ? `shelf name restored to ${shelfOriginal(template)}` : `shelf name set to ${name}` })
}
