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

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, join, relative, sep } from 'node:path'
import yaml from 'js-yaml'
import { isSessionPrincipalId } from './users.ts'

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

/** Marker beside the homes. Login names cannot start with `.`, so this is not itself a home. */
function failedHomeDeleteMarker(tenantRoot: string, name: string): string {
  return join(tenantRoot, `.home-delete-failed-${name}`)
}

/** Stays after a successful delete. Only the admin API removes it, and only when the home is gone. */
function deletedLoginMarker(tenantRoot: string, name: string): string {
  return join(tenantRoot, `.login-deleted-${name}`)
}

/**
 * Ownership stamp inside a home. One line, the account's `sessionPrincipalId`.
 * It is not a new identity and it is never put on an HTTP response.
 *
 * A home with no stamp was created before stamps existed. When no pending-delete
 * marker is present, the current users.yaml row for that login name claims it
 * once, and the stamp is written before the backend is launched. A stamp that
 * does not match the current row, an unreadable stamp, or a pending marker
 * refuses the claim. Leftover bytes stay on disk; this does not read credentials.
 */
const HOME_OWNER_FILE = '.gateway-home-owner'

function homeOwnerFile(home: string): string {
  return join(home, HOME_OWNER_FILE)
}

type HomeOwner = 'missing' | 'invalid' | string

export function readHomeOwner(home: string): HomeOwner {
  const file = homeOwnerFile(home)
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return 'missing'
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 80) return 'invalid'
    const text = readFileSync(file, 'utf8').trim()
    return isSessionPrincipalId(text) ? text : 'invalid'
  } catch {
    return 'invalid'
  }
}

// A metering scan is read-only. Never adopt an unstamped directory or clear a tombstone.
export function hasPendingHomeRemoval(tenantRoot: string, name: string): boolean {
  return existsSync(failedHomeDeleteMarker(tenantRoot, name)) || loginWasDeleted(tenantRoot, name)
}

/** Write the generation that may launch this home. A mismatch is left untouched. */
export function bindUnstampedHome(home: string, principal: string | undefined): void {
  if (principal === undefined || !existsSync(home)) return
  if (readHomeOwner(home) !== 'missing') return
  const temporary = join(home, `.gateway-home-owner.${randomBytes(4).toString('hex')}.tmp`)
  writeFileSync(temporary, `${principal}\n`, { mode: 0o600 })
  renameSync(temporary, homeOwnerFile(home))
}

/**
 * Refuse to launch when this login name's home is a leftover from another generation.
 * A missing home is fine. A legacy home with no stamp is claimed for `principal`.
 * @param tenantRoot - directory that holds every tenant home.
 * @param name - login name.
 * @param principal - current `sessionPrincipalId`, when the row has one.
 */
export function assertTenantHomeClaim(tenantRoot: string, name: string, principal: string | undefined): void {
  if (homeDeleteBlocked(tenantRoot, name)) {
    throw new Error(`gateway: refusing to start ${name}: the previous home could not be deleted`)
  }
  // A directory that shows up after the login was deleted is not a legacy home.
  if (loginWasDeleted(tenantRoot, name)) {
    throw new Error(`gateway: refusing to start ${name}: the login was deleted`)
  }
  const home = join(tenantRoot, name)
  if (!existsSync(home)) return
  const owner = readHomeOwner(home)
  if (owner === 'missing') {
    if (principal !== undefined) bindUnstampedHome(home, principal)
    return
  }
  if (owner !== principal) {
    throw new Error(`gateway: refusing to start ${name}: home is not owned by the current account`)
  }
}

/**
 * Remember that `name`'s home survived a delete. `provisionTenantHome` keeps an
 * existing directory, so a recreated row would otherwise be started on it.
 * @param tenantRoot - directory that holds every tenant home.
 * @param name - login name whose home delete failed.
 */
export function markHomeDeleteFailed(tenantRoot: string, name: string): void {
  mkdirSync(tenantRoot, { recursive: true })
  writeFileSync(failedHomeDeleteMarker(tenantRoot, name), '', { mode: 0o600 })
}

/** Drop the failed-delete marker after the home is actually gone. */
export function clearHomeDeleteFailed(tenantRoot: string, name: string): void {
  rmSync(failedHomeDeleteMarker(tenantRoot, name), { force: true })
}

/** Remember that this login was deleted, even when its directory is later removed. */
export function markLoginDeleted(tenantRoot: string, name: string): void {
  mkdirSync(tenantRoot, { recursive: true })
  writeFileSync(deletedLoginMarker(tenantRoot, name), '', { mode: 0o600 })
}

/** Drop the deleted-login record. Used when deletion is rolled back and the row is still there. */
export function clearLoginDeleted(tenantRoot: string, name: string): void {
  rmSync(deletedLoginMarker(tenantRoot, name), { force: true })
}

/** Whether this login was deleted and has not been recreated through the admin API. */
export function loginWasDeleted(tenantRoot: string, name: string): boolean {
  return existsSync(deletedLoginMarker(tenantRoot, name))
}

/**
 * Remove the deleted-login record once the admin API is recreating the name
 * and the home is not on disk. A directory that is present, or appears during
 * the removal, keeps the record.
 * @param tenantRoot - directory that holds every tenant home.
 * @param name - login name.
 * @returns false when the record had to stay because a home is present.
 */
export function releaseDeletedLogin(tenantRoot: string, name: string): boolean {
  const marker = deletedLoginMarker(tenantRoot, name)
  if (!existsSync(marker)) return true
  const home = join(tenantRoot, name)
  if (existsSync(home)) return false
  try {
    rmSync(marker, { force: true })
  } catch {
    return false
  }
  if (!existsSync(home)) return !existsSync(marker)
  try { markLoginDeleted(tenantRoot, name) } catch { /* the home is back; start stays refused */ }
  return false
}

/**
 * Whether a backend must not be started for this login name.
 * A marker whose home is already gone is cleared and does not block.
 * Clearing the marker is part of the proof: if that removal fails, the name stays blocked.
 * @param tenantRoot - directory that holds every tenant home.
 * @param name - login name.
 * @returns true while the previous home is still on disk, or the marker cannot be cleared.
 */
export function homeDeleteBlocked(tenantRoot: string, name: string): boolean {
  const marker = failedHomeDeleteMarker(tenantRoot, name)
  if (!existsSync(marker)) return false
  if (!existsSync(join(tenantRoot, name))) {
    try {
      rmSync(marker, { force: true })
    } catch {
      return true
    }
    return existsSync(marker)
  }
  return true
}
