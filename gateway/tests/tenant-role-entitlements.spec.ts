/**
 * Tests for the per-role tenant entitlements: what each shipped role overlay
 * actually says, and how a login name becomes the overlay list its backend is
 * spawned with. The overlays are asserted as parsed Loader rows rather than
 * text, so a renamed row id or a dropped `maxEscalation` fails here instead of
 * silently widening what a tenant may do.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { loadCordisYaml, type JsExpr } from '../src/cordis-yaml.ts'
import { REPO_ROOT, loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { launchSignature, resolveRolePatches, tenantLaunch } from '../src/supervisor.ts'
import { loadUsers } from '../src/users.ts'

type LoaderRow = {
  readonly id?: string
  readonly disabled?: boolean
  readonly name?: string
  readonly config?: Readonly<Record<string, unknown>>
}

async function rowsOf(relative: string): Promise<LoaderRow[]> {
  const path = fileURLToPath(new URL(`../${relative}`, import.meta.url))
  return loadCordisYaml(await readFile(path, 'utf8')) as LoaderRow[]
}

/** The tenant workspace-root expression every sandbox-policy restatement carries. */
const TENANT_ROOT: JsExpr = { __jsExpr: 'process.env.DSH_TENANT_ROOT ?? process.cwd()' }

function config(over: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    rolePatches: { admin: ['/patches/admin.yml'], member: ['/patches/member.yml'] },
    defaultRole: 'member',
    // Unset means the admin console writes no generated overlays, which is the
    // shipped default and the pre-console behaviour these cases assert.
    consoleOverlayDir: '',
    consoleSettingsFile: '/repo/console-settings.yaml',
    // No DSH_GATEWAY_DATA root: the backend keeps the inherited TEMP.
    tempRoot: '',
    ...over,
  } as GatewayConfig
}

describe('the shared tenant overlay', () => {
  it('pins the escalation ceiling to workspace-write alongside the mode and root', async () => {
    const rows = await rowsOf('tenant.cordis.patch.yml')
    expect(rows.find(row => row.id === 'sandbox-policy')?.config).toEqual({
      mode: 'workspace-write',
      workspaceRoot: TENANT_ROOT,
      maxEscalation: 'workspace-write',
    })
  })
})

describe('the member role overlay', () => {
  it('narrows the entitlement policy instead of disabling the image-generation host rows', async () => {
    const rows = await rowsOf('roles/member.cordis.patch.yml')
    expect(rows).toEqual([
      {
        id: 'entitlement-policy',
        name: '@deepseek-ai/dsh-entitlement-policy',
        config: {
          resetTimezone: 'Asia/Shanghai',
          allow: {
            'image2.model': ['gpt-image-2.5'],
            'image2.hdSize': [],
            'image2.variants': [1, 2],
          },
          dailyLimits: {
            'image2.model': { 'gpt-image-2.5': 40 },
            'generateImage.images': { default: 20 },
          },
        },
      },
    ])
  })
})

