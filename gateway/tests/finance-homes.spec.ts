import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { usageProjectionFile } from '../src/account-homes.ts'
import { loadGatewayConfig } from '../src/config.ts'
import { financeAccountKey, resolveRolePatches, resolveTenantManagedRoots, Supervisor, tenantLaunch } from '../src/supervisor.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const otherPrincipal = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'finance-homes-'))
  roots.push(root)
  const file = join(root, 'gateway.yaml')
  writeFileSync(file, [
    'tenants:', `  root: ${JSON.stringify(join(root, 'tenants'))}`,
    'harness:', `  repoRoot: ${JSON.stringify(root)}`, '  rolePatches:',
    '    member: [roles/member.cordis.patch.yml]',
    'finance:', `  root: ${JSON.stringify(join(root, 'private'))}`,
  ].join('\n'))
  const config = { ...loadGatewayConfig(file), usersFile: join(root, 'users.yaml'),
    consoleStateFile: join(root, 'state.yaml'), consoleSettingsFile: join(root, 'settings.yaml'),
    consoleOverlayDir: join(root, 'overlays'), tenantDeploymentsFile: join(root, 'deployments.json'),
    tempRoot: join(root, 'temp'), tenantTemplate: '' }
  const writeUser = (role: string, id = principal) => writeFileSync(config.usersFile,
    `users:\n  - name: alice\n    role: ${role}\n    sessionPrincipalId: ${id}\n`)
  writeUser('finance')
  return { root, config, writeUser }
}

it('uses account incarnation and rejects unsafe legacy identities', () => {
  const a = financeAccountKey({ name: 'alice', sessionPrincipalId: principal })
  expect(financeAccountKey({ name: 'alice', sessionPrincipalId: principal, password: 'changed' })).toBe(a)
  expect(financeAccountKey({ name: 'alice', sessionPrincipalId: otherPrincipal })).not.toBe(a)
  const legacy = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
  expect(financeAccountKey({ name: 'alice', password: legacy })).not.toBe(a)
  expect(financeAccountKey({ name: 'alice', password: legacy.replace('AAAAAAAAAAAAAAAAAAAAAA==', 'AQEBAQEBAQEBAQEBAQEBAQ==') })).not.toBe(financeAccountKey({ name: 'alice', password: legacy }))
  expect(() => financeAccountKey({ name: 'alice' })).toThrow(/identity/u)
})

it('selects protected homes and temp and restores ordinary home after revocation', () => {
  const { root, config, writeUser } = setup()
  const supervisor = new Supervisor(config)
  try {
    const key = financeAccountKey({ name: 'alice', sessionPrincipalId: principal })
    const home = supervisor['selectedHome']('alice')
    expect(home).toBe(join(root, 'private', 'homes', key, 'alice'))
    const launch = tenantLaunch({ ...config, unifiedStorage: { enabled: true, root: join(root, 'storage'),
      tokenFile: join(root, 'token'), environment: 'production', url: 'http://127.0.0.1:9487',
      tenantPrincipals: [principal], tenantPatch: join(root, 'storage.yml') } }, { user: 'alice', home, port: 3123 }, resolveTenantManagedRoots(home),
      { role: 'finance', rolePatches: resolveRolePatches(config, 'alice', 'finance'), isAdmin: false }, 'token')
    expect(launch.env.TEMP).toBe(join(root, 'private', 'temp', key, 'alice'))
    expect(launch.env.DSH_HOME).toBe(home)
    expect(launch.env.DSH_ANALYTICS_POLICY_HOME).toBe(join(root, 'tenants', 'alice'))
    expect(launch.env.DSH_ANALYTICS_POLICY_PRINCIPAL).toBe(principal)
    expect(launch.env.DSH_CONVERSATION_USAGE_STATE_FILE).toBe(usageProjectionFile(config, { name: 'alice', sessionPrincipalId: principal }))
    expect(launch.env.DSH_UNIFIED_TENANT_ID).toBeUndefined()
    expect(launch.args).not.toContain(join(root, 'storage.yml'))
    writeUser('member')
    expect(supervisor['selectedHome']('alice')).toBe(join(root, 'tenants', 'alice'))
    writeUser('finance', otherPrincipal)
    expect(supervisor['selectedHome']('alice')).not.toBe(home)
    mkdirSync(config.consoleOverlayDir, { recursive: true })
    writeFileSync(join(config.consoleOverlayDir, 'finance.cordis.patch.yml'), '- id: invoice-tracking-access\n  disabled: true\n')
    expect(supervisor['selectedHome']('alice')).toBe(join(root, 'tenants', 'alice'))
  } finally { supervisor.shutdown() }
})

