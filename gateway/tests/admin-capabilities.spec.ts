/**
 * Tests for capability reconciliation across releases.
 *
 * The property under test: 「全部可用」 on a quota axis is an omitted `allow`
 * key, and the harness reads an omitted key as "every value the runtime
 * declares". Reconciliation must not turn that into a frozen list, or the role
 * silently stops receiving values a later catalog adds, and a catalog that runs
 * ahead of the live runtime writes values the runtime then refuses to load.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { capabilityReviewChanges, reconcileCapabilities } from '../src/admin-capabilities.ts'
import {
  consoleRoleBases, loadConsoleState, resolveEntitlementSources, saveConsoleState, writeRoleEntitlements,
  type EntitlementCatalog,
} from '../src/admin-entitlements.ts'
import type { GatewayConfig } from '../src/config.ts'
import { resolveRolePatches } from '../src/supervisor.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function catalogOf(models: string[], extra: EntitlementCatalog['keys'] = []): EntitlementCatalog {
  return {
    keys: [
      {
        key: 'image2.model', group: 'media', groupName: 'Media', groupNameZh: '媒体', module: 'image2',
        moduleName: 'Image workbench', moduleNameZh: '图片工作台', axisName: 'Models', axisNameZh: '可用模型',
        valueKind: 'string', values: models,
      },
      {
        key: 'image2.hdSize', group: 'media', groupName: 'Media', groupNameZh: '媒体', module: 'image2',
        moduleName: 'Image workbench', moduleNameZh: '图片工作台', axisName: 'HD sizes', axisNameZh: '清晰度',
        valueKind: 'string', values: ['1K', '2K', '4K'],
      },
      ...extra,
    ],
  }
}

/** A deployment whose roles are `admin` and `member`, neither restricting any axis by hand. */
function deployment(initial: EntitlementCatalog): GatewayConfig {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-cap-'))
  roots.push(root)
  mkdirSync(join(root, 'roles'), { recursive: true })
  mkdirSync(join(root, 'generated'), { recursive: true })
  const catalogFile = join(root, 'entitlement-catalog.json')
  writeFileSync(catalogFile, JSON.stringify(initial))
  const shared = join(root, 'shared.cordis.patch.yml')
  writeFileSync(shared, [
    '- id: entitlement-policy',
    "  name: '@deepseek-ai/dsh-entitlement-policy'",
    '  config:',
    '    resetTimezone: Asia/Shanghai',
    '',
  ].join('\n'))
  const member = join(root, 'roles', 'member.cordis.patch.yml')
  writeFileSync(member, '[]\n')
  const admin = join(root, 'roles', 'admin.cordis.patch.yml')
  writeFileSync(admin, '[]\n')
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, 'users:\n  - name: ann\n    password: x\n    role: admin\n  - name: bob\n    password: x\n    role: member\n')
  return {
    usersFile,
    entitlementCatalogFile: catalogFile,
    featureCatalogFile: join(root, 'absent-features.yaml'),
    consoleStateFile: join(root, 'console-state.yaml'),
    auditFile: join(root, 'audit.jsonl'),
    consoleOverlayDir: join(root, 'generated'),
    patches: [shared],
    rolePatches: { admin: [admin], member: [member] },
    defaultRole: 'member',
    adminRoles: ['admin'],
  } as GatewayConfig
}

function publishCatalog(config: GatewayConfig, catalog: EntitlementCatalog): void {
  writeFileSync(config.entitlementCatalogFile, JSON.stringify(catalog))
}

/** What the console shows, and the runtime applies, for one role. */
function effectiveOf(config: GatewayConfig, role: string): ReturnType<typeof resolveEntitlementSources>['effective'] {
  const bases = consoleRoleBases(loadConsoleState(config))
  const patches = [...config.patches, ...resolveRolePatches(config, `role:${role}`, role, bases)]
  return resolveEntitlementSources(config, patches).effective
}

const ALL_AVAILABLE = { allow: {}, dailyLimits: {}, resetTimezone: 'Asia/Shanghai' }

describe('reviewing a release default', () => {
  it('reports and preserves the picks deployment default for both roles', () => {
    const config = deployment(catalogOf(['gpt-image-2.5']))
    writeFileSync(config.featureCatalogFile, 'features:\n  - id: luopan-picks\n    kind: service\n    name: AI 选品\n    defaultOn: false\n    rows: [luopan-picks-access]\n')
    const reviewedCapabilities = { features: {}, entitlements: {} }
    saveConsoleState(config, { roles: [
      { name: 'admin', isProtected: true, reviewedCapabilities },
      { name: 'member', isProtected: true, reviewedCapabilities },
    ] })
    reconcileCapabilities(config)
    const roles = loadConsoleState(config).roles
    expect(roles.find(role => role.name === 'admin')?.features?.['luopan-picks']).toBe(false)
    const member = roles.find(role => role.name === 'member')!
    expect(member.features?.['luopan-picks']).toBe(false)
    const features = { features: [{ id: 'luopan-picks', name: 'AI 选品', kind: 'service' as const, description: '', defaultOn: false, rows: ['luopan-picks-access'] }] }
    expect(capabilityReviewChanges(member, features, catalogOf(['gpt-image-2.5']), false, {}))
      .toContainEqual(expect.objectContaining({ kind: 'feature-added', key: 'luopan-picks', defaultOn: false }))
    expect(capabilityReviewChanges({ ...member, reviewedCapabilities }, features, catalogOf(['gpt-image-2.5']), true, {}))
      .toContainEqual(expect.objectContaining({ kind: 'feature-added', key: 'luopan-picks', defaultOn: false }))
  })

  it('marks a new value on an unrestricted axis as available, and withholds it from a restricted non-admin role', () => {
    const catalog = catalogOf(['gpt-image-2.5', 'gpt-image-2.6'])
    const role = {
      name: 'member',
      isProtected: true,
      reviewedCapabilities: {
        features: {},
        entitlements: {
          'image2.model': ['gpt-image-2.5'],
          'image2.hdSize': ['1K', '2K', '4K'],
        },
      },
    }
    const open = capabilityReviewChanges(role, { features: [] }, catalog, false, {})
    expect(open).toEqual([
      expect.objectContaining({ kind: 'value-added', key: 'image2.model', value: 'gpt-image-2.6', defaultOn: true, unrestricted: true }),
    ])
    const held = capabilityReviewChanges(role, { features: [] }, catalog, false, { 'image2.model': ['gpt-image-2.5'] })
    expect(held).toEqual([
      expect.objectContaining({ kind: 'value-added', value: 'gpt-image-2.6', defaultOn: false }),
    ])
    expect(held[0]).not.toHaveProperty('unrestricted')
    const granted = capabilityReviewChanges(role, { features: [] }, catalog, true, { 'image2.model': ['gpt-image-2.5'] })
    expect(granted[0]).toMatchObject({ defaultOn: true })
    expect(granted[0]).not.toHaveProperty('unrestricted')
  })
})

