/**
 * First-start tenant provisioning: copy the deployment's template directory
 * into a new tenant's DSH_HOME.
 *
 * The template carries what every tenant should start with — model settings,
 * the profile patch, the company's shared API key reference. It must NOT carry
 * anything that identifies one backend: `.credentials.yaml` `records` hold
 * per-backend secrets such as the browser-session signing key, and a copy
 * would make every tenant share it. Those are dropped here and each backend
 * mints its own on first start; `refs` (shared API keys) are kept.
 *
 * The copy lands in a sibling staging directory and is renamed into place, so
 * a failed copy never leaves a half-populated home that later starts count as
 * already provisioned.
 */

import { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, join, relative, sep } from 'node:path'
import yaml from 'js-yaml'

const CREDENTIALS_FILE = '.credentials.yaml'

/**
 * Top-level entries that are runtime state of a home that has been used, never
 * template content. A template made by copying a real tenant still provisions
 * cleanly instead of handing everybody that person's workspaces.
 */
const RUNTIME_ENTRIES = new Set(['workspaces', 'scratch', 'retired-workspaces', 'sessions', 'gateway-backend.log'])

/** Rewrite a copied credentials file with its per-backend `records` removed. */
function stripRecords(file: string): void {
  if (!existsSync(file)) return
  const parsed: unknown = yaml.load(readFileSync(file, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
  const document = parsed as Record<string, unknown>
  if (!('records' in document)) return
  delete document.records
  writeFileSync(file, yaml.dump(document), { mode: 0o600 })
}

/** What the admin console shows about a candidate template directory. */
export interface TemplateSummary {
  /** Whether the path is an existing directory. */
  readonly exists: boolean
  /** Top-level entries that will be copied, sorted. */
  readonly copied: readonly string[]
  /** Top-level runtime entries that will be skipped, sorted. */
  readonly skipped: readonly string[]
  /** Whether its `.credentials.yaml` carries `records` that the copy drops. */
  readonly dropsRecords: boolean
}

/**
 * Describe a template directory without copying it.
 * @param template - absolute candidate directory.
 * @returns what provisioning from it would copy, skip and strip.
 */
export function describeTemplate(template: string): TemplateSummary {
  let names: string[]
  try {
    if (!statSync(template).isDirectory()) return { exists: false, copied: [], skipped: [], dropsRecords: false }
    names = readdirSync(template).sort()
  } catch {
    return { exists: false, copied: [], skipped: [], dropsRecords: false }
  }
  let dropsRecords = false
  if (names.includes(CREDENTIALS_FILE)) {
    try {
      const parsed: unknown = yaml.load(readFileSync(join(template, CREDENTIALS_FILE), 'utf8'))
      dropsRecords = typeof parsed === 'object' && parsed !== null && 'records' in parsed
    } catch {
      // An unreadable file is reported by provisioning itself, with its path.
    }
  }
  return {
    exists: true,
    copied: names.filter(name => !RUNTIME_ENTRIES.has(name)),
    skipped: names.filter(name => RUNTIME_ENTRIES.has(name)),
    dropsRecords,
  }
}

/**
 * Populate a tenant home from the template when the home does not exist yet.
 * @param template - absolute template directory.
 * @param home - absolute tenant DSH_HOME.
 * @returns whether this call created the home.
 * @throws {Error} when the template is missing or the copy fails; nothing is left behind.
 */
export function provisionTenantHome(template: string, home: string): boolean {
  if (existsSync(home)) return false
  let isDirectory = false
  try {
    isDirectory = statSync(template).isDirectory()
  } catch {
    // Reported below with the configured path.
  }
  if (!isDirectory) throw new Error(`gateway: tenant template ${template} is not a directory; fix tenants.template`)
  const staging = join(home, '..', `.provisioning-${basename(home)}-${randomBytes(4).toString('hex')}`)
  try {
    cpSync(template, staging, {
      recursive: true,
      filter: (source) => {
        const inside = relative(template, source)
        return inside === '' || !RUNTIME_ENTRIES.has(inside.split(sep)[0] ?? '')
      },
    })
    stripRecords(join(staging, CREDENTIALS_FILE))
    renameSync(staging, home)
    return true
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    // Lost a race to another creator: the home exists now, which is the goal.
    if (existsSync(home)) return false
    throw new Error(`gateway: could not provision ${home} from ${template}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Erase a tenant's entire home directory: workspaces, scratch, sessions,
 * credentials, everything it ever wrote. Irreversible, and a no-op when the
 * directory is already gone. Callers must stop that tenant's backend first —
 * a running process still holding files open can make individual entries fail
 * to delete even under `force`.
 * @param home - the tenant's home directory (`tenantRoot/<name>`).
 */
export function deleteTenantHome(home: string): void {
  rmSync(home, { recursive: true, force: true })
}
