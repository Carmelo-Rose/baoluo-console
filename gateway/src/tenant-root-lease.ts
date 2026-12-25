import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { hostname } from 'node:os'
import { acquireWindowsOwnerGuard } from './windows-owner-guard.ts'

function hasStableIdentity(value: BigIntStats): boolean {
  return typeof value.dev === 'bigint' && value.dev > 0n
    && typeof value.ino === 'bigint' && value.ino > 0n
    && typeof value.birthtimeNs === 'bigint' && value.birthtimeNs > 0n
}

function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return hasStableIdentity(a) && hasStableIdentity(b)
    && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
}

/** Exclusively reserve one tenant root until this gateway has stopped its pool. */
export type TenantRootLease = (() => void) & { readonly root: string, assertIdentity(): void }

export function acquireTenantRoot(root: string): TenantRootLease {
  mkdirSync(root, { recursive: true })
  const canonical = realpathSync(root)
  const identity = statSync(canonical, { bigint: true })
  if (!hasStableIdentity(identity)) throw new Error('gateway tenant root filesystem does not expose a stable identity')
  const path = join(canonical, '.gateway-owner.lock')
  if (process.platform === 'win32') {
    // Keep the persistent handle beside the root. Holding a file inside it
    // prevents Windows directory renames and hides identity changes.
    const guard = acquireWindowsOwnerGuard(join(dirname(canonical), `.${basename(canonical)}-gateway-owner.guard`))
    const rootKey = `${hostname()}:${identity.dev}:${identity.ino}:${identity.birthtimeNs}`
    try {
      if (!sameIdentity(statSync(canonical, { bigint: true }), identity) || realpathSync(canonical) !== canonical) {
        throw new Error('gateway root changed while acquiring Windows guard')
      }
      archiveExitedWindowsOwner(path, canonical, identity, rootKey, guard)
      const lease = publishTenantRoot(canonical, identity, path, {
        version: 2, processCreated: guard.created, rootKey,
      })
      let released = false
      const release = (): void => {
        if (released) return
        lease()
        guard.close()
        released = true
      }
      return Object.assign(release, { root: canonical, assertIdentity: lease.assertIdentity })
    } catch (error) {
      guard.close()
      throw error
    }
  }
  return publishTenantRoot(canonical, identity, path)
}

