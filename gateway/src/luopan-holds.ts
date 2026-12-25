import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { isValidUsername } from './users.ts'

const legacyDirectory = (root: string): string => join(dirname(root), `.${basename(root)}-luopan-unconfirmed`)
const comparePath = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path
const exitConfirmation = (): string => process.platform === 'win32' ? 'runner-win32-job-graceful-v1' : 'runner-graceful-exit-v1'
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const FS_RETRY_BUDGET_MS = 1_000
const fsRetryWait = new Int32Array(new SharedArrayBuffer(4))

function pauseSync(ms: number): void {
  Atomics.wait(fsRetryWait, 0, 0, ms)
}

/** Windows readers and scanners can briefly deny replace/delete. Retry only those codes. */
function retryTransientFs<T>(action: () => T): T {
  const deadline = Date.now() + FS_RETRY_BUDGET_MS
  let waitMs = 10
  for (;;) {
    try { return action() }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === undefined || !TRANSIENT_FS_CODES.has(code) || Date.now() >= deadline) throw error
      pauseSync(waitMs)
      waitMs = Math.min(waitMs * 2, 50)
    }
  }
}

function replaceFile(from: string, to: string): void {
  retryTransientFs(() => { renameSync(from, to) })
}

function removeFile(path: string): void {
  retryTransientFs(() => { unlinkSync(path) })
}

