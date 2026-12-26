import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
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
  const config = { ...loadGatewayConfig(file), consoleSettingsFile: join(root, 'settings.yaml'),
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
    const launch = tenantLaunch(config, { user: 'alice', home, port: 3123 }, resolveTenantManagedRoots(home),
      { role: 'finance', rolePatches: resolveRolePatches(config, 'alice', 'finance'), isAdmin: false }, 'token')
    expect(launch.env.TEMP).toBe(join(root, 'private', 'temp', key, 'alice'))
    expect(launch.env.DSH_HOME).toBe(home)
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
    expect(release).toBeDefined()
    writeUser('member')
    release!(34001)
    await expect(start).rejects.toThrow(/changed during startup/u)
    expect(supervisor.running).toHaveLength(0)
    expect(existsSync(join(root, 'tenants', 'alice'))).toBe(false)
  } finally { supervisor.shutdown() }
})

it('leaves ordinary restart and deferred share handling unchanged when finance is unconfigured', async () => {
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
    expect(await supervisor.ensureReady('alice')).toBe(record)
    expect(wait).not.toHaveBeenCalled()
    expect(deferred).not.toHaveBeenCalled()
  } finally { supervisor['deferredStops'].clear(); supervisor.shutdown() }
})
