/** Date routing and published working files for an operator's daily remake session. */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream, realpath as callbackRealpath } from 'node:fs'
import { copyFile, link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, sep, win32 } from 'node:path'
import { promisify } from 'node:util'

// The native promises realpath fails on the production mapped drive; the callback API resolves it and links correctly.
export const realpath = promisify(callbackRealpath)

export const VIDEO_REMAKE_OPERATOR_EVENT_PATH = '/api/internal/video-remake/operator-events'
const DAILY_PATH = /^\/video-remake\/daily\/(\d{4}-\d{2}-\d{2})$/

export function videoRemakeDailyDate(path: string): string | undefined {
  const date = DAILY_PATH.exec(path)?.[1]
  if (date === undefined) return undefined
  const time = new Date(date + 'T00:00:00Z')
  return !Number.isNaN(time.getTime()) && time.toISOString().startsWith(date + 'T') ? date : undefined
}

export function videoRemakeDailyPath(date: string): string { return '/video-remake/daily/' + date }

/** Calendar day in the Gateway service's local zone, frozen with acceptance. */
export function videoRemakeLocalDate(instant: Date): string {
  const day = (n: number): string => String(n).padStart(2, '0')
  return String(instant.getFullYear()).padStart(4, '0') + '-' + day(instant.getMonth() + 1) + '-' + day(instant.getDate())
}

