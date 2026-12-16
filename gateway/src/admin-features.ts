/**
 * The per-role business feature catalog (`gateway/features.yaml`).
 *
 * A feature groups the Loader rows one business capability ships as — its
 * composer chip, its host tool, and any host kernel only it uses. The console
 * switches a feature off for a role by writing `disabled: true` for each of
 * those rows into the role's generated overlay (admin-entitlements.ts), which
 * removes the chip and keeps the tool from ever registering.
 *
 * The catalog is checked against the tenant composition at gateway start
 * ({@link assertFeaturesComposed}): the Loader skips a patch whose row id it
 * cannot find with only a warning, so a misspelled row would leave the
 * feature silently on for a role the console shows as denied.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { loadCordisYaml } from './cordis-yaml.ts'
import type { GatewayConfig } from './config.ts'

/** How a feature presents to a tenant. */
export type FeatureKind =
  /** A composer-row entry in `conversation.input.left`. */
  | 'chip'
  /** A model-facing tool with only a result card. */
  | 'tool'
  /** Background delivery service and its presentation. */
  | 'service'

/** One switchable business feature. */
export interface FeatureEntry {
  /** Stable id, the key of a role's feature map. */
  readonly id: string
  /** How it presents to a tenant. */
  readonly kind: FeatureKind
  /** Label shown in the console. */
  readonly name: string
  /** One sentence on what it does, shown in the console. */
  readonly description: string
  /** An explicit deployment default when it differs from role-based release defaults. */
  readonly defaultOn?: boolean
  /** Loader row ids disabled together when the feature is off. */
  readonly rows: readonly string[]
}

/** The loaded catalog. */
export interface FeatureCatalog {
  /** Features in display order. */
  readonly features: readonly FeatureEntry[]
}

/** A deployment without a catalog file offers no feature switches. */
const EMPTY_CATALOG: FeatureCatalog = Object.freeze({ features: [] })

const FEATURE_ID = /^[a-z0-9-]{1,64}$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read and validate the feature catalog.
 * @param config - resolved deployment settings.
 * @returns the catalog; empty when the file does not exist.
 * @throws when the file exists but is malformed, so a typo fails at load
 *   instead of dropping a feature from the console.
 */
export function loadFeatureCatalog(config: GatewayConfig): FeatureCatalog {
  const file = config.featureCatalogFile
  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_CATALOG
    throw error
  }
  const parsed: unknown = yaml.load(content)
  if (!isRecord(parsed) || !Array.isArray(parsed.features)) {
    throw new Error(`gateway features: ${file} must be a mapping with a "features" list`)
  }
  const features: FeatureEntry[] = []
  const owners = new Map<string, string>()
  for (const [index, raw] of (parsed.features as unknown[]).entries()) {
    const at = `${file} features[${String(index)}]`
    if (!isRecord(raw)) throw new Error(`gateway features: ${at} must be a mapping`)
    const { id, kind, name, description, rows, defaultOn } = raw
    if (typeof id !== 'string' || !FEATURE_ID.test(id)) throw new Error(`gateway features: ${at}.id must match ${FEATURE_ID.source}`)
    if (features.some(feature => feature.id === id)) throw new Error(`gateway features: ${at} repeats the id ${JSON.stringify(id)}`)
    if (kind !== 'chip' && kind !== 'tool' && kind !== 'service') {
      throw new Error(`gateway features: ${at}.kind must be chip, tool, or service`)
    }
    if (typeof name !== 'string' || name === '') throw new Error(`gateway features: ${at}.name must be a non-empty string`)
    if (description !== undefined && typeof description !== 'string') throw new Error(`gateway features: ${at}.description must be a string`)
    if (defaultOn !== undefined && typeof defaultOn !== 'boolean') throw new Error(`gateway features: ${at}.defaultOn must be a boolean`)
    if (!Array.isArray(rows) || rows.length === 0 || rows.some(row => typeof row !== 'string' || row === '')) {
      throw new Error(`gateway features: ${at}.rows must be a non-empty list of Loader row ids`)
    }
    for (const row of rows as string[]) {
      const owner = owners.get(row)
      if (owner !== undefined) throw new Error(`gateway features: row ${JSON.stringify(row)} belongs to both ${owner} and ${id}`)
      owners.set(row, id)
    }
    features.push({ id, kind, name, description: description ?? '', rows: rows as string[], ...(defaultOn === undefined ? {} : { defaultOn }) })
  }
  // Older DSH runtimes can still serve deployments that have not opted into
  // the shared ledger. Do not offer a switch for an unavailable integration.
  return { features: features.filter(feature => feature.id !== 'invoice-tracking' || config.financeRoot !== undefined) }
}

