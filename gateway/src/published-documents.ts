/**
 * Documents the Console publishes for every tenant backend to read.
 *
 * Each document is one JSON file `<publishedDir>/<name>.json`. The gateway is
 * the only writer; tenants receive the directory as `DSH_GATEWAY_PUBLISHED_DIR`
 * and their overlays point the consuming plugin at its file, which the plugin
 * re-reads on use, so a published change needs no tenant restart. Writes go
 * through a rename so a tenant never reads a half-written document, and the
 * directory is part of the admin revision (admin-revision.ts), so concurrent
 * Console edits are rejected by the existing If-Match check.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { GatewayConfig } from './config.ts'

/** Document names are fixed module identifiers, never user input that reaches the filesystem. */
const DOCUMENT_NAME = /^[a-z][a-z0-9-]*$/u

function documentPath(config: GatewayConfig, name: string): string {
  if (!DOCUMENT_NAME.test(name)) throw new Error(`gateway admin: invalid published document name ${JSON.stringify(name)}`)
  return join(config.publishedDir, `${name}.json`)
}

/**
 * Absolute path of one published document, as a tenant overlay would name it.
 * @param config - resolved deployment settings.
 * @param name - module document name, e.g. `product-template-names`.
 * @returns the file path, whether or not it exists yet.
 */
export function publishedDocumentPath(config: GatewayConfig, name: string): string {
  return documentPath(config, name)
}

/**
 * Read one published document.
 * @param config - resolved deployment settings.
 * @param name - module document name.
 * @returns the parsed JSON, or undefined when nothing was published yet.
 * @throws when the file exists but is unreadable or not JSON.
 */
export function readPublished(config: GatewayConfig, name: string): unknown {
  let content: string
  try {
    content = readFileSync(documentPath(config, name), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return JSON.parse(content) as unknown
}

/**
 * Replace one published document, whole, through a rename.
 * @param config - resolved deployment settings.
 * @param name - module document name.
 * @param value - JSON-serializable document.
 */
export function writePublished(config: GatewayConfig, name: string, value: unknown): void {
  const file = documentPath(config, name)
  mkdirSync(config.publishedDir, { recursive: true })
  const staging = `${file}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(staging, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 })
  renameSync(staging, file)
}
