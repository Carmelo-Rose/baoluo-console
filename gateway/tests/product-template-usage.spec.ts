import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { withConsoleAdmin } from '../src/admin-principal.ts'
import { readProductTemplateUsage } from '../src/product-template-usage.ts'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

async function setup(): Promise<GatewayConfig> {
  const root = await mkdtemp(join(tmpdir(), 'baoluo-template-statistics-'))
  roots.push(root)
  const file = join(root, 'config.yaml')
  await writeFile(file, '{}\n')
  const cfg = loadGatewayConfig(file)
  cfg.usersFile = join(root, 'users.yaml')
  cfg.tenantRoot = join(root, 'tenants')
  cfg.productTemplatesDir = join(root, 'templates')
  await writeFile(cfg.usersFile, 'users:\n  - name: alice\n    displayName: 小张\n    role: member\n  - name: bob\n    role: member\n  - name: carol\n    role: member\n')
  for (const [id, replaces] of [['cap-v1', undefined], ['cap-v2', 'cap-v1'], ['future-v1', undefined]]) {
    const dir = join(cfg.productTemplatesDir, id!)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'template.json'), JSON.stringify({ version: id, replaces, detail: {
      name: { zh: id === 'cap-v2' ? '棒球帽模板' : id, en: id }, taxonomy: {
        brand: { zh: '品牌甲' }, category: { zh: '棒球帽' },
      },
    } }))
  }
  return cfg
}

async function usage(cfg: GatewayConfig, user: string, records: unknown[]): Promise<string> {
  const dir = join(cfg.tenantRoot, user, 'storages')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'product_template_usage.json')
  await writeFile(file, JSON.stringify({ unit: { name: 'product_template_usage', version: 1 }, global: null,
    tables: { templates: Object.fromEntries(records.map((record, index) => [String(index), record])) } }))
  return file
}
const count = (workflowId: string, useCount: number, timestamp = 1000) => ({
  workspaceId: 'shared-workbench', workflowId, useCount, firstUsedAt: timestamp, lastUsedAt: timestamp + 1000,
})
const read = (cfg: GatewayConfig, tenant?: string) => withConsoleAdmin('operator', () => readProductTemplateUsage(cfg, 'operator', tenant))

it('aggregates offline tenant homes, merges multiple workspace counters, and includes unused and removed templates', async () => {
  const cfg = await setup()
  const alice = await usage(cfg, 'alice', [count('cap-v2', 3), { ...count('cap-v2', 2, 2000), workspaceId: 'another-workbench' }])
  await usage(cfg, 'bob', [count('cap-v2', 4, 3000), count('removed-v1', 1)])
  const before = await readFile(alice, 'utf8')
  const result = await read(cfg)
  expect(result.templates.map(row => row.workflowId)).toEqual(['cap-v2', 'removed-v1', 'future-v1'])
  expect(result.templates[0]).toMatchObject({ name: '棒球帽模板', useCount: 9, tenantCount: 2, firstUsedAt: 1000, lastUsedAt: 4000 })
  expect(result.templates[0]!.tenants.map(row => [row.user, row.useCount])).toEqual([['alice', 5], ['bob', 4]])
  expect(result.templates[1]).toMatchObject({ available: false, useCount: 1 })
  expect(result.templates[2]).toMatchObject({ available: true, useCount: 0, firstUsedAt: null, lastUsedAt: null })
  expect(result.tenants.find(row => row.user === 'carol')).toMatchObject({ recorded: false })
  expect(await readFile(alice, 'utf8')).toBe(before)
  const bob = await read(cfg, 'bob')
  expect(bob.tenants).toHaveLength(1)
  expect(bob.templates[0]).toMatchObject({ useCount: 4, tenantCount: 1 })
  await expect(read(cfg, '../alice')).rejects.toThrow('租户不存在')
  await expect(readProductTemplateUsage(cfg, 'alice')).rejects.toThrow()
})

