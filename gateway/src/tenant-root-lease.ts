import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs'
import { join } from 'node:path'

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
  const id = randomUUID()
  const temporary = join(canonical, `.gateway-owner-${id}.tmp`)
  const contents = JSON.stringify({ id, pid: process.pid, startedAt: new Date().toISOString() })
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