describe('the admin role overlay', () => {
  it('restates the whole sandbox-policy config while lifting the ceiling', async () => {
    const rows = await rowsOf('roles/admin.cordis.patch.yml')
    const policy = rows.find(row => row.id === 'sandbox-policy')
    expect(policy?.name).toBe('@deepseek-ai/dsh-sandbox-policy')
    // A patch replaces the row's whole config, so mode and root must survive
    // the restatement that raises maxEscalation.
    expect(policy?.config).toEqual({
      mode: 'workspace-write',
      workspaceRoot: TENANT_ROOT,
      maxEscalation: 'danger-full-access',
    })
  })

  it('puts danger-full-access back in the preset selector the tenant overlay trimmed', async () => {
    const rows = await rowsOf('roles/admin.cordis.patch.yml')
    const permission = rows.find(row => row.id === 'permission')
    expect(permission?.name).toBe('@deepseek-ai/dsh-permission-presets')
    expect(permission?.config).toEqual({
      defaultPreset: 'workspace-write',
      presets: {
        'read-only': { sandbox: 'read-only', approval: 'ask' },
        'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
      },
    })
  })

  it('leaves the image-generation rows alone, so admins keep them', async () => {
    const rows = await rowsOf('roles/admin.cordis.patch.yml')
    expect(rows.some(row => row.disabled === true)).toBe(false)
  })

  it('allows GPT Image 2.5 Sunburst for transparent templates, Nano Banana 3, and all HD sizes for admins', async () => {
    const rows = await rowsOf('roles/admin.cordis.patch.yml')
    const allow = rows.find(row => row.id === 'entitlement-policy')?.config?.allow as { 'image2.model': string[]; 'image2.hdSize': string[] }
    expect(allow['image2.model']).toEqual([
      'gpt-image-2.5', 'gpt-image-2.5-sunburst', 'gpt-image-2.6', 'gpt-image-2.6-sunburst', 'nano-banana-3',
    ])
    expect(allow['image2.hdSize']).toEqual(['1K', '2K', '4K'])
    const catalog = JSON.parse(await readFile(fileURLToPath(new URL('../catalog/entitlement-catalog.json', import.meta.url)), 'utf8')) as { keys: { key: string; values: string[] }[] }
    expect(catalog.keys.find(entry => entry.key === 'image2.model')?.values).toEqual([
      'gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.5-sunburst', 'gpt-image-2.6',
      'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'nano-banana-2.1', 'nano-banana-3',
    ])
    expect(catalog.keys.find(entry => entry.key === 'image2.referenceModel')?.values).toContain('gpt-image-2.6')
    expect(catalog.keys.find(entry => entry.key === 'image2.hdSize')?.values).toEqual(['1K', '2K', '4K'])
  })
})

describe('the role column of the user table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gateway-roles-'))
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  const written = (body: string): string => {
    const file = join(dir, `users-${String(Math.random()).slice(2)}.yaml`)
    writeFileSync(file, body)
    return file
  }
  const verifier = 'scrypt$16384$8$1$c2FsdA$aGFzaA'

  it('reads an optional role and leaves it absent when unset', () => {
    const file = written(`users:\n  - name: alice\n    password: ${verifier}\n    role: admin\n  - name: bob\n    password: ${verifier}\n`)
    const users = loadUsers(file)
    expect(users.get('alice')?.role).toBe('admin')
    expect(users.get('bob')?.role).toBeUndefined()
  })

  it('rejects a role that could not be a rolePatches key', () => {
    expect(() => loadUsers(written(`users:\n  - name: alice\n    password: ${verifier}\n    role: 'Admin User'\n`)))
      .toThrow(/is not a valid role name/)
    expect(() => loadUsers(written(`users:\n  - name: alice\n    password: ${verifier}\n    role: 7\n`)))
      .toThrow(/non-string "role"/)
  })
})

describe('the rolePatches deployment setting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gateway-config-'))
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  const written = (body: string): string => {
    const file = join(dir, `gateway-${String(Math.random()).slice(2)}.yaml`)
    writeFileSync(file, body)
    return file
  }

  it('resolves each role entry against the repo root and defaults the role name', () => {
    const loaded = loadGatewayConfig(written('harness:\n  rolePatches:\n    admin:\n      - roles/admin.cordis.patch.yml\n'))
    expect(loaded.rolePatches).toEqual({ admin: [resolve(REPO_ROOT, 'roles/admin.cordis.patch.yml')] })
    expect(loaded.defaultRole).toBe('member')
  })

  it('is empty without the section, and rejects a malformed one', () => {
    expect(loadGatewayConfig(written('harness: {}\n')).rolePatches).toEqual({})
    expect(() => loadGatewayConfig(written('harness:\n  rolePatches: [admin]\n')))
      .toThrow(/"rolePatches" must be a mapping of role name to a list of strings/)
    expect(() => loadGatewayConfig(written('harness:\n  rolePatches:\n    admin: nope\n')))
      .toThrow(/"rolePatches.admin" must be a list of strings/)
  })

  it('ships an overlay file for every role the default deployment names', async () => {
    // The real gateway.config.yaml stays out of the repository.
    const shipped = loadGatewayConfig(resolve(REPO_ROOT, 'gateway.config.example.yaml'))
    expect(Object.keys(shipped.rolePatches).sort()).toEqual(['admin', 'member'])
    expect(shipped.rolePatches[shipped.defaultRole]).toBeDefined()
    for (const path of Object.values(shipped.rolePatches).flat()) {
      expect((await readFile(path, 'utf8')).length).toBeGreaterThan(0)
    }
  })
})