/** Resolve aliases without silently abandoning records created beside an old alias. */
export function canonicalTenantRoot(root: string): string {
  const requested = resolve(root)
  mkdirSync(requested, { recursive: true })
  const canonical = realpathSync(requested)
  const old = legacyDirectory(requested), current = legacyDirectory(canonical)
  const oldLocation = join(realpathSync(dirname(old)), basename(old))
  const currentLocation = join(realpathSync(dirname(current)), basename(current))
  if (comparePath(oldLocation) !== comparePath(currentLocation)) {
    for (const suffix of ['', '-stops', '-locks', '-pending', '-stops-pending']) {
      try {
        if (readdirSync(old + suffix).length > 0) throw new Error(`gateway: legacy tenant-root alias records require operator verification: ${old + suffix}`)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  return canonical
}

const directory = (root: string): string => legacyDirectory(canonicalTenantRoot(root))
const marker = (root: string, user: string): string => join(directory(root), `${encodeURIComponent(user)}.json`)
const locks = (root: string): string => `${directory(root)}-locks`
const stops = (root: string): string => `${directory(root)}-stops`
const stopFile = (root: string, user: string): string => join(stops(root), `${encodeURIComponent(user)}.json`)

function locked<T>(root: string, user: string, action: () => T): T {
  mkdirSync(locks(root), { recursive: true })
  const path = join(locks(root), `${encodeURIComponent(user)}.lock`)
  const fd = openSync(path, 'wx')
  try { return action() } finally { closeSync(fd); removeFile(path) }
}

function content(root: string, user: string): { raw: string, version: string, id: string, state?: 'damaged' } {
  const raw = readFileSync(marker(root, user), 'utf8')
  const version = createHash('sha256').update(raw).digest('hex')
  try {
    const lines = raw.split('\n').filter(line => line !== '')
    const row: unknown = JSON.parse(lines[0] ?? '')
    for (const line of lines.slice(1)) JSON.parse(line)
    if (typeof row !== 'object' || row === null || !('id' in row) || typeof row.id !== 'string' || !('user' in row) || row.user !== user) throw new Error('invalid reservation')
    return { raw, version, id: row.id }
  } catch { return { raw, version, id: `damaged-${version}`, state: 'damaged' } }
}

export function readLuopanHolds(root: string): { user: string, version: string, details: string, state?: 'damaged' | 'unreadable' }[] {
  return [...luopanHoldUsers(root)].map(user => {
    try {
      const current = content(root, user)
      return { user, version: current.version, details: current.raw, ...current.state === undefined ? {} : { state: current.state } }
    } catch { return { user, version: '', details: '', state: 'unreadable' as const } }
  })
}

export function beginStopHold(root: string, user: string, pid: number): string {
  return locked(root, user, () => {
    mkdirSync(stops(root), { recursive: true })
    const staging = `${stops(root)}-pending`
    mkdirSync(staging, { recursive: true })
    const id = randomUUID()
    try { lstatSync(stopFile(root, user)); throw new Error('stop reservation already exists') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const temporary = join(staging, `${user}-${id}.tmp`)
    const fd = openSync(temporary, 'wx')
    try { writeFileSync(fd, JSON.stringify({ user, id, pid, startedAt: new Date().toISOString() })); fsyncSync(fd) } finally { closeSync(fd) }
    replaceFile(temporary, stopFile(root, user))
    return id
  })
}

export function updateStopPid(root: string, user: string, id: string, pid: number): void {
  locked(root, user, () => {
    const current = readStopHolds(root).find(row => row.user === user)
    if (current?.id !== id) throw new Error('stop generation changed')
    const staging = `${stops(root)}-pending`
    mkdirSync(staging, { recursive: true })
    const temporary = join(staging, `${user}-${randomUUID()}.tmp`)
    const fd = openSync(temporary, 'wx')
    try { writeFileSync(fd, JSON.stringify({ user, id, pid, startedAt: new Date().toISOString() })); fsyncSync(fd) } finally { closeSync(fd) }
    replaceFile(temporary, stopFile(root, user))
  })
}

// The reservation digest binds the name to this exact PID, generation and
// start timestamp. Persist attachment before the runner may launch tenant code.
export function tenantJobName(version: string): string {
  return 'Global\\BaoluoTenant-' + version
}

export function recordJobAttachment(root: string, user: string, id: string, pid: number, version: string): string {
  return locked(root, user, () => {
    const path = stopFile(root, user)
    const raw = readFileSync(path, 'utf8')
    const row = JSON.parse(raw)
    if (row.user !== user || row.id !== id || row.pid !== pid || pid <= 0 || row.confirmation || row.jobHost ||
        createHash('sha256').update(raw).digest('hex') !== version) throw new Error('reservation changed before Job attachment')
    const contents = JSON.stringify({ ...row, jobHost: hostname(), jobVersion: version })
    const temporary = join(stops(root) + '-pending', randomUUID() + '.tmp')
    const fd = openSync(temporary, 'wx')
    try { writeFileSync(fd, contents); fsyncSync(fd) } finally { closeSync(fd) }
    replaceFile(temporary, path)
    return createHash('sha256').update(contents).digest('hex')
  })
}

export function readStopHolds(root: string): { jobName?: string, user: string, id: string, version: string, pid: number | null, confirmed?: true, jobDrained?: true, state?: 'damaged' }[] {
  let names: string[]
  try { names = readdirSync(stops(root)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return names.filter(name => name.endsWith('.json') && isValidUsername(name.slice(0, -5))).map(name => {
    const user = name.slice(0, -5)
    let raw: string
    try { raw = readFileSync(join(stops(root), name), 'utf8') }
    catch { return { user, id: '', version: '', pid: null, state: 'damaged' as const } }
    const version = createHash('sha256').update(raw).digest('hex')
    try {
      const row: unknown = JSON.parse(raw)
      if (typeof row !== 'object' || row === null || !('user' in row) || row.user !== user || !('id' in row) || typeof row.id !== 'string' || !('pid' in row) || typeof row.pid !== 'number') throw new Error('invalid stop reservation')
      if (process.platform === 'win32' && 'confirmation' in row && row.confirmation === 'win32-job-empty-v1') {
        const { confirmation, observedVersion, ...original } = row as Record<string, unknown>
        if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || !row.id ||
            observedVersion !== createHash('sha256').update(JSON.stringify(original)).digest('hex')) throw new Error('invalid Job receipt')
        return { user, id: row.id, version, pid: row.pid, confirmed: true as const, jobDrained: true as const }
      }
      if (process.platform === 'win32' && !('confirmation' in row) && 'jobVersion' in row && 'jobHost' in row) {
        const { jobHost, jobVersion, ...reservation } = row
        if (jobHost !== hostname() || jobVersion !== createHash('sha256').update(JSON.stringify(reservation)).digest('hex')) {
          throw new Error('invalid Job attachment')
        }
        return { user, id: row.id, version, pid: row.pid, jobName: tenantJobName(String(jobVersion)) }
      }
      return { user, id: row.id, version, pid: row.pid, ...('confirmation' in row && row.confirmation === exitConfirmation() && row.pid > 0 && row.id !== '' ? { confirmed: true as const } : {}) }
    } catch { return { user, id: `damaged-${version}`, version, pid: null, state: 'damaged' as const } }
  })
}

/** Persist the current generation's graceful exit or independently observed empty Windows Job. */
export function confirmStopHold(root: string, user: string, id: string, runnerPid: number, observedVersion?: string): string {
  return locked(root, user, () => {
    const current = readStopHolds(root).find(row => row.user === user)
    if (id === '' || current?.id !== id || current.pid !== runnerPid || runnerPid <= 0 || current.state !== undefined) throw new Error('stop generation changed or is unreadable')
    if (observedVersion !== undefined && current.version !== observedVersion) throw new Error('stop changed since Job attachment')
    const raw = readFileSync(stopFile(root, user), 'utf8')
    if (createHash('sha256').update(raw).digest('hex') !== current.version) throw new Error('stop changed during confirmation')
    const record = JSON.parse(raw) as Record<string, unknown>
    const staging = `${stops(root)}-pending`
    mkdirSync(staging, { recursive: true })
    const temporary = join(staging, `${user}-${randomUUID()}.tmp`)
    const confirmed = JSON.stringify(observedVersion === undefined
      ? { ...record, confirmation: exitConfirmation() }
      : { ...record, confirmation: 'win32-job-empty-v1', observedVersion })
    const fd = openSync(temporary, 'wx')
    try { writeFileSync(fd, confirmed); fsyncSync(fd) } finally { closeSync(fd) }
    replaceFile(temporary, stopFile(root, user))
    return createHash('sha256').update(confirmed).digest('hex')
  })
}

export function endStopHold(root: string, user: string, id: string, audit?: () => void, version?: string, requireNoDelivery = false): void {
  locked(root, user, () => {
    const current = readStopHolds(root).find(row => row.user === user)
    if (id === '' || current?.id !== id || (version !== undefined && current.version !== version)) throw new Error('stop changed or unreadable; refresh before recovery')
    if (requireNoDelivery && hasLuopanHold(root, user)) throw new Error('resolve the luopan reservation first')
    if (audit === undefined) removeFile(stopFile(root, user))
    else {
      const archive = `${stops(root)}-resolved`
      mkdirSync(archive, { recursive: true })
      audit()
      replaceFile(stopFile(root, user), join(archive, `${user}-${randomUUID()}.json`))
    }
  })
}

/** Reserve before sending; an existing or unreadable reservation is never ignored. */
export function beginLuopanHold(home: string, user: string, payload: string, pid: number | undefined, port: number): string {
  const root = dirname(home)
  return locked(root, user, () => {
    mkdirSync(directory(root), { recursive: true })
    const staging = `${directory(root)}-pending`
    mkdirSync(staging, { recursive: true })
    const id = randomUUID()
    try { lstatSync(marker(root, user)); throw new Error('delivery reservation already exists') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const temporary = join(staging, `${user}-${id}.tmp`)
    const fd = openSync(temporary, 'wx')
    try {
      writeFileSync(fd, JSON.stringify({ id, user, startedAt: new Date().toISOString(), pid, port, delivery: JSON.parse(payload) }))
      fsyncSync(fd)
    } finally { closeSync(fd) }
    replaceFile(temporary, marker(root, user))
    return id
  })
}

export function endLuopanHold(home: string, user: string, id: string): void {
  const root = dirname(home)
  locked(root, user, () => {
    if (content(root, user).id !== id) throw new Error('reservation identity changed')
    removeFile(marker(root, user))
  })
}

/** Persist that the response ended; the delivery result may still be unknown. */
export function markLuopanResponse(home: string, user: string, id: string, status: number): void {
  const root = dirname(home)
  locked(root, user, () => {
    if (content(root, user).id !== id) throw new Error('reservation identity changed')
    const fd = openSync(marker(root, user), 'a')
    try {
      writeFileSync(fd, `\n${JSON.stringify({ responseEndedAt: new Date().toISOString(), status })}\n`)
      fsyncSync(fd)
    } finally { closeSync(fd) }
  })
}

/** Archive precisely the version checked by an operator, after durable audit. */
export function recoverLuopanHold(root: string, user: string, version: string, beforeArchive: (details: string) => void): void {
  locked(root, user, () => {
    const current = content(root, user)
    if (current.version !== version) throw new Error('reservation changed; refresh before recovery')
    const archive = `${directory(root)}-resolved`
    mkdirSync(archive, { recursive: true })
    beforeArchive(current.raw)
    replaceFile(marker(root, user), join(archive, `${encodeURIComponent(user)}-${current.id}-${randomUUID()}.json`))
  })
}

export function hasLuopanHold(root: string, user: string): boolean {
  return luopanHoldUsers(root).has(user)
}

export function luopanHoldUsers(root: string): Set<string> {
  let names: string[]
  try { names = readdirSync(directory(root)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set()
    throw error
  }
  return new Set(names.filter(name => name.endsWith('.json')).flatMap(name => {
    let user: string
    try { user = decodeURIComponent(name.slice(0, -5)) } catch { return [] }
    return isValidUsername(user) ? [user] : []
  }))
}
