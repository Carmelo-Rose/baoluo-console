import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { cleanTenantWork, publishWorkPackage } from '../src/video-remake-jalen.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('removes only matching job materials and retries safely after a changed file is restored', async () => {
  const root = mkdtempSync(join(tmpdir(), 'remake-work-'))
  const privateRoot = mkdtempSync(join(tmpdir(), 'remake-private-'))
  roots.push(root, privateRoot)
  const id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
  const source = join(privateRoot, 'source')
  writeFileSync(source, 'abc')
  const input = { id, mode: 'product' as const, notes: '', submittedAt: '2026-12-05T00:00:00Z',
    files: [{ role: 'source' as const, name: 'a.mp4', size: 3, mediaType: 'video/mp4' }],
    root, privateRoot, tenantFolder: 'tenant', inputPath: () => source, check: () => {} }
  await publishWorkPackage(input)
  const tenant = join(root, 'tenant')
  const material = join(tenant, id + '-source-1.mp4')
  const other = join(tenant, 'another-job-source-1.mp4')
  writeFileSync(other, 'other')
  writeFileSync(material, 'xyz')
  await expect(cleanTenantWork(input)).rejects.toThrow('cleanup stopped')
  expect(readFileSync(material, 'utf8')).toBe('xyz')
  writeFileSync(material, 'abc')
  await cleanTenantWork(input)
  await cleanTenantWork(input)
  expect(existsSync(material)).toBe(false)
  expect(readFileSync(other, 'utf8')).toBe('other')
  expect(existsSync(join(tenant, id + '-request.json'))).toBe(true)
})
