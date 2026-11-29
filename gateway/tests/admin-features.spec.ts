/**
 * Tests for per-role business feature switches.
 *
 * The property that matters is that a feature the console shows as off is
 * actually off at spawn: every row the catalog names must exist in the tenant
 * composition (a missing row is skipped by the Loader, leaving the feature
 * on), and the generated overlay must disable exactly those rows without
 * disturbing the entitlement row a role's quotas depend on.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadCordisYaml } from '../src/cordis-yaml.ts'
import {
  createRole, consoleRoleBases, loadConsoleState, resolveFeatureStates, syncGeneratedOverlays,
  writeRoleEntitlements, writeRoleFeatures,
} from '../src/admin-entitlements.ts'
import { assertFeaturesComposed, featureRowPatches, loadFeatureCatalog, toFeatureMap } from '../src/admin-features.ts'
import { REPO_ROOT, loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { launchSignature, resolveRolePatches } from '../src/supervisor.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const FEATURES = [
  'features:',
  '  - id: image2',
  '    kind: chip',
  '    name: Image2 出图',
  '    rows: [ui-image2, tool-generate-image]',
  '  - id: generate-video',
  '    kind: tool',
  '    name: 视频生成',
  '    rows: [tool-generate-video]',
  '',
].join('\n')

type Row = { id?: string; disabled?: boolean; config?: unknown }

/** A deployment with a fake repository: two bundle layers, a shared overlay, and two role overlays. */
function deployment(features = FEATURES): GatewayConfig {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-feat-'))
  roots.push(root)
  for (const bundle of ['base', 'web-app']) mkdirSync(join(root, 'node_modules', '@deepseek-ai', 'dsh-' + bundle), { recursive: true })
  writeFileSync(join(root, 'node_modules', '@deepseek-ai', 'dsh-base', 'cordis.patch.yml'), '- insert:\n    - id: tool-generate-image\n      name: x\n')
  writeFileSync(join(root, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'cordis.patch.yml'),
    '- insert:\n    - id: ui-image2\n      name: y\n    - id: tool-generate-video\n      name: z\n')
  mkdirSync(join(root, 'roles'), { recursive: true })
  mkdirSync(join(root, 'generated'), { recursive: true })
  const featureFile = join(root, 'features.yaml')
  writeFileSync(featureFile, features)
  const shared = join(root, 'shared.cordis.patch.yml')
  writeFileSync(shared, [
    '- id: entitlement-policy',
    "  name: '@deepseek-ai/dsh-entitlement-policy'",
    '  config:',
    '    allow:',
    "      image2.model: ['gpt-image-2.5']",
    '',
  ].join('\n'))
  const member = join(root, 'roles', 'member.cordis.patch.yml')
  writeFileSync(member, '# hand-written\n- id: tool-generate-video\n  disabled: true\n')
  const admin = join(root, 'roles', 'admin.cordis.patch.yml')
  writeFileSync(admin, '[]\n')
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, 'users:\n  - name: ann\n    password: x\n    role: admin\n  - name: bob\n    password: x\n    role: member\n')
  const catalogFile = join(root, 'entitlement-catalog.json')
  writeFileSync(catalogFile, JSON.stringify({ keys: [{
    key: 'image2.model', group: 'media', groupName: 'Media', groupNameZh: '媒体', module: 'image2',
    moduleName: 'Image', moduleNameZh: '图片', axisName: 'Models', axisNameZh: '可用模型', valueKind: 'string',
    values: ['gpt-image-2.5', 'gpt-image-2.5-sunburst'],
  }] }))
  return {
    repoRoot: root,
    usersFile,
    featureCatalogFile: featureFile,
    entitlementCatalogFile: catalogFile,
    consoleStateFile: join(root, 'console-state.yaml'),
    auditFile: join(root, 'audit.jsonl'),
    consoleOverlayDir: join(root, 'generated'),
    patches: [shared],
    rolePatches: { admin: [admin], member: [member] },
    defaultRole: 'member',
    adminRoles: ['admin'],
    // No case here reaches these fields; they only complete the config.
    listenHost: '0.0.0.0',
    listenPort: 9090,
    tenantRoot: join(root, 'tenants'),
    tenantTemplate: '',
    tempRoot: '',
    basePort: 31000,
    portSpan: 16,
    startupTimeoutMs: 30_000,
    idleTimeoutMs: 0,
    maxActiveBackends: 8,
    nodeExecutable: process.execPath,
    sessionMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
    loginLinkTtlMs: 3_600_000,
    loginLinksFile: join(root, 'login-links.json'),
    secretFile: join(root, '.secret'),
    consoleSettingsFile: join(root, 'console-settings.yaml'),
    publishedDir: join(root, 'published'),
  } as GatewayConfig
}

function generated(config: GatewayConfig, role: string): Row[] {
  return loadCordisYaml(readFileSync(join(config.consoleOverlayDir, `${role}.cordis.patch.yml`), 'utf8')) as Row[]
}

function stack(config: GatewayConfig, role: string): string[] {
  return [...config.patches, ...resolveRolePatches(config, role, role, consoleRoleBases(loadConsoleState(config)))]
}

