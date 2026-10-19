import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { withConsoleAdmin } from '../src/admin-principal.ts'
import { readProductTemplateNames, setProductShelfName, setProductTemplateName } from '../src/product-template-names.ts'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

async function setup(): Promise<GatewayConfig> {
  const root = await mkdtemp(join(tmpdir(), 'baoluo-template-names-'))
  roots.push(root)
  const file = join(root, 'config.yaml')
  await writeFile(file, '{}\n')
  const cfg = loadGatewayConfig(file)
  cfg.usersFile = join(root, 'users.yaml')
  cfg.auditFile = join(root, 'audit.jsonl')
  cfg.publishedDir = join(root, 'published')
  cfg.productTemplatesDir = join(root, 'templates')
  await writeFile(cfg.usersFile, 'users:\n  - name: alice\n    role: member\n')
  const bundles = [
    ['scarf-v1', 'acme', 1, 'scarf', 1, '围巾款', undefined],
    ['cap-v1', 'acme', 1, 'cap', 0, '旧帽', undefined],
    ['cap-v2', 'acme', 1, 'cap', 0, '帽子款', 'cap-v1'],
    ['street-v1', 'acme', 1, 'cap', 0, '街头', undefined],
    ['shared-v1', 'universal', 2, 'scarf', 1, '通用围巾', undefined],
  ] as const
  for (const [id, brand, brandOrder, category, categoryOrder, name, replaces] of bundles) {
    const dir = join(cfg.productTemplatesDir, id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'template.json'), JSON.stringify({ version: id, replaces, detail: {
      name: { zh: name, en: id }, order: id === 'street-v1' ? 5 : 0, taxonomy: {
        brand: { id: brand, zh: brand === 'acme' ? '甲' : '通用', en: brand, order: brandOrder },
        category: { id: category, zh: category === 'cap' ? '棒球帽' : '围巾', en: category, order: categoryOrder },
      },
    } }))
  }
  return cfg
}

const asAdmin = <T>(work: () => Promise<T>): Promise<T> => withConsoleAdmin('operator', work)
const published = async (cfg: GatewayConfig): Promise<unknown> =>
  JSON.parse(await readFile(join(cfg.publishedDir, 'product-template-names.json'), 'utf8'))

it('lists shelves in picker order without replaced bundles', async () => {
  const cfg = await setup()
  const report = await asAdmin(() => readProductTemplateNames(cfg, 'operator'))
  expect(report.shelves.map(shelf => [shelf.key, shelf.original, shelf.templates.map(row => row.workflowId)])).toEqual([
    ['acme/cap', '甲-棒球帽', ['cap-v2', 'street-v1']],
    ['acme/scarf', '甲-围巾', ['scarf-v1']],
    ['universal/scarf', '通用-围巾', ['shared-v1']],
  ])
})

it('publishes, restores, and audits template and shelf names', async () => {
  const cfg = await setup()
  await asAdmin(() => setProductTemplateName(cfg, 'operator', 'cap-v2', '  年轻人群 25-40 '))
  await asAdmin(() => setProductShelfName(cfg, 'operator', 'acme', 'cap', '型麦-IT棒球帽'))
  expect(await published(cfg)).toEqual({ version: 1,
    templates: { 'cap-v2': { zh: '年轻人群 25-40' } }, shelves: { 'acme/cap': { zh: '型麦-IT棒球帽' } } })
  const report = await asAdmin(() => readProductTemplateNames(cfg, 'operator'))
  expect(report.shelves[0]).toMatchObject({ name: '型麦-IT棒球帽', templates: [{ workflowId: 'cap-v2', name: '年轻人群 25-40' }, { name: null }] })
  expect(report.shelves[1]).toMatchObject({ name: null })

  await asAdmin(() => setProductTemplateName(cfg, 'operator', 'cap-v2', null))
  await asAdmin(() => setProductShelfName(cfg, 'operator', 'acme', 'cap', '甲-棒球帽'))
  expect(await published(cfg)).toEqual({ version: 1, templates: {}, shelves: {} })
  const audit = await readFile(cfg.auditFile, 'utf8')
  expect(audit.match(/content\.template-name/g)).toHaveLength(2)
  expect(audit.match(/content\.shelf-name/g)).toHaveLength(2)
})

it('rejects unknown targets, invalid names, and non-administrators', async () => {
  const cfg = await setup()
  await expect(asAdmin(() => setProductTemplateName(cfg, 'operator', 'cap-v1', '旧'))).rejects.toThrow('模板不存在')
  await expect(asAdmin(() => setProductShelfName(cfg, 'operator', 'universal', 'cap', 'x'))).rejects.toThrow('模板组不存在')
  await expect(asAdmin(() => setProductTemplateName(cfg, 'operator', 'cap-v2', '   '))).rejects.toThrow('不能为空')
  await expect(asAdmin(() => setProductTemplateName(cfg, 'operator', 'cap-v2', 'x'.repeat(41)))).rejects.toThrow('40')
  await expect(asAdmin(() => setProductTemplateName(cfg, 'operator', 'cap-v2', 'a\nb'))).rejects.toThrow('控制字符')
  await expect(asAdmin(() => setProductTemplateName(cfg, 'operator', 'cap-v2', 3))).rejects.toThrow('字符串')
  await expect(setProductTemplateName(cfg, 'alice', 'cap-v2', '名字')).rejects.toThrow()
  await expect(readProductTemplateNames(cfg, 'alice')).rejects.toThrow()
})

it('refuses a published document of another version', async () => {
  const cfg = await setup()
  await mkdir(cfg.publishedDir, { recursive: true })
  await writeFile(join(cfg.publishedDir, 'product-template-names.json'), '{"version":2}')
  await expect(asAdmin(() => readProductTemplateNames(cfg, 'operator'))).rejects.toThrow('版本')
})