it('reports unavailable catalogs and invalid counters explicitly rather than treating them as unused', async () => {
  const cfg = await setup()
  await usage(cfg, 'alice', [count('cap-v2', 2)])
  await usage(cfg, 'bob', [count('cap-v2', -1)])
  await rm(cfg.productTemplatesDir!, { recursive: true, force: true })
  const result = await read(cfg)
  expect(result.catalogError).toContain('模板目录')
  expect(result.templates[0]).toMatchObject({ available: null, useCount: 2, tenantCount: 1 })
  expect(result.tenants.find(row => row.user === 'bob')).toMatchObject({ recorded: false, error: expect.any(String) })
})

it('refuses future storage versions and fractional or overflowing counters', async () => {
  const cfg = await setup()
  const file = await usage(cfg, 'alice', [count('cap-v2', 1.5)])
  expect((await read(cfg)).tenants[0]?.error).toBeTruthy()
  await writeFile(file, JSON.stringify({ unit: { name: 'product_template_usage', version: 2 }, tables: { templates: {} } }))
  expect((await read(cfg)).tenants[0]?.error).toBeTruthy()
  await usage(cfg, 'alice', [count('cap-v2', Number.MAX_SAFE_INTEGER)])
  await usage(cfg, 'bob', [count('cap-v2', 1)])
  await expect(read(cfg)).rejects.toThrow('超过可表示范围')
})

it('reads sibling inspiration counters without failing the page when a tenant file is missing or empty', async () => {
  const cfg = await setup()
  await usage(cfg, 'alice', [count('cap-v2', 2)])
  const alice = join(cfg.tenantRoot, 'alice', 'storages', 'image_inspiration_template_usage.json')
  await writeFile(alice, JSON.stringify({ version: 1, entries: [
    { id: 'studio-soft', origin: 'builtin', name: '柔光棚拍', count: 12, updatedAt: '2026-11-01T08:00:00.000Z' },
    { id: 'saved-night', origin: 'saved', name: '  ', count: 3, updatedAt: '2026-11-02T09:30:00+08:00' },
  ] }))
  const before = await readFile(alice, 'utf8')
  await mkdir(join(cfg.tenantRoot, 'bob', 'storages'), { recursive: true })
  await writeFile(join(cfg.tenantRoot, 'bob', 'storages', 'image_inspiration_template_usage.json'), JSON.stringify({ version: 1, entries: [] }))
  const result = await read(cfg)
  expect(result.templates.find(row => row.workflowId === 'cap-v2')).toMatchObject({ useCount: 2 })
  expect(result.imageInspirations.find(row => row.user === 'alice')?.entries).toEqual([
    { id: 'studio-soft', origin: 'builtin', name: '柔光棚拍', count: 12, updatedAt: '2026-11-01T08:00:00.000Z' },
    { id: 'saved-night', origin: 'saved', name: '', count: 3, updatedAt: '2026-11-02T09:30:00+08:00' },
  ])
  expect(result.imageInspirations.find(row => row.user === 'bob')).toEqual({ user: 'bob', displayName: '', entries: [] })
  expect(result.imageInspirations.find(row => row.user === 'carol')).toEqual({ user: 'carol', displayName: '', entries: [] })
  expect(result.tenants.find(row => row.user === 'carol')).toEqual({ user: 'carol', displayName: '', recorded: false })
  expect(await readFile(alice, 'utf8')).toBe(before)
  await expect(access(join(cfg.tenantRoot, 'carol', 'storages', 'image_inspiration_template_usage.json'))).rejects.toThrow()
  await writeFile(join(cfg.tenantRoot, 'bob', 'storages', 'image_inspiration_template_usage.json'), '{')
  const broken = await read(cfg)
  expect(broken.templates.find(row => row.workflowId === 'cap-v2')).toMatchObject({ useCount: 2 })
  expect(broken.imageInspirations.find(row => row.user === 'alice')?.entries).toHaveLength(2)
  expect(broken.imageInspirations.find(row => row.user === 'bob')).toMatchObject({ entries: [], error: '灵感模板统计文件无法读取或格式无效' })
  expect(broken.tenants.find(row => row.user === 'bob')?.error).toBeUndefined()
})