describe('loading the feature catalog', () => {
  it('reads features in file order', () => {
    const catalog = loadFeatureCatalog(deployment())
    expect(catalog.features.map(feature => feature.id)).toEqual(['image2', 'generate-video'])
    expect(catalog.features[0]?.rows).toEqual(['ui-image2', 'tool-generate-image'])
  })

  it('accepts background service features for deployments that use service rows', () => {
    const catalog = loadFeatureCatalog(deployment('features:\n  - id: luopan-report\n    kind: service\n    name: 罗盘报告推送\n    rows: [luopan-report, ui-luopan-report]\n'))
    expect(catalog.features[0]).toMatchObject({ kind: 'service', rows: ['luopan-report', 'ui-luopan-report'] })
  })

  it('is empty when the deployment ships no catalog', () => {
    const config = deployment()
    expect(loadFeatureCatalog({ ...config, featureCatalogFile: join(config.repoRoot, 'absent.yaml') })).toEqual({ features: [] })
  })

  it('refuses a row claimed by two features', () => {
    const config = deployment(`${FEATURES}  - id: other\n    kind: tool\n    name: Other\n    rows: [ui-image2]\n`)
    expect(() => loadFeatureCatalog(config)).toThrow(/row "ui-image2" belongs to both image2 and other/u)
  })

  it('refuses an unknown kind and an empty row list', () => {
    expect(() => loadFeatureCatalog(deployment('features:\n  - id: a\n    kind: panel\n    name: A\n    rows: [x]\n'))).toThrow(/kind must be chip, tool, or service/u)
    expect(() => loadFeatureCatalog(deployment('features:\n  - id: a\n    kind: tool\n    name: A\n    rows: []\n'))).toThrow(/rows must be a non-empty list/u)
  })
})

describe('checking the catalog against the tenant composition', () => {
  it('accepts rows inserted by any bundle layer', () => {
    const config = deployment()
    expect(() => { assertFeaturesComposed(config, loadFeatureCatalog(config)) }).not.toThrow()
  })

  it('refuses a row the Loader would skip, naming it', () => {
    const config = deployment('features:\n  - id: a\n    kind: tool\n    name: A\n    rows: [tool-missing]\n')
    expect(() => { assertFeaturesComposed(config, loadFeatureCatalog(config)) }).toThrow(/a: tool-missing/u)
  })

  it('holds for the catalog and composition this repository ships', () => {
    // The real gateway.config.yaml stays out of the repository.
    // The fixture is the base and web composition from the 2026-10-31 DSH runtime,
    // plus the inventory reconciliation row added by the 2026-11-05 runtime.
    const shipped = loadGatewayConfig(resolve(REPO_ROOT, 'gateway.config.example.yaml'))
    shipped.baseCompositionFiles = ['tests/fixtures/base.cordis.patch.yml', 'tests/fixtures/web.cordis.patch.yml']
    const catalog = loadFeatureCatalog(shipped)
    expect(catalog.features.length).toBeGreaterThan(0)
    expect(catalog.features.find(feature => feature.id === 'product-compliance')?.rows)
      .toEqual(['ui-product-compliance', 'tool-product-compliance', 'product-compliance'])
    expect(catalog.features.find(feature => feature.id === 'script-cut')?.rows)
      .toEqual(['script-cut', 'ui-script-cut'])
    expect(catalog.features.find(feature => feature.id === 'inventory-reconciliation')?.rows)
      .toEqual(['ui-inventory-reconciliation'])
    expect(catalog.features.find(feature => feature.id === 'luopan-picks'))
      .toMatchObject({ rows: ['luopan-picks-access'], defaultOn: false })
    expect(() => { assertFeaturesComposed(shipped, catalog) }).not.toThrow()
  })
})