/** Collect every row id one parsed Loader file declares, including inserted and grouped rows. */
function collectRowIds(entries: unknown, into: Set<string>): void {
  if (!Array.isArray(entries)) return
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (typeof entry.id === 'string' && entry.insert === undefined) into.add(entry.id)
    collectRowIds(entry.insert, into)
    if (Array.isArray(entry.config)) collectRowIds(entry.config, into)
  }
}

/**
 * The Loader files a tenant backend composes from, before role layers.
 * @param config - resolved deployment settings.
 * @returns absolute paths, bundle layers first.
 */
export function compositionFiles(config: GatewayConfig): readonly string[] {
  return [
    ...(config.baseCompositionFiles ?? [
      join(config.repoRoot, 'node_modules', '@deepseek-ai', 'dsh-base', 'cordis.patch.yml'),
      join(config.repoRoot, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'cordis.patch.yml'),
    ]),
    ...config.patches,
  ]
}

/**
 * Refuse a catalog naming a row the tenant composition does not contain.
 * @param config - resolved deployment settings.
 * @param catalog - the loaded catalog.
 * @throws naming every unknown row and the feature that lists it.
 */
export function assertFeaturesComposed(config: GatewayConfig, catalog: FeatureCatalog): void {
  const known = new Set<string>()
  for (const file of compositionFiles(config)) {
    collectRowIds(loadCordisYaml(readFileSync(file, 'utf8')), known)
  }
  const missing = catalog.features.flatMap(feature =>
    feature.rows.filter(row => !known.has(row)).map(row => `${feature.id}: ${row}`))
  if (missing.length > 0) {
    throw new Error(`gateway features: ${config.featureCatalogFile} names rows the tenant composition does not contain (${missing.join(', ')}); `
      + 'the Loader would skip them and leave the feature on')
  }
}

/**
 * Interpret a request body's `features` field as a feature map.
 * @param body - the parsed JSON object of the request.
 * @returns feature id to enabled, or undefined when the field is absent or mistyped.
 */
export function toFeatureMap(body: Record<string, unknown>): Record<string, boolean> | undefined {
  const { features } = body
  if (!isRecord(features)) return undefined
  const map: Record<string, boolean> = {}
  for (const [id, enabled] of Object.entries(features)) {
    if (typeof enabled !== 'boolean') return undefined
    map[id] = enabled
  }
  return map
}

/** One `disabled` patch row of a generated overlay. */
export interface FeatureRowPatch {
  /** Loader row id. */
  readonly id: string
  /** Whether the row is off. */
  readonly disabled: boolean
}

/**
 * The patch rows a role's feature map expands to. Both states are written: an
 * explicit `disabled: false` is what lets a role copied from one that denies a
 * feature grant it again, since the base role's generated overlay precedes it.
 * @param catalog - the loaded catalog.
 * @param features - feature id to enabled; ids absent here write nothing.
 * @returns rows in catalog order.
 */
export function featureRowPatches(catalog: FeatureCatalog, features: Readonly<Record<string, boolean>>): FeatureRowPatch[] {
  return catalog.features
    .filter(feature => features[feature.id] !== undefined)
    .flatMap(feature => feature.rows.map(id => ({ id, disabled: features[feature.id] === false })))
}