export function windowsDriveDirectory(value: string): string | undefined {
  if (!/^[a-z]:[\\/]/i.test(value) || value.length > 512 || /[\x00-\x1f<>:"|?*]/u.test(value.slice(2))
    || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(value)) return undefined
  const normalized = win32.normalize(value)
  return normalized.length > 3 ? normalized.replace(/\\$/u, '') : undefined
}

function within(parent: string, child: string): boolean {
  const delta = relative(parent, child)
  return delta === '' || (!isAbsolute(delta) && delta !== '..' && !delta.startsWith('..' + sep))
}

export function overlappingRoots(a: string, b: string): boolean { return within(a, b) || within(b, a) }

export interface WorkMaterial {
  role: 'source' | 'product' | 'person'
  name: string
  size: number
  mediaType: string
}

export interface WorkRepair {
  rootJobId: string
  baseJobId: string
  baseVersion: number
  feedback: string
}

interface WorkFile {
  role: WorkMaterial['role']
  path: string
  originalName: string
  size: number
  mediaType: string
  purpose?: 'previous-delivery'
}

interface WorkInput {
  batchId?: string
  batchSize?: number | null
  batchIndex?: number | null
  itemNotes?: string
  id: string
  mode: 'product' | 'person' | 'both'
  notes: string
  submittedAt: string
  files: WorkMaterial[]
  root: string
  privateRoot: string
  inputPath: (index: number) => string
  check: () => void
  tenantFolder?: string
  revision?: number
  repair?: WorkRepair
  previousDeliveryIndex?: number
}

function absent(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function exists(path: string) {
  try { return await lstat(path) } catch (error) {
    if (absent(error)) return undefined
    throw error
  }
}

async function checkFiles(path: string, files: WorkFile[], manifest: string): Promise<void> {
  const info = await lstat(join(path, 'request.json'))
  if (!info.isFile() || info.size !== Buffer.byteLength(manifest)
    || await readFile(join(path, 'request.json'), 'utf8') !== manifest) throw new Error('video remake manifest differs')
  for (const file of files) {
    const asset = await lstat(join(path, file.path))
    if (!asset.isFile() || asset.size !== file.size) throw new Error('video remake work package is incomplete')
  }
}

function workManifest(input: WorkInput, files: WorkFile[]): object {
  return { version: 1, jobId: input.id, mode: input.mode, notes: input.notes, submittedAt: input.submittedAt, files,
    ...(input.batchId ? { batchId: input.batchId, batchSize: input.batchSize, batchIndex: input.batchIndex, itemNotes: input.itemNotes } : {}),
    ...(input.repair === undefined ? {} : { repair: input.repair,
      previousDelivery: input.previousDeliveryIndex === undefined ? undefined : {
        index: input.previousDeliveryIndex,
        fileName: files[input.previousDeliveryIndex]?.originalName,
        path: files[input.previousDeliveryIndex]?.path,
      } }) }
}

/** Publish a complete package atomically. A retry validates and reuses the same package. */
export async function publishWorkPackage(input: WorkInput): Promise<void> {
  const root = await realpath(input.root)
  if (overlappingRoots(await realpath(input.privateRoot), root) || !(await lstat(root)).isDirectory()) {
    throw new Error('invalid video remake work root')
  }
  if (input.tenantFolder !== undefined) {
    await publishTenantWork(input, root, input.tenantFolder)
    return
  }
  const serial = { source: 0, product: 0, person: 0 }
  const files = input.files.map(({ role, name, size, mediaType }, index): WorkFile => ({
    role, path: role + '-' + (++serial[role]) + extname(name).toLowerCase(), originalName: name, size, mediaType,
    ...(index === input.previousDeliveryIndex ? { purpose: 'previous-delivery' as const } : {}),
  }))
  const manifest = JSON.stringify(workManifest(input, files), null, 2) + '\n'
  const target = join(root, input.id)
  const existing = await exists(target)
  if (existing !== undefined) {
    if (!existing.isDirectory()) throw new Error('video remake work package path is occupied')
    await checkFiles(target, files, manifest)
    return
  }
  const temporary = await mkdtemp(join(root, '.' + input.id + '-'))
  try {
    for (const [index, file] of files.entries()) {
      input.check()
      const source = input.inputPath(index)
      const stat = await lstat(source)
      if (!stat.isFile() || stat.size !== file.size) throw new Error('video remake input no longer matches')
      await copyFile(source, join(temporary, file.path), constants.COPYFILE_EXCL)
    }
    await writeFile(join(temporary, 'request.json'), manifest, { flag: 'wx' })
    await checkFiles(temporary, files, manifest)
    input.check()
    try { await rename(temporary, target) } catch (error) {
      const winner = await exists(target)
      if (winner?.isDirectory() !== true) throw error
      await checkFiles(target, files, manifest)
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/** Relative parts shared by the service path and the operator's mapped drive. */
export function workDirectoryParts(id: string, tenantFolder: string | null, revision: number | null): string[] {
  if (tenantFolder === null) return [id]
  return revision === null ? [tenantFolder] : [tenantFolder, id + '-r' + revision]
}

async function tenantWorkDirectory(root: string, id: string, folder: string, revision: number | undefined,
  create: boolean): Promise<string | undefined> {
  let current = root
  for (const part of workDirectoryParts(id, folder, revision ?? null)) {
    current = join(current, part)
    if (create) await mkdir(current, { recursive: true })
    const info = await exists(current)
    if (info === undefined) return undefined
    if (!info.isDirectory() || !within(root, await realpath(current))) throw new Error('invalid tenant work directory')
  }
  return current
}

async function publishTenantWork(input: WorkInput, root: string, folder: string): Promise<void> {
  const target = await tenantWorkDirectory(root, input.id, folder, input.revision, true)
  if (target === undefined) throw new Error('video remake work directory unavailable')
  const serial = { source: 0, product: 0, person: 0 }
  const files = input.files.map(({ role, name, size, mediaType }, index): WorkFile => ({
    role, path: input.id + '-' + role + '-' + (++serial[role]) + extname(name).toLowerCase(), originalName: name, size, mediaType,
    ...(index === input.previousDeliveryIndex ? { purpose: 'previous-delivery' as const } : {}),
  }))
  const manifest = JSON.stringify(workManifest(input, files), null, 2) + '\n'
  const manifestPath = join(target, input.id + '-request.json')
  const previous = await exists(manifestPath)
  if (previous !== undefined && (!previous.isFile() || await readFile(manifestPath, 'utf8') !== manifest)) {
    throw new Error('video remake manifest differs')
  }
  const temporary = await mkdtemp(join(target, '.' + input.id + '-'))
  try {
    for (const [index, file] of files.entries()) {
      input.check()
      const dest = join(target, file.path)
      const existing = await exists(dest)
      const source = input.inputPath(index)
      const stat = await lstat(source)
      if (!stat.isFile() || stat.size !== file.size) throw new Error('video remake input no longer matches')
      if (existing !== undefined) {
        if (!existing.isFile() || existing.size !== file.size || await fileDigest(dest) !== await fileDigest(source)) {
          throw new Error('video remake work file differs')
        }
        continue
      }
      const staged = join(temporary, file.path)
      await copyFile(source, staged, constants.COPYFILE_EXCL)
      input.check()
      await publishExclusive(staged, dest)
    }
    if (previous === undefined) {
      const stagedManifest = join(temporary, 'request.json')
      await writeFile(stagedManifest, manifest, { flag: 'wx' })
      input.check()
      await publishExclusive(stagedManifest, manifestPath)
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Remove only unchanged tenant work copies belonging to a delivered job. */
export async function cleanTenantWork(input: WorkInput): Promise<void> {
  if (input.tenantFolder === undefined) return
  const root = await realpath(input.root)
  if (overlappingRoots(await realpath(input.privateRoot), root) || !(await lstat(root)).isDirectory()) {
    throw new Error('invalid video remake work root')
  }
  const target = await tenantWorkDirectory(root, input.id, input.tenantFolder, input.revision, false)
  if (target === undefined) return
  const serial = { source: 0, product: 0, person: 0 }
  for (const [index, file] of input.files.entries()) {
    const name = input.id + '-' + file.role + '-' + (++serial[file.role]) + extname(file.name).toLowerCase()
    const path = join(target, name)
    const existing = await exists(path)
    if (existing === undefined) continue
    const source = input.inputPath(index)
    const original = await lstat(source)
    if (!existing.isFile() || !original.isFile() || existing.size !== file.size || original.size !== file.size
      || await fileDigest(path) !== await fileDigest(source)) throw new Error('video remake work file differs; cleanup stopped')
    input.check()
    await rm(path)
  }
}

async function publishExclusive(source: string, destination: string): Promise<void> {
  try {
    await link(source, destination)
    return
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || !['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes(String(error.code))) throw error
  }
  if (process.platform !== 'win32') throw new Error('video remake share does not support exclusive publication')
  const staged = await open(source, 'r+')
  try { await staged.sync() } finally { await staged.close() }
  const digest = await fileDigest(source)
  const move = '[System.IO.File]::Move($env:VIDEO_REMAKE_MOVE_SOURCE, $env:VIDEO_REMAKE_MOVE_DESTINATION)'
  const encoded = Buffer.from(move, 'utf16le').toString('base64')
  try {
    await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      env: { ...process.env, VIDEO_REMAKE_MOVE_SOURCE: source, VIDEO_REMAKE_MOVE_DESTINATION: destination },
    })
  } catch (error) {
    const existing = await exists(destination)
    if (existing?.isFile() !== true || await fileDigest(destination) !== digest) throw error
  }
}
