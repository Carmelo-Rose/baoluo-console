/**
 * Tests for the entitlement layer the admin console owns.
 *
 * Two properties carry the design and are asserted directly rather than
 * inferred: the generated overlay wins over the hand-written one, and the
 * hand-written one is never touched. A console that quietly rewrote
 * `gateway/roles/*.cordis.patch.yml` would destroy the comments that explain
 * why each row narrows what it narrows, and nothing else in the repository
 * would notice.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadCordisYaml } from '../src/cordis-yaml.ts'
import { AdminAuthorizationError } from '../src/admin-authorization.ts'
import {
  consoleRoleBases, createRole, deleteRole, type EntitlementCatalog, type EntitlementDraft,
  listRoles, loadConsoleState, loadEntitlementCatalog, renderRoleOverlay, resolveEntitlementSources,
  saveConsoleState, syncGeneratedOverlays, toEntitlementDraft, validateEntitlements, writeRoleEntitlements, writeRoleFeatures,
} from '../src/admin-entitlements.ts'
import type { GatewayConfig } from '../src/config.ts'
import { resolveRolePatches } from '../src/supervisor.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const CATALOG: EntitlementCatalog = {
  keys: [
    {
      key: 'image2.model',
      group: 'media',
      groupName: 'Media',
      groupNameZh: '媒体',
      module: 'image2',
      moduleName: 'Image workbench',
      moduleNameZh: '图片工作台',
      axisName: 'Models',
      axisNameZh: '可用模型',
      valueKind: 'string',
      values: ['gpt-image-2.5', 'gpt-image-2.5-sunburst'],
    },
    {
      key: 'image2.variants',
      group: 'media',
      groupName: 'Media',
      groupNameZh: '媒体',
      module: 'image2',
      moduleName: 'Image workbench',
      moduleNameZh: '图片工作台',
      axisName: 'Variant counts',
      axisNameZh: '出图张数',
      valueKind: 'number',
      values: [1, 2, 4],
    },
  ],
}

/** A deployment on disk: users.yaml, a catalog, and the three overlay layers. */
function deployment(over: Partial<GatewayConfig> = {}): GatewayConfig {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-ent-'))
  roots.push(root)
  mkdirSync(join(root, 'roles'), { recursive: true })
  mkdirSync(join(root, 'generated'), { recursive: true })

  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, 'users:\n  - name: ann\n    password: x\n    role: admin\n'
    + '  - name: bob\n    password: x\n    role: member\n')

  const catalogFile = join(root, 'entitlement-catalog.json')
  writeFileSync(catalogFile, JSON.stringify(CATALOG))

  const shared = join(root, 'shared.cordis.patch.yml')
  writeFileSync(shared, [
    '- id: entitlement-policy',
    "  name: '@deepseek-ai/dsh-entitlement-policy'",
    '  config:',
    '    resetTimezone: Asia/Shanghai',
    '    allow:',
    "      image2.model: ['gpt-image-2.5', 'gpt-image-2.5-sunburst']",
    "      image2.variants: [1, 2, 4]",
    '',
  ].join('\n'))

  const memberOverlay = join(root, 'roles', 'member.cordis.patch.yml')
  writeFileSync(memberOverlay, [
    '# A load-bearing comment that must survive every console write.',
    '- id: entitlement-policy',
    "  name: '@deepseek-ai/dsh-entitlement-policy'",
    '  config:',
    '    allow:',
    "      image2.model: ['gpt-image-2.5']",
    '',
  ].join('\n'))

  return {
    usersFile,
    entitlementCatalogFile: catalogFile,
    consoleStateFile: join(root, 'console-state.yaml'),
    auditFile: join(root, 'audit.jsonl'),
    consoleOverlayDir: join(root, 'generated'),
    patches: [shared],
    rolePatches: { admin: [join(root, 'roles', 'admin.cordis.patch.yml')], member: [memberOverlay] },
    defaultRole: 'member',
    adminRoles: ['admin'],
    ...over,
  } as GatewayConfig
}