it('refuses finance with a deployment registry and stops a stale start before spawn', async () => {
  const { root, config, writeUser } = setup()
  const supervisor = new Supervisor(config)
  try {
    writeFileSync(config.tenantDeploymentsFile, '{}')
    expect(() => supervisor['selectedHome']('alice')).toThrow(/registry/u)
    rmSync(config.tenantDeploymentsFile)
    let release: ((port: number) => void) | undefined
    supervisor['allocatePort'] = () => new Promise<number>(resolve => { release = resolve })
    const start = supervisor.ensureReady('alice')
    await vi.waitFor(() => expect(release).toBeDefined())
    writeUser('member')
    release!(34001)
    await expect(start).rejects.toThrow(/changed during startup/u)
    expect(supervisor.running).toHaveLength(0)
    expect(existsSync(join(root, 'tenants', 'alice'))).toBe(false)
  } finally { supervisor.shutdown() }
})

it('still refuses unconfirmed exits without flushing deferred shares when finance is unconfigured', async () => {
  const { root, config } = setup()
  const { financeRoot: _financeRoot, ...ordinaryConfig } = config
  const supervisor = new Supervisor(ordinaryConfig)
  try {
    const home = join(root, 'tenants', 'alice')
    const record = { user: 'alice', home, port: 0, cookies: new Map<string, string>(),
      activeSockets: 0, lastActivity: 0, ready: false, generation: 1 }
    supervisor['backends'].set('alice', record)
    supervisor['quiescing'].add('alice')
    const deferred = vi.fn()
    supervisor['deferredStops'].set('alice', deferred)
    const wait = vi.spyOn(supervisor, 'awaitTenantExit')
    supervisor['start'] = vi.fn(async tenant => tenant)
    await expect(supervisor.ensureReady('alice')).rejects.toThrow(/exit is not confirmed/u)
    expect(wait).not.toHaveBeenCalled()
    expect(deferred).not.toHaveBeenCalled()
  } finally { supervisor['deferredStops'].clear(); supervisor.shutdown() }
})

it('does not inherit analytics or quota overrides or grant another finance home a policy', () => {
  const { config, writeUser } = setup()
  const supervisor = new Supervisor(config)
  const launch = (home: string, role: string) => tenantLaunch(config, { user: 'alice', home, port: 31010 },
    resolveTenantManagedRoots(home), { role, rolePatches: resolveRolePatches(config, 'alice', role), isAdmin: false }, 'token')
  for (const key of ['Dsh_Analytics_Policy_Home', 'DSH_ANALYTICS_POLICY_PRINCIPAL', 'dsh_conversation_usage_state_file']) {
    vi.stubEnv(key, 'other-account')
  }
  try {
    const old = supervisor['selectedHome']('alice')
    const before = launch(old, 'finance')
    writeUser('finance', otherPrincipal)
    expect(() => launch(old, 'finance')).toThrow(/home changed/u)
    writeUser('member', otherPrincipal)
    const ordinary = launch(supervisor['selectedHome']('alice'), 'member')
    writeFileSync(config.usersFile, 'users:\n  - name: alice\n    role: member\n')
    const legacy = launch(supervisor['selectedHome']('alice'), 'member')
    for (const item of [ordinary, legacy]) {
      expect(item.env.DSH_ANALYTICS_POLICY_HOME).toBeUndefined()
      expect(item.env.DSH_ANALYTICS_POLICY_PRINCIPAL).toBeUndefined()
      expect(JSON.stringify(item.env)).not.toContain('other-account')
    }
    expect(ordinary.env.DSH_CONVERSATION_USAGE_STATE_FILE).not.toBe(before.env.DSH_CONVERSATION_USAGE_STATE_FILE)
    expect(legacy.env.DSH_CONVERSATION_USAGE_STATE_FILE).toBeUndefined()
  } finally { vi.unstubAllEnvs(); supervisor.shutdown() }
})
