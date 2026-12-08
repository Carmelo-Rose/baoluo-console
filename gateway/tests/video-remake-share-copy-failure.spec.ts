import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, link: async () => { throw Object.assign(new Error('unsupported'), { code: 'EINVAL' }) } }
})
vi.mock('node:child_process', () => ({
  execFile: (_file: string, _args: string[], _options: object, callback: (error: Error) => void) => {
    callback(new Error('move failed'))
  },
}))

import { publishWorkPackage } from '../src/video-remake-jalen.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it.skipIf(process.platform !== 'win32')('does not report a failed exclusive move as a published file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'remake-share-'))
  const privateRoot = mkdtempSync(join(tmpdir(), 'remake-private-'))
  roots.push(root, privateRoot)
  const source = join(privateRoot, 'source')
  writeFileSync(source, 'abc')
  const id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
  const input = { id, mode: 'product' as const, notes: '', submittedAt: '2026-12-05T00:00:00Z',
    files: [{ role: 'source' as const, name: 'a.mp4', size: 3, mediaType: 'video/mp4' }],
    root, privateRoot, tenantFolder: 'tenant', inputPath: () => source, check: () => {} }
  await expect(publishWorkPackage(input)).rejects.toThrow('move failed')
  expect(existsSync(join(root, 'tenant', id + '-source-1.mp4'))).toBe(false)
  expect(existsSync(join(root, 'tenant', id + '-request.json'))).toBe(false)
})

it.skipIf(process.platform === 'win32')('fails without writing a target when the share cannot link files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'remake-share-'))
  const privateRoot = mkdtempSync(join(tmpdir(), 'remake-private-'))
  roots.push(root, privateRoot)
  const source = join(privateRoot, 'source')
  writeFileSync(source, 'abc')
  const id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4'
  const input = { id, mode: 'product' as const, notes: '', submittedAt: '2026-12-05T00:00:00Z',
    files: [{ role: 'source' as const, name: 'a.mp4', size: 3, mediaType: 'video/mp4' }],
    root, privateRoot, tenantFolder: 'tenant', inputPath: () => source, check: () => {} }
  await expect(publishWorkPackage(input)).rejects.toThrow('exclusive publication')
  expect(existsSync(join(root, 'tenant', id + '-source-1.mp4'))).toBe(false)
  expect(existsSync(join(root, 'tenant', id + '-request.json'))).toBe(false)
})
