import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, link: async () => { throw Object.assign(new Error('unsupported'), { code: 'EINVAL' }) } }
})

import { publishWorkPackage } from '../src/video-remake-jalen.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it.skipIf(process.platform !== 'win32')('publishes and retries on a share that cannot create hard links', async () => {
  const root = mkdtempSync(join(tmpdir(), 'remake-share-'))
  const privateRoot = mkdtempSync(join(tmpdir(), 'remake-private-'))
  roots.push(root, privateRoot)
  const source = join(privateRoot, 'source')
  writeFileSync(source, 'abc')
  const id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
  const input = { id, mode: 'product' as const, notes: '', submittedAt: '2026-12-05T00:00:00Z',
    files: [{ role: 'source' as const, name: 'a.mp4', size: 3, mediaType: 'video/mp4' }],
    root, privateRoot, tenantFolder: '测试', inputPath: () => source, check: () => {} }
  await publishWorkPackage(input)
  await publishWorkPackage(input)
  expect(readFileSync(join(root, '测试', id + '-source-1.mp4'), 'utf8')).toBe('abc')
  expect(JSON.parse(readFileSync(join(root, '测试', id + '-request.json'), 'utf8')).jobId).toBe(id)
})

it.skipIf(process.platform !== 'win32')('publishes exclusively across competing copies and ignores interrupted staging', async () => {
  const root = mkdtempSync(join(tmpdir(), 'remake-share-'))
  const privateRoot = mkdtempSync(join(tmpdir(), 'remake-private-'))
  roots.push(root, privateRoot)
  const id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
  const sourceA = join(privateRoot, 'a')
  const sourceB = join(privateRoot, 'b')
  writeFileSync(sourceA, 'aaa')
  writeFileSync(sourceB, 'bbb')
  const tenant = join(root, 'tenant')
  mkdirSync(tenant)
  const orphan = join(tenant, '.' + id + '-interrupted')
  mkdirSync(orphan)
  writeFileSync(join(orphan, id + '-source-1.mp4'), 'a')
  const input = { id, mode: 'product' as const, notes: '', submittedAt: '2026-12-05T00:00:00Z',
    files: [{ role: 'source' as const, name: 'a.mp4', size: 3, mediaType: 'video/mp4' }],
    root, privateRoot, tenantFolder: 'tenant', inputPath: () => sourceA, check: () => {} }
  const results = await Promise.allSettled([
    publishWorkPackage(input),
    publishWorkPackage({ ...input, inputPath: () => sourceB }),
  ])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
  const file = join(tenant, id + '-source-1.mp4')
  const data = readFileSync(file, 'utf8')
  expect(['aaa', 'bbb']).toContain(data)
  expect(readFileSync(join(orphan, id + '-source-1.mp4'), 'utf8')).toBe('a')
  expect(JSON.parse(readFileSync(join(tenant, id + '-request.json'), 'utf8')).jobId).toBe(id)
  await expect(publishWorkPackage({ ...input, inputPath: () => data === 'aaa' ? sourceB : sourceA }))
    .rejects.toThrow('video remake work file differs')
  expect(readFileSync(file, 'utf8')).toBe(data)
})