describe('writing a role\'s feature switches', () => {
  it('controls picks independently of report delivery and allows a copied role to grant it', () => {
    const config = deployment()
    config.featureCatalogFile = resolve(REPO_ROOT, 'features.yaml')
    config.patches = [resolve(REPO_ROOT, 'tenant.cordis.patch.yml')]
    const catalog = loadFeatureCatalog(config)
    const before = resolveFeatureStates(config, stack(config, 'member'), catalog)
    expect(before['luopan-picks']?.enabled).toBe(false)
    expect(before['luopan-report']?.enabled).toBe(true)

    writeRoleFeatures(config, 'ann', 'member', { 'luopan-report': true, 'luopan-picks': false })
    createRole(config, 'ann', 'designer', 'member')
    expect(resolveFeatureStates(config, stack(config, 'designer'), catalog)['luopan-picks']?.enabled).toBe(false)
    writeRoleFeatures(config, 'ann', 'designer', { 'luopan-report': true, 'luopan-picks': true })
    expect(generated(config, 'designer')).toEqual([
      { id: 'luopan-report', disabled: false },
      { id: 'ui-luopan-report', disabled: false },
      { id: 'luopan-picks-access', disabled: false },
    ])
    const enabled = resolveFeatureStates(config, stack(config, 'designer'), catalog)
    expect(enabled['luopan-picks']?.enabled).toBe(true)
    expect(enabled['luopan-report']?.enabled).toBe(true)

    writeRoleFeatures(config, 'ann', 'designer', { 'luopan-report': false, 'luopan-picks': true })
    const reportsOff = resolveFeatureStates(config, stack(config, 'designer'), catalog)
    expect(reportsOff['luopan-picks']?.enabled).toBe(true)
    expect(reportsOff['luopan-report']?.enabled).toBe(false)
  })

  it('disables every row of a switched-off feature and writes no entitlement row', () => {
    const config = deployment()
    writeRoleFeatures(config, 'ann', 'member', { 'image2': false, 'generate-video': true })
    expect(generated(config, 'member')).toEqual([
      { id: 'ui-image2', disabled: true },
      { id: 'tool-generate-image', disabled: true },
      { id: 'tool-generate-video', disabled: false },
    ])
  })

  it('keeps the entitlement row a role already had', () => {
    const config = deployment()
    writeRoleEntitlements(config, 'ann', 'member', { allow: { 'image2.model': ['gpt-image-2.5'] }, dailyLimits: {} })
    writeRoleFeatures(config, 'ann', 'member', { image2: false })
    const rows = generated(config, 'member')
    expect(rows[0]?.id).toBe('entitlement-policy')
    expect(rows.slice(1)).toEqual([{ id: 'ui-image2', disabled: true }, { id: 'tool-generate-image', disabled: true }])
    writeRoleEntitlements(config, 'ann', 'member', { allow: {}, dailyLimits: {} })
    expect(generated(config, 'member')).toHaveLength(3)
  })

  it('refuses a feature id the catalog does not declare', () => {
    const config = deployment()
    expect(() => writeRoleFeatures(config, 'ann', 'member', { ghost: false })).toThrow(/no feature named "ghost"/u)
  })

  it('reports the hand-written state before the console writes, and the console layer after', () => {
    const config = deployment()
    const catalog = loadFeatureCatalog(config)
    const before = resolveFeatureStates(config, stack(config, 'member'), catalog)
    expect(before.image2).toEqual({ enabled: true, partial: false })
    expect(before['generate-video']?.enabled).toBe(false)
    expect(before['generate-video']?.source?.layer).toBe('role')

    writeRoleFeatures(config, 'ann', 'member', { 'image2': false, 'generate-video': true })
    const after = resolveFeatureStates(config, stack(config, 'member'), catalog)
    expect(after.image2).toMatchObject({ enabled: false, partial: false, source: { layer: 'console' } })
    expect(after['generate-video']).toMatchObject({ enabled: true, source: { layer: 'console' } })
  })

  it('lets a role copied from one that denies a feature grant it again', () => {
    const config = deployment()
    writeRoleFeatures(config, 'ann', 'member', { image2: false })
    createRole(config, 'ann', 'designer', 'member')
    writeRoleFeatures(config, 'ann', 'designer', { image2: true })
    const states = resolveFeatureStates(config, stack(config, 'designer'), loadFeatureCatalog(config))
    expect(states.image2?.enabled).toBe(true)
  })

  it('reaches a row added to the catalog after the role was saved once the gateway resyncs', () => {
    const config = deployment()
    writeRoleFeatures(config, 'ann', 'member', { 'generate-video': false })
    writeFileSync(config.featureCatalogFile, FEATURES.replace('rows: [tool-generate-video]', 'rows: [tool-generate-video, ui-generate-video]'))
    syncGeneratedOverlays(config, loadFeatureCatalog(config))
    expect(generated(config, 'member').map(row => row.id)).toEqual(['tool-generate-video', 'ui-generate-video'])
  })
})

describe('parsing a feature map from a request body', () => {
  it('accepts booleans only', () => {
    expect(toFeatureMap({ features: { image2: false } })).toEqual({ image2: false })
    expect(toFeatureMap({ features: { image2: 'no' } })).toBeUndefined()
    expect(toFeatureMap({ features: [] })).toBeUndefined()
    expect(toFeatureMap({})).toBeUndefined()
  })

  it('expands only the features the map names', () => {
    const catalog = loadFeatureCatalog(deployment())
    expect(featureRowPatches(catalog, { 'generate-video': false })).toEqual([{ id: 'tool-generate-video', disabled: true }])
  })
})

describe('the launch signature', () => {
  it('changes when an overlay the spawn names changes, and only then', () => {
    const config = deployment()
    const overlay = config.rolePatches.member?.[0] ?? ''
    const args = ['bin.ts', 'web', '--patch', overlay, '--port', '4100']
    const env = { DSH_GATEWAY_ADMIN: 'false', DSH_LUOPAN_SCOPE_PREFIXES: '[]' }
    const first = launchSignature(args, env)
    expect(launchSignature(args, env)).toBe(first)
    writeFileSync(overlay, '- id: tool-generate-video\n  disabled: false\n')
    expect(launchSignature(args, env)).not.toBe(first)
    expect(launchSignature(args, { ...env, DSH_GATEWAY_ADMIN: 'true' })).not.toBe(launchSignature(args, env))
  })
})