function archiveExitedWindowsOwner(
  path: string, canonical: string, identity: BigIntStats, rootKey: string,
  guard: ReturnType<typeof acquireWindowsOwnerGuard>,
): void {
  let lock: BigIntStats
  try { lock = lstatSync(path, { bigint: true }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const refuse = (): never => { throw new Error(`EEXIST: gateway owner record cannot be recovered safely at ${path}`) }
  if (!lock.isFile() || !hasStableIdentity(lock)) return refuse()
  const contents = readFileSync(path, 'utf8')
  let record: unknown
  try { record = JSON.parse(contents) } catch { return refuse() }
  if (typeof record !== 'object' || record === null) return refuse()
  const row = record as Record<string, unknown>
  if (row.version !== 2 || row.rootKey !== rootKey
    || typeof row.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.id)
    || typeof row.pid !== 'number' || !Number.isInteger(row.pid) || row.pid <= 0 || row.pid > 0xffffffff
    || typeof row.processCreated !== 'string' || !/^[1-9][0-9]{0,19}$/.test(row.processCreated)
    || typeof row.startedAt !== 'string' || !Number.isFinite(Date.parse(row.startedAt))
    || new Date(row.startedAt).toISOString() !== row.startedAt) return refuse()
  if (!guard.hasExited(row.pid, row.processCreated)) return refuse()
  // Recheck the exact record and root after observing the process exit.
  if (!sameIdentity(statSync(canonical, { bigint: true }), identity)
    || realpathSync(canonical) !== canonical
    || !sameIdentity(lstatSync(path, { bigint: true }), lock)
    || readFileSync(path, 'utf8') !== contents) return refuse()
  renameSync(path, join(canonical, `.gateway-owner-${row.id}-${randomUUID()}.archived`))
}

function publishTenantRoot(
  canonical: string, identity: BigIntStats, path: string,
  metadata?: { version: number, processCreated: string, rootKey: string },
): TenantRootLease {
  const id = randomUUID()
  const temporary = join(canonical, `.gateway-owner-${id}.tmp`)
  const contents = JSON.stringify({ id, pid: process.pid, startedAt: new Date().toISOString(), ...metadata })
  const fd = openSync(temporary, 'wx', 0o600)
  let published = false
  let lockIdentity: BigIntStats | undefined
  let createdIdentity: BigIntStats | undefined
  let failure: { error: unknown } | undefined
  try {
    createdIdentity = fstatSync(fd, { bigint: true })
    if (!hasStableIdentity(createdIdentity)) throw new Error('gateway owner record filesystem does not expose a stable identity')
    writeFileSync(fd, contents)
    fsyncSync(fd)
    linkSync(temporary, path)
    published = true
    lockIdentity = statSync(path, { bigint: true })
    if (!sameIdentity(lockIdentity, createdIdentity)) throw new Error('gateway owner record filesystem does not expose the expected stable identity')
  } catch (error) {
    failure = { error }
  }

  let closeFailure: { error: unknown } | undefined
  try { closeSync(fd) } catch (error) { closeFailure = { error } }
  if (closeFailure === undefined && failure !== undefined && published) {
    try {
      // Path-based unlink is not atomic with these checks against external renames.
      const currentRoot = lstatSync(canonical, { bigint: true })
      const current = lstatSync(path, { bigint: true })
      const original = lstatSync(temporary, { bigint: true })
      if (createdIdentity === undefined || !sameIdentity(currentRoot, identity)
        || !sameIdentity(original, createdIdentity) || !sameIdentity(current, createdIdentity)
        || readFileSync(path, 'utf8') !== contents) throw new Error('published owner record cannot be verified')
      unlinkSync(path)
    } catch (cleanupError) {
      failure = { error: new Error(`gateway owner initialization failed; owner record retained for operator verification at ${path}: ${String(failure.error)}; cleanup: ${String(cleanupError)}`) }
    }
  }
  try {
    const currentRoot = lstatSync(canonical, { bigint: true })
    const original = lstatSync(temporary, { bigint: true })
    if (createdIdentity === undefined || !sameIdentity(currentRoot, identity) || !sameIdentity(original, createdIdentity)) {
      throw new Error('temporary owner record cannot be verified')
    }
    unlinkSync(temporary)
  } catch (error) { console.error(`gateway: could not remove temporary owner record at ${temporary}: ${String(error)}`) }

  if (closeFailure !== undefined) {
    const original = failure === undefined ? '' : `; initialization error: ${String(failure.error)}`
    const recovery = published
      ? `; formal owner lock was not removed at ${path}; verify the previous Gateway, all backend process trees, and the owner lock before manual recovery`
      : ''
    throw new Error(`gateway owner descriptor close failed: ${String(closeFailure.error)}${original}${recovery}`)
  }
  if (failure !== undefined) throw failure.error
  if (lockIdentity === undefined) throw new Error('gateway owner record identity was not initialized')
  const assertIdentity = (): void => {
    const current = statSync(canonical, { bigint: true })
    const lock = statSync(path, { bigint: true })
    if (!sameIdentity(current, identity) || !sameIdentity(lock, lockIdentity)
      || realpathSync(canonical) !== canonical) throw new Error('gateway tenant root or ownership record changed')
    const row: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof row !== 'object' || row === null || !('id' in row) || row.id !== id) throw new Error('gateway root ownership changed')
  }
  let released = false
  const release = (): void => {
    if (released) return
    assertIdentity()
    unlinkSync(path)
    released = true
  }
  return Object.assign(release, { root: canonical, assertIdentity })
}