describe('resolveRolePatches', () => {
  it('selects the declared role, and the configured default without one', () => {
    expect(resolveRolePatches(config(), 'alice', 'admin')).toEqual(['/patches/admin.yml'])
    expect(resolveRolePatches(config(), 'bob', undefined)).toEqual(['/patches/member.yml'])
    expect(resolveRolePatches(config({ defaultRole: 'admin' }), 'bob', undefined)).toEqual(['/patches/admin.yml'])
  })

  it('fails loud on an undefined role instead of downgrading to another one', () => {
    expect(() => resolveRolePatches(config(), 'bob', 'operator'))
      .toThrow('gateway: user "bob" has role "operator", which harness.rolePatches does not define')
    expect(() => resolveRolePatches(config({ defaultRole: 'nobody' }), 'bob', undefined))
      .toThrow('has role "nobody"')
  })

  it('adds nothing when the deployment configures no role table', () => {
    expect(resolveRolePatches(config({ rolePatches: {} }), 'bob', 'admin')).toEqual([])
  })
})

describe('the model-selection policy overlay', () => {
  it('keeps the picker for admins and mounts it for tenants with a selection file', async () => {
    const rows = await rowsOf('model-selection-policy.cordis.patch.yml')
    expect(rows).toEqual([
      { id: 'ui-model-selection', disabled: { __jsExpr: "process.env.DSH_GATEWAY_ADMIN !== 'true' && !process.env.DSH_CONVERSATION_SELECTION_FILE" } },
    ])
  })
})

describe('the administrator-only settings overlay', () => {
  it('hides models, presets, and plugin surfaces behind the administrator flag alone', async () => {
    const rows = await rowsOf('admin-surfaces.cordis.patch.yml')
    const gate = { __jsExpr: "process.env.DSH_GATEWAY_ADMIN !== 'true'" }
    expect(rows).toEqual([
      'ui-settings-models',
      'ui-agent-preset',
      'ui-settings-plugins',
      'ui-settings-plugin-inventory',
      'ui-plugin-manager',
      'ui-settings-shell',
      'ui-settings-agent-loop',
      'ui-settings-subagent',
      'ui-settings-web-search',
    ].map(id => ({ id, disabled: gate })))
  })
})

