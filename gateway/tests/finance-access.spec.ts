/** Finance grants are composed from current role overlays and never inherited from the shell. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { financeHome } from '../src/account-homes.ts'
import { assertFeaturesComposed, loadFeatureCatalog } from '../src/admin-features.ts'
import { resolveFeatureStates } from '../src/admin-entitlements.ts'
import { GATEWAY_DIR, loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { launchSignature, resolveRolePatches, tenantLaunch } from '../src/supervisor.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function deployment(finance?: string): { config: GatewayConfig; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'baoluo-finance-'))
  roots.push(root)
  const file = join(root, 'gateway.yaml')
  writeFileSync(file, [
    'tenants:', `  root: ${JSON.stringify(join(root, 'tenants'))}`,
    'harness:', `  repoRoot: ${JSON.stringify(root)}`, '  rolePatches:',
    '    admin: [roles/admin.cordis.patch.yml]', '    member: [roles/member.cordis.patch.yml]',
    ...(finance === undefined ? [] : ['finance:', `  root: ${JSON.stringify(finance.replace('$ROOT', root))}`]),
  ].join('\n'))
  const config = { ...loadGatewayConfig(file), consoleSettingsFile: join(root, 'settings.yaml'),
    consoleOverlayDir: join(root, 'overlays'), tenantDeploymentsFile: join(root, 'deployments.json') }
  return { config, root }
}

function launch(config: GatewayConfig, root: string, role: string): ReturnType<typeof tenantLaunch> {
  const account = { name: 'alice', role, sessionPrincipalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1' }
  writeFileSync(config.usersFile, JSON.stringify({ users: [account] }))
  const home = role === 'finance' && config.financeRoot ? financeHome(config.financeRoot, account) : join(root, 'tenants', 'alice')
  const managed = { workspacesRoot: join(home, 'workspaces'), scratchRoot: join(home, 'scratch'), retiredRoot: join(home, 'retired') }
  return tenantLaunch(config, { user: 'alice', home, port: 3123 }, managed,
    { role, rolePatches: resolveRolePatches(config, 'alice', role), isAdmin: role === 'admin' }, 'test-token')
}

describe('shared finance ledger', () => {
  it('keeps unconfigured deployments and their feature catalog unchanged', () => {
    const { config, root } = deployment()
    expect(config.financeRoot).toBeUndefined()
    expect(loadFeatureCatalog(config).features.some(feature => feature.id === 'invoice-tracking')).toBe(false)
    expect(launch(config, root, 'member').env.DSH_FINANCE_ENABLED).toBe('0')
  })

  it('rejects relative and overlapping ledger paths', () => {
    expect(() => deployment('relative')).toThrow(/absolute/u)
    expect(() => deployment('$ROOT/tenants/alice')).toThrow(/separate/u)
    expect(() => deployment('$ROOT')).toThrow(/separate/u)
  })

  it('requires the invoice tool in the configured runtime composition', () => {
    const { config } = deployment('$ROOT/ledger')
    const catalog = loadFeatureCatalog(config)
    expect(catalog.features.find(feature => feature.id === 'invoice-tracking'))
      .toMatchObject({ rows: ['invoice-tracking-access'], defaultOn: false })
    const shipped = loadGatewayConfig(join(GATEWAY_DIR, 'gateway.config.example.yaml'))
    const fixture = { ...shipped, financeRoot: config.financeRoot, baseCompositionFiles: [
      join(GATEWAY_DIR, 'tests', 'fixtures', 'base.cordis.patch.yml'),
      join(GATEWAY_DIR, 'tests', 'fixtures', 'web.cordis.patch.yml'),
    ] }
    expect(() => { assertFeaturesComposed(fixture, catalog) }).not.toThrow()
  })

  it('grants the built-in finance role and strips inherited values for everyone else', () => {
    const { config, root } = deployment('$ROOT/ledger')
    const previous = [process.env.DSH_FINANCE_ROOT, process.env.DSH_FINANCE_ACTOR, process.env.DSH_FINANCE_ENABLED]
    process.env.DSH_FINANCE_ROOT = 'untrusted-root'
    process.env.DSH_FINANCE_ACTOR = 'untrusted-actor'
    process.env.DSH_FINANCE_ENABLED = '1'
    try {
      const finance = launch(config, root, 'finance')
      const member = launch(config, root, 'member')
      const admin = launch(config, root, 'admin')
      expect(finance.env.DSH_FINANCE_ENABLED).toBe('1')
      expect(finance.env.DSH_FINANCE_ROOT).toBe(join(root, 'ledger'))
      expect(finance.env.DSH_FINANCE_ACTOR).toBe('alice')
      for (const denied of [member, admin]) {
        expect(denied.env.DSH_FINANCE_ENABLED).toBe('0')
        expect(denied.env.DSH_FINANCE_ROOT).toBeUndefined()
        expect(denied.env.DSH_FINANCE_ACTOR).toBeUndefined()
      }
      expect(launchSignature(finance.args, finance.env)).not.toBe(launchSignature(finance.args, member.env))
    } finally {
      for (const [index, key] of ['DSH_FINANCE_ROOT', 'DSH_FINANCE_ACTOR', 'DSH_FINANCE_ENABLED'].entries()) {
        const value = previous[index]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('honors console overrides and includes the member overlay before the finance grant', () => {
    const { config, root } = deployment('$ROOT/ledger')
    mkdirSync(config.consoleOverlayDir, { recursive: true })
    const member = join(config.consoleOverlayDir, 'member.cordis.patch.yml')
    const finance = join(config.consoleOverlayDir, 'finance.cordis.patch.yml')
    writeFileSync(member, '- id: invoice-tracking-access\n  disabled: true\n')
    writeFileSync(finance, '- id: invoice-tracking-access\n  disabled: true\n')
    const patches = resolveRolePatches(config, 'alice', 'finance')
    expect(patches.indexOf(member)).toBeLessThan(patches.indexOf(finance))
    expect(resolveFeatureStates(config, patches, loadFeatureCatalog(config))['invoice-tracking']?.enabled).toBe(false)
    expect(launch(config, root, 'finance').env.DSH_FINANCE_ENABLED).toBe('0')
  })
})
