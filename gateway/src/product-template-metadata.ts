/** Administrator-owned template attribution; independent of executable template bundles and tenant counters. */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { GatewayConfig } from './config.ts'

export const validTemplateId = (value: string): boolean => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) && !value.includes('..')
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const validCreator = (value: unknown): value is string => typeof value === 'string' && value.length <= 100 && !/[\u0000-\u001f\u007f]/u.test(value)

/** Store beside the deployment's existing console state, outside immutable releases. */
export function productTemplateMetadataFile(config: GatewayConfig): string {
  return join(dirname(config.consoleSettingsFile), 'product-template-metadata.json')
}

export function readTemplateCreators(config: GatewayConfig): Record<string, string> {
  let content: string
  try { content = readFileSync(productTemplateMetadataFile(config), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error }
  const parsed: unknown = JSON.parse(content)
  if (!record(parsed) || parsed.version !== 1 || !record(parsed.creators)
    || Object.entries(parsed.creators).some(([id, creator]) => !validTemplateId(id) || !validCreator(creator))) {
    throw new Error('模板创建者文件格式无效，未覆盖原文件')
  }
  return Object.fromEntries(Object.entries(parsed.creators)) as Record<string, string>
}

/** Preserve other templates and atomically publish a text edit; an empty name clears attribution. */
export function setTemplateCreator(config: GatewayConfig, workflowId: string, creator: unknown): string {
  if (!validTemplateId(workflowId)) throw new Error('模板标识无效')
  if (!validCreator(creator)) throw new Error('模板创建者须为不超过 100 字符的单行文本')
  const creators = readTemplateCreators(config), name = creator.trim()
  if (name === '') delete creators[workflowId]
  else creators[workflowId] = name
  const file = productTemplateMetadataFile(config)
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`
  writeFileSync(temporary, JSON.stringify({ version: 1, creators }, null, 2) + '\n', { mode: 0o600 })
  renameSync(temporary, file)
  return name
}