describe('migrating retired Image2 grants on gateway startup', () => {
  it('moves retired grants while keeping existing replacement caps and HD permissions', () => {
    const config = deployment()
    const primary = {
      ...CATALOG.keys[0],
      values: ['gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.5-sunburst', 'gpt-image-2.6', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'],
    }
    const reference = { ...primary, key: 'image2.referenceModel', values: ['gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.6', 'nano-banana-2'] }
    const sizes = { ...primary, key: 'image2.hdSize', values: ['1K', '4K'] }
    writeFileSync(config.entitlementCatalogFile, JSON.stringify({ keys: [primary, reference, sizes] }))
    saveConsoleState(config, { roles: [
      {
        name: 'member', isProtected: true,
        entitlements: {
          resetTimezone: 'Asia/Shanghai',
          allow: {
            'image2.model': ['gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'],
            'image2.referenceModel': ['gpt-image-2', 'nano-banana-2'],
            'image2.hdSize': ['4K'],
          },
          dailyLimits: {
            'image2.model': { 'gpt-image-2': 40, 'gpt-image-2.5': 10, 'gpt-image-2.6-flare': 11, 'gpt-image-2.6-sunburst': 20 },
            'image2.referenceModel': { 'gpt-image-2': 6 },
          },
        },
      },
      {
        name: 'design', base: 'member', isProtected: false,
        entitlements: {
          allow: { 'image2.model': ['gpt-image-2', 'gpt-image-2.6'], 'image2.hdSize': ['4K'] },
          dailyLimits: {},
        },
      },
      {
        name: 'standard', base: 'member', isProtected: false,
        entitlements: {
          allow: { 'image2.model': ['gpt-image-2'], 'image2.hdSize': [] },
          dailyLimits: { 'image2.model': { 'gpt-image-2': 10 } },
        },
      },
    ] })

    syncGeneratedOverlays(config, { features: [] })
    const state = loadConsoleState(config)
    const bases = consoleRoleBases(state)
    const effective = (role: string) =>
      resolveEntitlementSources(config, [...config.patches, ...resolveRolePatches(config, `role:${role}`, role, bases)]).effective
    expect(effective('member')).toEqual({
      resetTimezone: 'Asia/Shanghai',
      allow: {
        'image2.model': ['gpt-image-2.5', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-sunburst'],
        'image2.referenceModel': ['gpt-image-2.5'],
        'image2.hdSize': ['4K'],
      },
      dailyLimits: {
        'image2.model': { 'gpt-image-2.5': 10, 'gpt-image-2.5-sunburst': 40, 'gpt-image-2.6-sunburst': 20 },
        'image2.referenceModel': { 'gpt-image-2.5': 6 },
      },
    })
    expect(effective('design').allow['image2.model']).toEqual(['gpt-image-2.6', 'gpt-image-2.5', 'gpt-image-2.5-sunburst'])
    expect(effective('standard')).toEqual({
      allow: { 'image2.model': ['gpt-image-2.5'], 'image2.hdSize': [] },
      dailyLimits: { 'image2.model': { 'gpt-image-2.5': 10 } },
    })
    expect(state.roles.find(role => role.name === 'member')?.entitlements).toEqual(effective('member'))
    syncGeneratedOverlays(config, { features: [] })
    expect(loadConsoleState(config)).toEqual(state)
  })
})

const DRAFT: EntitlementDraft = {
  allow: { 'image2.model': ['gpt-image-2.5'], 'image2.variants': [1] },
  dailyLimits: { 'image2.model': { 'gpt-image-2.5': 5 } },
  resetTimezone: 'Asia/Shanghai',
}

describe('validating a draft against the catalog', () => {
  it('accepts a draft whose values all come from the vocabulary', () => {
    expect(validateEntitlements(CATALOG, DRAFT)).toEqual([])
  })

  it('refuses an entitlement key no consumer declares', () => {
    const problems = validateEntitlements(CATALOG, { allow: { 'image2.effort': ['low'] }, dailyLimits: {} })
    expect(problems).toHaveLength(1)
    expect(problems[0]?.message).toMatch(/no consumer declares/u)
  })

  it('refuses a value outside the vocabulary, naming the legal ones', () => {
    const problems = validateEntitlements(CATALOG, { allow: { 'image2.model': ['nano-banana-3'] }, dailyLimits: {} })
    expect(problems[0]?.message).toMatch(/gpt-image-2\.5, gpt-image-2\.5-sunburst/u)
  })

  it('refuses a fractional or negative daily limit', () => {
    const problems = validateEntitlements(CATALOG, {
      allow: {},
      dailyLimits: { 'image2.model': { 'gpt-image-2.5': 1.5, 'gpt-image-2.5-sunburst': -1 } },
    })
    expect(problems).toHaveLength(2)
    expect(problems.every(problem => /whole number of units/u.test(problem.message))).toBe(true)
  })

  it('refuses a daily limit keyed by a value outside the vocabulary', () => {
    const problems = validateEntitlements(CATALOG, { allow: {}, dailyLimits: { 'image2.model': { bogus: 1 } } })
    expect(problems.some(problem => problem.path === 'dailyLimits.image2.model.bogus')).toBe(true)
  })

  it('refuses a reset timezone this runtime does not know', () => {
    const problems = validateEntitlements(CATALOG, { allow: {}, dailyLimits: {}, resetTimezone: 'Mars/Olympus' })
    expect(problems[0]?.path).toBe('resetTimezone')
  })

  it('accepts numeric vocabularies compared as strings, the way YAML keys arrive', () => {
    expect(validateEntitlements(CATALOG, { allow: { 'image2.variants': [2] }, dailyLimits: { 'image2.variants': { 4: 3 } } }))
      .toEqual([])
  })

  it('accepts a number axis submitted as a string, the way an HTML dataset hands one back', () => {
    // A browser checkbox's `data-allow` value is always a string, even for a
    // number-typed axis. Refusing it here would make the console reject its
    // own form; the value must instead be recognized as the number it names.
    expect(validateEntitlements(CATALOG, { allow: { 'image2.variants': ['2'] }, dailyLimits: {} })).toEqual([])
  })

  it('refuses a string on a number axis that names no real value', () => {
    const problems = validateEntitlements(CATALOG, { allow: { 'image2.variants': ['3'] }, dailyLimits: {} })
    expect(problems[0]?.message).toMatch(/is not one of 1, 2, 4/u)
  })

  it('collects every problem in one pass instead of stopping at the first', () => {
    const problems = validateEntitlements(CATALOG, {
      allow: { 'image2.model': ['nope'] },
      dailyLimits: { 'image2.model': { 'gpt-image-2.5': -1 } },
      resetTimezone: 'Nowhere/Here',
    })
    expect(problems.length).toBeGreaterThanOrEqual(3)
  })
})

describe('interpreting a submitted request body', () => {
  // The route hands these checks a `Record<string, unknown>` straight from
  // `JSON.parse`, so every arm below is a body a caller can actually send.
  it('accepts the draft the console submits, and keeps a number vocabulary numeric', () => {
    expect(toEntitlementDraft({
      allow: { 'image2.model': ['gpt-image-2.5'], 'image2.variants': [2] },
      dailyLimits: { 'image2.model': { 'gpt-image-2.5': 5 } },
    })).toEqual({
      allow: { 'image2.model': ['gpt-image-2.5'], 'image2.variants': [2] },
      dailyLimits: { 'image2.model': { 'gpt-image-2.5': 5 } },
    })
  })

  it('keeps a submitted timezone', () => {
    expect(toEntitlementDraft({ allow: {}, dailyLimits: {}, resetTimezone: 'Asia/Shanghai' }))
      .toEqual({ resetTimezone: 'Asia/Shanghai', allow: {}, dailyLimits: {} })
  })

  it('refuses a timezone that is not a string', () => {
    expect(toEntitlementDraft({ allow: {}, dailyLimits: {}, resetTimezone: 480 })).toBeUndefined()
    expect(toEntitlementDraft({ allow: {}, dailyLimits: {}, resetTimezone: {} })).toBeUndefined()
  })

  it('refuses an allow that is absent, null, an array, or a scalar', () => {
    for (const allow of [undefined, null, ['image2.model'], 'image2.model', 1]) {
      expect(toEntitlementDraft({ allow, dailyLimits: {} })).toBeUndefined()
    }
  })

  it('refuses an allow entry that is not a list', () => {
    expect(toEntitlementDraft({ allow: { 'image2.model': 'gpt-image-2.5' }, dailyLimits: {} })).toBeUndefined()
    expect(toEntitlementDraft({ allow: { 'image2.model': { 0: 'gpt-image-2.5' } }, dailyLimits: {} })).toBeUndefined()
  })

  it('refuses an allow value that is neither a string nor a number', () => {
    expect(toEntitlementDraft({ allow: { 'image2.model': [null] }, dailyLimits: {} })).toBeUndefined()
    expect(toEntitlementDraft({ allow: { 'image2.model': [['gpt-image-2.5']] }, dailyLimits: {} })).toBeUndefined()
    expect(toEntitlementDraft({ allow: { 'image2.model': [true] }, dailyLimits: {} })).toBeUndefined()
  })

  it('refuses a dailyLimits that is absent, null, an array, or a scalar', () => {
    for (const dailyLimits of [undefined, null, ['image2.model'], 'image2.model', 1]) {
      expect(toEntitlementDraft({ allow: {}, dailyLimits })).toBeUndefined()
    }
  })

  it('refuses a dailyLimits entry that is not a mapping', () => {
    expect(toEntitlementDraft({ allow: {}, dailyLimits: { 'image2.model': 5 } })).toBeUndefined()
    expect(toEntitlementDraft({ allow: {}, dailyLimits: { 'image2.model': [5] } })).toBeUndefined()
    expect(toEntitlementDraft({ allow: {}, dailyLimits: { 'image2.model': null } })).toBeUndefined()
  })

  it('refuses a limit that is not a number, and one that is not finite', () => {
    expect(toEntitlementDraft({ allow: {}, dailyLimits: { 'image2.model': { 'gpt-image-2.5': '5' } } })).toBeUndefined()
    expect(toEntitlementDraft({ allow: {}, dailyLimits: { 'image2.model': { 'gpt-image-2.5': Number.NaN } } })).toBeUndefined()
    expect(toEntitlementDraft({ allow: {}, dailyLimits: { 'image2.model': { 'gpt-image-2.5': Number.POSITIVE_INFINITY } } })).toBeUndefined()
  })
})

describe('the generated overlay', () => {
  it('renders a parseable entitlement-policy row', () => {
    const rows = loadCordisYaml(renderRoleOverlay('member', DRAFT)) as {
      id?: string
      name?: string
      config?: Record<string, unknown>
    }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe('entitlement-policy')
    expect(rows[0]?.name).toBe('@deepseek-ai/dsh-entitlement-policy')
    expect(rows[0]?.config).toEqual({
      resetTimezone: 'Asia/Shanghai',
      allow: { 'image2.model': ['gpt-image-2.5'], 'image2.variants': [1] },
      dailyLimits: { 'image2.model': { 'gpt-image-2.5': 5 } },
    })
  })

  it('says it is generated, so a hand edit is not invited', () => {
    expect(renderRoleOverlay('member', DRAFT)).toMatch(/GENERATED by the DSH gateway admin console/u)
  })
})

describe('writing a draft whose number axis arrived as strings', () => {
  // Regression coverage for the bug this module now guards against: the admin
  // console's own form submits `image2.variants` as strings (an HTML
  // `dataset` value has no numeric type). Writing that straight through used
  // to produce a generated overlay like `- '2'` instead of `- 2`. That file
  // still parses and still passes this module's own (then string-lenient)
  // checks, but `entitlementPolicy.declare()` compares configured values
  // against the vocabulary with `===`, so the quoted string never matched the
  // number `2` in `IMAGE2_VARIANT_COUNTS` — the declare call threw at the next
  // tenant spawn, and because it shared an effect scope with the `image2.model`
  // and `image2.hdSize` declarations, all three silently vanished, and every
  // Image2 model reverted to fully unrestricted.
  it('writes the overlay with real numbers, not quoted strings', () => {
    const config = deployment()
    const draft: EntitlementDraft = { allow: { 'image2.variants': ['2'] }, dailyLimits: {} }
    writeRoleEntitlements(config, 'ann', 'member', draft)
    const file = join(config.consoleOverlayDir, 'member.cordis.patch.yml')
    const contents = readFileSync(file, 'utf8')
    expect(contents).toMatch(/image2\.variants:\s*\n\s*-\s*2\s*\n/u)
    expect(contents).not.toContain("'2'")
    const rows = loadCordisYaml(contents) as { config?: { allow?: Record<string, unknown[]> } }[]
    expect(rows[0]?.config?.allow?.['image2.variants']).toEqual([2])
  })

  it('keeps the console state in the same normalized, numeric shape', () => {
    const config = deployment()
    writeRoleEntitlements(config, 'ann', 'member', { allow: { 'image2.variants': ['2'] }, dailyLimits: {} })
    const state = loadConsoleState(config)
    expect(state.roles.find(role => role.name === 'member')?.entitlements?.allow['image2.variants']).toEqual([2])
  })
})

describe('layering', () => {
  it('applies the generated overlay after the hand-written one', () => {
    const config = deployment()
    writeRoleEntitlements(config, 'ann', 'member', DRAFT)
    const patches = resolveRolePatches(config, 'bob', 'member')
    expect(patches).toHaveLength(2)
    expect(patches[0]).toMatch(/roles[\\/]member\.cordis\.patch\.yml$/u)
    expect(patches[1]).toMatch(/generated[\\/]member\.cordis\.patch\.yml$/u)
  })

  it('leaves the hand-written overlay byte-for-byte untouched', () => {
    const config = deployment()
    const handWritten = config.rolePatches.member?.[0] ?? ''
    const before = readFileSync(handWritten, 'utf8')
    writeRoleEntitlements(config, 'ann', 'member', DRAFT)
    expect(readFileSync(handWritten, 'utf8')).toBe(before)
    expect(before).toMatch(/A load-bearing comment/u)
  })

  it('adds nothing when the deployment has configured no overlay directory', () => {
    const config = deployment({ consoleOverlayDir: '' })
    expect(resolveRolePatches(config, 'bob', 'member')).toHaveLength(1)
  })

  it('reports the generated layer as winning in the per-key sources', () => {
    const config = deployment()
    writeRoleEntitlements(config, 'ann', 'member', DRAFT)
    const patches = [...config.patches, ...resolveRolePatches(config, 'bob', 'member')]
    const entitlementSources = resolveEntitlementSources(config, patches)
    expect(entitlementSources.layers.map(layer => layer.layer)).toEqual(['shared', 'role', 'console'])
    expect(entitlementSources.effective.allow['image2.model']).toEqual(['gpt-image-2.5'])
    expect(entitlementSources.allowSources['image2.model']?.layer).toBe('console')
  })

  it('lists an overlay that configures no entitlements, marked as contributing nothing', () => {
    const config = deployment()
    const inert = join(config.consoleOverlayDir, '..', 'inert.cordis.patch.yml')
    writeFileSync(inert, "- id: sandbox-policy\n  name: '@deepseek-ai/dsh-sandbox-policy'\n  config: {}\n")
    const entitlementSources = resolveEntitlementSources(config, [inert, ...config.patches])
    expect(entitlementSources.layers).toHaveLength(2)
    expect(entitlementSources.layers[0]?.contributes).toBe(false)
    expect(entitlementSources.layers[1]?.contributes).toBe(true)
  })

  it('drops a key the top policy layer omits, because a patch replaces the whole config', () => {
    const config = deployment()
    const patches = [...config.patches, ...resolveRolePatches(config, 'bob', 'member')]
    const entitlementSources = resolveEntitlementSources(config, patches)
    // The hand-written member overlay narrows image2.model but says nothing
    // about image2.variants. Its row replaces the shared row's whole config at
    // boot, so that axis is unrestricted for a member — not the shared value.
    expect(entitlementSources.allowSources['image2.model']?.layer).toBe('role')
    expect(entitlementSources.allowSources['image2.variants']).toBeUndefined()
    expect(entitlementSources.effective.allow['image2.variants']).toBeUndefined()
    expect(entitlementSources.resetTimezoneSource).toBeUndefined()
  })

  it('shows a limit the console cleared as unlimited, not the lower layer value', () => {
    const config = deployment()
    // The hand-written role overlay caps the model; the console then saves the
    // same role with that limit field left empty.
    writeFileSync(config.rolePatches.member?.[0] ?? '', [
      '- id: entitlement-policy',
      "  name: '@deepseek-ai/dsh-entitlement-policy'",
      '  config:',
      '    allow:',
      "      image2.model: ['gpt-image-2.5']",
      '    dailyLimits:',
      '      image2.model:',
      '        gpt-image-2.5: 40',
      '',
    ].join('\n'))
    writeRoleEntitlements(config, 'ann', 'member', {
      allow: { 'image2.model': ['gpt-image-2.5'] },
      dailyLimits: {},
    })
    const patches = [...config.patches, ...resolveRolePatches(config, 'bob', 'member')]
    const entitlementSources = resolveEntitlementSources(config, patches)
    expect(entitlementSources.effective.dailyLimits['image2.model']).toBeUndefined()
    expect(entitlementSources.dailyLimitSources['image2.model']).toBeUndefined()
    expect(entitlementSources.allowSources['image2.model']?.layer).toBe('console')
  })
})

describe('creating and deleting roles', () => {
  it('enables report delivery for a derived role without changing its parent', () => {
    const initial = deployment()
    const config = { ...initial, featureCatalogFile: join(initial.consoleOverlayDir, 'features.yaml') }
    writeFileSync(config.featureCatalogFile, 'features:\n  - id: luopan-report\n    kind: service\n    name: Reports\n    rows: [luopan-report, ui-luopan-report]\n')
    writeRoleFeatures(config, 'ann', 'member', { 'luopan-report': false })
    createRole(config, 'ann', 'report-recipient', 'member')
    writeRoleFeatures(config, 'ann', 'report-recipient', { 'luopan-report': true })
    const bases = consoleRoleBases(loadConsoleState(config))
    const parent = resolveRolePatches(config, 'other', 'member', bases)
    const child = resolveRolePatches(config, 'target', 'report-recipient', bases)
    const parentOverlay = join(config.consoleOverlayDir, 'member.cordis.patch.yml')
    const childOverlay = join(config.consoleOverlayDir, 'report-recipient.cordis.patch.yml')
    expect(parent).toContain(parentOverlay)
    expect(parent).not.toContain(childOverlay)
    expect(child.indexOf(parentOverlay)).toBeLessThan(child.indexOf(childOverlay))
    expect(loadCordisYaml(readFileSync(parentOverlay, 'utf8'))).toEqual([
      { id: 'luopan-report', disabled: true }, { id: 'ui-luopan-report', disabled: true },
    ])
    expect(loadCordisYaml(readFileSync(childOverlay, 'utf8'))).toEqual([
      { id: 'luopan-report', disabled: false }, { id: 'ui-luopan-report', disabled: false },
    ])
  })

  it('creates a role by copying an existing one and inherits its overlays', () => {
    const config = deployment()
    createRole(config, 'ann', 'intern', 'member')
    const bases = consoleRoleBases(loadConsoleState(config))
    expect(bases.get('intern')).toBe('member')
    expect(resolveRolePatches(config, 'x', 'intern', bases)[0]).toMatch(/roles[\\/]member\.cordis\.patch\.yml$/u)
  })

  it('refuses a base that is not a role, naming the ones that are', () => {
    const config = deployment()
    expect(() => { createRole(config, 'ann', 'intern', 'ghost') })
      .toThrow(/known roles are admin, member/u)
  })

  it('refuses a duplicate name', () => {
    const config = deployment()
    expect(() => { createRole(config, 'ann', 'member', 'admin') }).toThrow(/already exists/u)
  })

  it('refuses a malformed role name', () => {
    const config = deployment()
    expect(() => { createRole(config, 'ann', 'Intern Role', 'member') }).toThrow(/not a valid role name/u)
  })

  it('refuses to delete a role harness.rolePatches defines', () => {
    const config = deployment()
    expect(() => { deleteRole(config, 'ann', 'member') }).toThrow(/cannot be deleted from the console/u)
  })

  it('refuses to delete a role somebody still holds', () => {
    const config = deployment()
    createRole(config, 'ann', 'intern', 'member')
    writeFileSync(config.usersFile, 'users:\n  - name: ann\n    password: x\n    role: admin\n'
      + '  - name: bob\n    password: x\n    role: intern\n')
    expect(() => { deleteRole(config, 'ann', 'intern') }).toThrow(/effective role of bob/u)
  })

  it('deletes an unused console role and removes its overlay', () => {
    const config = deployment()
    createRole(config, 'ann', 'intern', 'member')
    writeRoleEntitlements(config, 'ann', 'intern', DRAFT)
    const overlay = join(config.consoleOverlayDir, 'intern.cordis.patch.yml')
    expect(readFileSync(overlay, 'utf8')).toMatch(/entitlement-policy/u)
    deleteRole(config, 'ann', 'intern')
    expect(loadConsoleState(config).roles.some(role => role.name === 'intern')).toBe(false)
    expect(() => readFileSync(overlay, 'utf8')).toThrow()
  })
})

describe('the write path checks admin rights itself', () => {
  it('refuses a non-admin actor', () => {
    const config = deployment()
    expect(() => { writeRoleEntitlements(config, 'bob', 'member', DRAFT) }).toThrow(AdminAuthorizationError)
    expect(() => { createRole(config, 'bob', 'intern', 'member') }).toThrow(AdminAuthorizationError)
    expect(() => { deleteRole(config, 'bob', 'intern') }).toThrow(AdminAuthorizationError)
  })

  it('refuses when the deployment has not opted into console writes', () => {
    const config = deployment({ consoleOverlayDir: '' })
    expect(() => { writeRoleEntitlements(config, 'ann', 'member', DRAFT) })
      .toThrow(/has not set admin\.overlayDir/u)
  })

  it('refuses when the catalog is missing, rather than accepting free text', () => {
    const config = deployment({ entitlementCatalogFile: join(tmpdir(), 'dsh-gw-absent-catalog.json') })
    expect(loadEntitlementCatalog(config)).toBeUndefined()
    expect(() => { writeRoleEntitlements(config, 'ann', 'member', DRAFT) })
      .toThrow(/gen-entitlement-catalog/u)
  })

  it('refuses an unknown role', () => {
    const config = deployment()
    expect(() => { writeRoleEntitlements(config, 'ann', 'ghost', DRAFT) }).toThrow(/no role named "ghost"/u)
  })

  it('reports every validation problem at once instead of writing a partial overlay', () => {
    const config = deployment()
    expect(() => {
      writeRoleEntitlements(config, 'ann', 'member', { allow: { 'image2.model': ['nope'] }, dailyLimits: {} })
    }).toThrow(/allow\.image2\.model/u)
    expect(() => readFileSync(join(config.consoleOverlayDir, 'member.cordis.patch.yml'), 'utf8')).toThrow()
  })
})

describe('listing roles', () => {
  it('marks harness.rolePatches roles as protected and console roles as not', () => {
    const config = deployment()
    createRole(config, 'ann', 'intern', 'member')
    const roles = listRoles(config, loadConsoleState(config))
    expect(roles.map(role => role.name)).toEqual(['admin', 'intern', 'member'])
    expect(roles.find(role => role.name === 'member')?.isProtected).toBe(true)
    expect(roles.find(role => role.name === 'intern')?.isProtected).toBe(false)
  })
})