describe('saving 全部可用', () => {
  it('writes no allow key for the axis, which the console and the runtime both read as unrestricted', () => {
    const config = deployment(catalogOf(['gpt-image-2.5', 'gpt-image-2.6']))
    writeRoleEntitlements(config, 'ann', 'member', ALL_AVAILABLE)
    expect(effectiveOf(config, 'member').allow).toEqual({})
  })
})

describe('reconciling a role that is unrestricted on an axis', () => {
  it('keeps the axis unrestricted instead of freezing it to the values known today', () => {
    const config = deployment(catalogOf(['gpt-image-2.5', 'gpt-image-2.6']))
    writeRoleEntitlements(config, 'ann', 'member', ALL_AVAILABLE)
    reconcileCapabilities(config)
    expect(effectiveOf(config, 'member').allow).toEqual({})
  })

  it('lets values a later catalog adds reach the role, as the runtime would', () => {
    const config = deployment(catalogOf(['gpt-image-2.5', 'gpt-image-2.6']))
    writeRoleEntitlements(config, 'ann', 'member', ALL_AVAILABLE)
    reconcileCapabilities(config)
    publishCatalog(config, catalogOf(['gpt-image-2.5', 'gpt-image-2.6', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']))
    reconcileCapabilities(config)
    expect(effectiveOf(config, 'member').allow['image2.model']).toBeUndefined()
  })

  it('never writes a value into the overlay that only the catalog knows', () => {
    // A catalog that runs ahead of the live runtime must not reach the overlay
    // through an unrestricted role: the runtime refuses an allow list naming a
    // value it does not declare, which empties every axis of the module.
    const config = deployment(catalogOf(['gpt-image-2.5']))
    writeRoleEntitlements(config, 'ann', 'member', ALL_AVAILABLE)
    publishCatalog(config, catalogOf(['gpt-image-2.5', 'gpt-image-2.6-sunburst']))
    reconcileCapabilities(config)
    const allow = effectiveOf(config, 'member').allow
    expect(JSON.stringify(allow)).not.toContain('gpt-image-2.6-sunburst')
  })
})

describe('reconciling a role that chose explicit values', () => {
  it('keeps the grant, withholds values added later, and drops values the catalog retired', () => {
    const config = deployment(catalogOf(['gpt-image-2.5', 'gpt-image-2.6']))
    writeRoleEntitlements(config, 'ann', 'member', {
      allow: { 'image2.model': ['gpt-image-2.5', 'gpt-image-2.6'] },
      dailyLimits: {},
      resetTimezone: 'Asia/Shanghai',
    })
    reconcileCapabilities(config)
    publishCatalog(config, catalogOf(['gpt-image-2.5', 'gpt-image-2.6-sunburst']))
    reconcileCapabilities(config)
    expect(effectiveOf(config, 'member').allow['image2.model']).toEqual(['gpt-image-2.5'])
  })

  it('keeps an explicit empty list as a denial', () => {
    const config = deployment(catalogOf(['gpt-image-2.5']))
    writeRoleEntitlements(config, 'ann', 'member', {
      allow: { 'image2.hdSize': [] }, dailyLimits: {}, resetTimezone: 'Asia/Shanghai',
    })
    reconcileCapabilities(config)
    expect(effectiveOf(config, 'member').allow['image2.hdSize']).toEqual([])
  })
})

describe('reconciling a catalog axis no review has seen', () => {
  const extra: EntitlementCatalog['keys'] = [{
    key: 'image2.variants', group: 'media', groupName: 'Media', groupNameZh: '媒体', module: 'image2',
    moduleName: 'Image workbench', moduleNameZh: '图片工作台', axisName: 'Variant counts', axisNameZh: '出图张数',
    valueKind: 'number', values: [1, 2],
  }]

  it('grants the new axis to administrators only, while other roles wait for review', () => {
    const config = deployment(catalogOf(['gpt-image-2.5']))
    writeRoleEntitlements(config, 'ann', 'member', ALL_AVAILABLE)
    reconcileCapabilities(config)
    publishCatalog(config, catalogOf(['gpt-image-2.5'], extra))
    reconcileCapabilities(config)
    expect(effectiveOf(config, 'member').allow['image2.variants']).toEqual([])
    expect(effectiveOf(config, 'member').allow['image2.model']).toBeUndefined()
    expect(effectiveOf(config, 'admin').allow['image2.variants']).toEqual([1, 2])
  })
})
