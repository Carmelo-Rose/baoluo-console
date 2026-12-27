import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { loadGatewayConfig } from '../src/config.ts'
import { productScope } from '../src/product-feedback.ts'
import { launchSignature, resolveTenantManagedRoots, tenantLaunch } from '../src/supervisor.ts'

const roots: string[] = []
const selected = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gateway-storage-'))
  roots.push(root)
  const file = join(root, 'config.yaml')
  const runtime = join(root, 'runtime')
  mkdirSync(runtime)
  const settings = { enabled: true, root: join(root, 'data'), tokenFile: 'admin.key',
    tenantPatch: 'tenant.yml', tenantPrincipals: [selected], environment: 'staging', url: 'http://127.0.0.1:9490/' }
  writeFileSync(join(root, 'tenant.yml'), '[]\n')
  const load = (unifiedStorage?: Record<string, unknown>) => {
    writeFileSync(file, JSON.stringify({ tenants: { root: join(root, 'homes') }, harness: { repoRoot: runtime }, unifiedStorage }))
    return { ...loadGatewayConfig(file), consoleSettingsFile: join(root, 'settings.yaml'),
      tenantDeploymentsFile: join(root, 'deployments.json'), tempRoot: '', patches: [] }
  }
  return { root, settings, load }
}

it('keeps storage opt-in and resolves credential and tenant patch against the supplied config', () => {
  const { load, root, settings } = fixture()
  expect(load().unifiedStorage).toBeUndefined()
  expect(load({ enabled: false }).unifiedStorage).toBeUndefined()
  const pinned = load({ ...settings, tenantPatch: '@runtime' })
  expect(pinned.unifiedStorage?.tenantPatch).toBe(join(pinned.repoRoot, 'storage', 'unified-storage-tenant.patch.yml'))
  expect(load(settings).unifiedStorage).toMatchObject({ tokenFile: join(root, 'admin.key'),
    tenantPatch: join(root, 'tenant.yml'), url: 'http://127.0.0.1:9490' })
  for (const change of [
    { enabled: 'true' }, { environment: '..' }, { url: 'http://127.0.0.1:9487/redirect' },
    { url: 'http://127.0.0.1:0' }, { url: 'http://127.0.0.1@elsewhere' }, { url: 'https://127.0.0.1' },
    { root: 'relative' }, { root: join(root, 'homes', 'other') }, { root: '\\\\server\\share' },
    { tenantPrincipals: ['alice'] }, { tenantPrincipals: [selected, selected] }, { tokenFile: 'homes/alice/key' },
    { tenantPatch: '' }, { tenantPatch: 'admin.key' }, { url: 'http://127.0.0.1:4101' }, { url: 'http://127.0.0.1:9091' },
  ]) expect(() => load({ ...settings, ...change })).toThrow()
  expect(() => load({ ...settings, previewOnly: true, tenantPatch: '@runtime', tenantPrincipals: ['not-preview-scope'] })).toThrow()
  expect(() => load({ ...settings, previewOnly: true })).toThrow()
})

it('only adds the tenant patch and server-owned settings for the selected incarnation', () => {
  const { load, root, settings } = fixture()
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, 'users:\n  - name: alice\n    sessionPrincipalId: ' + selected
    + '\n  - name: bob\n    sessionPrincipalId: ' + other + '\n  - name: legacy\n')
  for (const key of ['DSH_UNIFIED_TOKEN_FILE', 'dsh_unified_redis_password', 'DSH_UNIFIED_TENANT_ID',
    'REDIS_URL', 'REDISCLI_AUTH', 'Dsh_Redis_Password', 'DSH_UNIFIED_ADMIN_TOKEN', 'Redis_User']) {
    vi.stubEnv(key, 'inherited-storage-secret')
  }
  const launch = (user: string, config = load(settings)) => {
    const home = join(config.tenantRoot, user)
    return tenantLaunch(config, { user, home, port: 31000 }, resolveTenantManagedRoots(home),
      { rolePatches: [], isAdmin: false }, 'fixture')
  }
  const plan = launch('alice')
  expect(plan.args).toContain(join(root, 'tenant.yml'))
  expect(plan.env).toMatchObject({ DSH_UNIFIED_ROOT: settings.root, DSH_UNIFIED_TENANT_ID: selected,
    DSH_UNIFIED_ENV: 'staging', DSH_UNIFIED_PORT: '9490' })
  expect(JSON.stringify(plan.env)).not.toContain('inherited-storage-secret')
  const signature = launchSignature(plan.args, plan.env)
  for (const key of ['DSH_UNIFIED_TENANT_ID', 'DSH_UNIFIED_PORT', 'DSH_UNIFIED_ROOT', 'DSH_UNIFIED_ENV']) {
    expect(launchSignature(plan.args, { ...plan.env, [key]: 'changed' })).not.toBe(signature)
  }
  const excluded = [launch('legacy'), launch('bob'), launch('alice', load()), launch('alice', load({
    ...settings, tenantPrincipals: undefined, tenantPatch: undefined })), launch('alice', load({ ...settings, tenantPrincipals: [] }))]
  writeFileSync(usersFile, 'users:\n  - name: alice\n    sessionPrincipalId: ' + other + '\n')
  excluded.push(launch('alice'))
  for (const item of excluded) {
    expect(item.args).not.toContain(join(root, 'tenant.yml'))
    expect(Object.keys(item.env).some(key => /^DSH_UNIFIED_/iu.test(key))).toBe(false)
    expect(JSON.stringify(item.env)).not.toContain('inherited-storage-secret')
  }
})

it('uses an isolated preview scope only for current accounts with product-pipeline access', () => {
  const { load, root } = fixture()
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, 'users:\n  - name: alice\n  - name: bob\n')
  const config = load({ enabled: true, previewOnly: true, root: join(root, 'data'), tokenFile: 'admin.key',
    tenantPatch: '@runtime', tenantPrincipals: [`preview-${productScope({ name: 'alice' })}`],
    environment: 'staging', url: 'http://127.0.0.1:9490/' })
  const patch = config.unifiedStorage!.tenantPatch
  expect(patch).toBe(join(config.repoRoot, 'storage', 'unified-storage-preview.patch.yml'))
  mkdirSync(join(config.repoRoot, 'storage'))
  writeFileSync(patch, '[]\n')
  const launch = (user: string, rolePatches: string[] = []) => {
    const home = join(config.tenantRoot, user)
    return tenantLaunch({ ...config, usersFile }, { user, home, port: 31000 }, resolveTenantManagedRoots(home),
      { rolePatches, isAdmin: false }, 'fixture')
  }
  const selected = launch('alice')
  expect(selected.args).toContain(patch)
  expect(selected.env.DSH_UNIFIED_TENANT_ID).toBe(`preview-${productScope({ name: 'alice' })}`)
  expect(selected.env.DSH_GATEWAY_TENANT_SCOPE).toBe(productScope({ name: 'alice' }))
  const signature = launchSignature(selected.args, selected.env)
  expect(launchSignature(selected.args, { ...selected.env, DSH_UNIFIED_TENANT_ID: 'preview-other' })).not.toBe(signature)
  expect(launch('bob').args).not.toContain(patch)

  const denied = join(root, 'denied.yml')
  writeFileSync(denied, '- id: ui-product-pipeline\n  disabled: true\n- id: tool-product-pipeline\n  disabled: true\n- id: product-pipeline\n  disabled: true\n')
  expect(launch('alice', [denied]).args).not.toContain(patch)
  writeFileSync(denied, '- id: product-pipeline\n  disabled: true\n')
  expect(launch('alice', [denied]).args).not.toContain(patch)
})