describe('the tenant launch plan', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-gateway-launch-plan-'))
  afterAll(() => { rmSync(stateDir, { recursive: true, force: true }) })
  const settings = config({ repoRoot: '/repo', patches: ['/patches/tenant.cordis.patch.yml'], consoleSettingsFile: join(stateDir, 'settings.yaml') })
  const record = { user: 'bob', home: '/tenants/bob', port: 3123 }
  const managed = {
    workspacesRoot: '/tenants/bob/workspaces',
    scratchRoot: '/tenants/bob/scratch',
    retiredRoot: '/tenants/bob/retired-workspaces',
  }
  const memberPatch = '/repo/gateway/roles/member.cordis.patch.yml'
  const policyPatch = join('/repo', 'model-selection-policy.cordis.patch.yml')
  const surfacesPatch = join('/repo', 'admin-surfaces.cordis.patch.yml')

  it('layers the administrator policies after the shared and role overlays', () => {
    const { args } = tenantLaunch(settings, record, managed, { rolePatches: [memberPatch], isAdmin: false })
    // `--patch` is last-writer-wins per row id, so this order is what keeps a
    // custom role that inherits a generated admin base from keeping the picker.
    expect(args).toEqual([
      join('/repo', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'web',
      '--patch', '/patches/tenant.cordis.patch.yml',
      '--patch', memberPatch,
      '--patch', join(stateDir, 'hero-effects.cordis.patch.yml'),
      '--patch', policyPatch,
      '--patch', surfacesPatch,
      '--no-open', '--host', '127.0.0.1', '--port', '3123',
    ])
  })

  it('publishes the administrator verdict into the tenant environment', () => {
    const admin = tenantLaunch(settings, record, managed, { rolePatches: [], isAdmin: true })
    const member = tenantLaunch(settings, record, managed, { rolePatches: [], isAdmin: false })
    expect(admin.env.DSH_GATEWAY_ADMIN).toBe('true')
    expect(member.env.DSH_GATEWAY_ADMIN).toBe('false')
    expect(admin.env.DSH_TENANT_ROOT).toBe(managed.workspacesRoot)
    expect(member.env.DSH_MODEL_ROUTING_FILE).toBe(join(stateDir, 'model-routing.json'))
    expect(member.env.DSH_CONVERSATION_SELECTION_FILE).toBe(join(stateDir, 'conversation-model-selection.json'))
    expect(member.env.DSH_QIANWEN_KEY_FILE).toBe(join(stateDir, '.qianwen-api-key'))
  })

  it('pins the collector database for tenant delivery and treats a changed path as stale', () => {
    const configured = { ...settings, luopan: { tokenFile: '/token', dbPath: '/collector/one.db', lanes: {} } }
    const first = tenantLaunch(configured, record, managed, { rolePatches: [], isAdmin: false })
    const second = tenantLaunch({ ...configured, luopan: { ...configured.luopan, dbPath: '/collector/two.db' } }, record, managed, { rolePatches: [], isAdmin: false })
    expect(first.env.LUOPAN_DB_PATH).toBe('/collector/one.db')
    expect(launchSignature(first.args, first.env)).not.toBe(launchSignature(second.args, second.env))
  })

  it('publishes the console thinking effort to non-administrators only, and nothing from the operator shell', () => {
    const previous = process.env.DEEPSEEK_REASONING_EFFORT
    process.env.DEEPSEEK_REASONING_EFFORT = 'max'
    try {
      const member = tenantLaunch(settings, record, managed, { rolePatches: [], isAdmin: false, reasoningEffort: 'low' })
      const admin = tenantLaunch(settings, record, managed, { rolePatches: [], isAdmin: true, reasoningEffort: 'low' })
      const unset = tenantLaunch(settings, record, managed, { rolePatches: [], isAdmin: false })
      expect(member.env.DEEPSEEK_REASONING_EFFORT).toBe('low')
      expect(admin.env).not.toHaveProperty('DEEPSEEK_REASONING_EFFORT')
      expect(unset.env).not.toHaveProperty('DEEPSEEK_REASONING_EFFORT')
      // A changed effort makes a running backend stale, so the console offers its restart.
      expect(launchSignature(member.args, member.env)).not.toBe(launchSignature(unset.args, unset.env))
      // An administrator's backend is never flagged by an effort change.
      const adminDefault = tenantLaunch(settings, record, managed, { rolePatches: [], isAdmin: true })
      expect(launchSignature(admin.args, admin.env)).toBe(launchSignature(adminDefault.args, adminDefault.env))
    } finally {
      if (previous === undefined) delete process.env.DEEPSEEK_REASONING_EFFORT
      else process.env.DEEPSEEK_REASONING_EFFORT = previous
    }
  })
})
