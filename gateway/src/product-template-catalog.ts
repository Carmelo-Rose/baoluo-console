/** Read the picker-visible product template catalog from the installed template directory. */
import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { GatewayConfig } from './config.ts'

const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Login names, workflow ids and taxon ids accepted from files and URLs. */
export const validId = (value: string): boolean => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) && !value.includes('..')

/** One picker shelf axis (brand or category) as the bundle declares it. */
export interface CatalogTaxon { id: string; zh: string; order: number }

/** One picker-visible template with the fields Console modules display. */
export interface CatalogTemplate {
  workflowId: string
  /** Bundle `detail.name.zh`, or the workflow id when absent. */
  name: string
  brand: CatalogTaxon
  category: CatalogTaxon
  /** Bundle `detail.order`, used for picker ordering inside a shelf. */
  order: number
}

/**
 * Read one atomically published JSON document with a fixed allocation limit.
 * @param file - absolute path.
 * @returns the parsed JSON value.
 */
export async function readJsonDocument(file: string): Promise<unknown> {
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

function taxon(value: unknown): CatalogTaxon {
  if (!object(value)) return { id: '', zh: '', order: 0 }
  return {
    id: typeof value.id === 'string' ? value.id : '',
    zh: text(value),
    order: typeof value.order === 'number' ? value.order : 0,
  }
}

/**
 * Configured template directory, or the installed product-pipeline package's.
 * @param config - resolved deployment settings.
 * @returns absolute directory path.
 */
export function productTemplatesRoot(config: GatewayConfig): string {
  return config.productTemplatesDir ?? join(config.repoRoot, 'node_modules/@deepseek-ai/dsh-product-pipeline/templates')
}

/**
 * Picker-visible templates in picker order: brand order, category order, template order, workflow id.
 * Unlisted bundles and bundles another bundle `replaces` are excluded, as in the picker.
 * @param root - template directory.
 * @returns the catalog.
 * @throws when the directory or a bundle's template.json is unreadable or inconsistent.
 */
export async function readProductTemplateCatalog(root: string): Promise<CatalogTemplate[]> {
  const templates: CatalogTemplate[] = []
  const replaced = new Set<string>()
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (!validId(entry.name)) throw new Error('模板目录中的模板标识无效')
    const raw = await readJsonDocument(join(root, entry.name, 'template.json'))
    if (!object(raw) || raw.version !== entry.name) throw new Error('模板目录中的版本标识无效')
    if (typeof raw.replaces === 'string') replaced.add(raw.replaces)
    const detail = raw.detail
    if (!object(detail) || detail.listed === false) continue
    const taxonomy = object(detail.taxonomy) ? detail.taxonomy : {}
    templates.push({ workflowId: entry.name, name: text(detail.name) || entry.name,
      brand: taxon(taxonomy.brand), category: taxon(taxonomy.category),
      order: typeof detail.order === 'number' ? detail.order : 0 })
  }
  return templates
    .filter(template => !replaced.has(template.workflowId))
    .sort((a, b) => a.brand.order - b.brand.order || a.category.order - b.category.order
      || a.order - b.order || a.workflowId.localeCompare(b.workflowId))
}
