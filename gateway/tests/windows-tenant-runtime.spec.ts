import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveTenantLaunch, validateWindowsTenantRuntime, type TenantDeploymentRegistry } from '../src/tenant-deployments.ts'

const roots: string[] = []
const capability = '/*! @dsh-capability cua-windows-gateway-deny-v2 */'

function write(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return createHash('sha256').update(content).digest('hex')
}

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'gateway-windows-cua-')))
  roots.push(root)
  const tenantRoot = join(root, 'tenants')
  const home = join(tenantRoot, 'alice')
  mkdirSync(home, { recursive: true })
  const repoRoot = join(root, 'release')
  const scope = join(repoRoot, 'node_modules', '@deepseek-ai')
  const cli = join(scope, 'dsh', 'lib', 'bin.js')
  const cliSha256 = write(cli, '// DSH CLI')
  const web = join(scope, 'dsh-web-app')
  write(join(web, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-web-app' }))
  const file = join(root, 'policy.json')
  const sha256 = write(file, '{}')
  const deploymentsFile = join(root, 'tenant-deployments.json')
  const registry: TenantDeploymentRegistry = {
    version: 1, revision: 1, tenantRoot,
    releases: { stable: { repoRoot, cli, cliSha256, patches: {} } },
    policies: { current: { file, sha256, keyFile: join(root, 'key') } },
    assignments: { alice: { releaseId: 'stable', policyRevision: 'current' } },
    defaults: { newTenants: null },
  }
  write(deploymentsFile, JSON.stringify(registry))
  const input = { deploymentsFile, tenantRoot, user: 'alice', home, args: [cli, 'web'], env: {}, cwd: repoRoot }
  function install(parent: string, bundle?: string) {
    const dir = join(parent, 'node_modules', '@deepseek-ai', 'dsh-cua-windows')
    write(join(dir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-cua-windows', type: 'module',
      exports: { '.': { default: './lib/index.js' }, './package.json': './package.json' },
    }))
    write(join(dir, 'src', 'native-runtime.ts'), capability)
    const entry = join(dir, 'lib', 'index.js')
    if (bundle !== undefined) write(entry, bundle)
    return entry
  }
  return { input, install, web, repoRoot, registry }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('preflights a custom CLI against its installed provider without relying on the CLI filename', () => {
  const { install, repoRoot } = fixture()
  const cli = join(repoRoot, 'custom-cli.mjs')
  write(cli, '// custom entry')
  const entry = install(repoRoot, `const diagnostic = ${JSON.stringify(capability)}`)
  expect(() => validateWindowsTenantRuntime('custom', { cli, repoRoot })).toThrow(/tenant generation/i)
  write(entry, capability)
  expect(validateWindowsTenantRuntime('custom', { cli, repoRoot })).toBe(entry)
})

describe.runIf(process.platform === 'win32')('Windows tenant CUA release compatibility', () => {
  it('rejects an old Web-local bundle even when the hoisted provider and source support isolation', () => {
    const { input, install, web, repoRoot } = fixture()
    install(repoRoot, capability)
    install(web, '/*! @dsh-capability cua-windows-tenant-generation-v1 */')
    expect(() => resolveTenantLaunch(input)).toThrow(/stable.*dsh-cua-windows.*tenant generation/i)
  })

  it('accepts an isolated bundle without evaluating it and rechecks the resolved runner launch', () => {
    const { input, install, repoRoot } = fixture()
    const entry = install(repoRoot, `${capability}\r\nthrow new Error('must not evaluate plugin code')`)
    const launch = resolveTenantLaunch(input)
    expect(launch.deployment?.releaseId).toBe('stable')
    write(entry, '// old runtime')
    expect(() => resolveTenantLaunch({ ...input, ...launch })).toThrow(/tenant generation/i)
  })

  it('permits an omitted optional provider but rejects an installed package with a missing entry', () => {
    const { input, repoRoot } = fixture()
    expect(resolveTenantLaunch(input).deployment?.releaseId).toBe('stable')
    expect(resolveTenantLaunch({ ...input, deploymentsFile: join(repoRoot, 'absent.json') }).args).toBe(input.args)
    const broken = fixture()
    broken.install(broken.repoRoot)
    expect(() => resolveTenantLaunch(broken.input)).toThrow(/dsh-cua-windows/i)
  })

  it('checks the actual default CLI for unassigned tenants and launches without a registry', () => {
    const { input, install, repoRoot } = fixture()
    const home = join(input.tenantRoot, 'bob')
    mkdirSync(home)
    const unassigned = { ...input, user: 'bob', home }
    const legacy = { ...input, deploymentsFile: join(repoRoot, 'absent.json') }
    const entry = install(repoRoot, '// old runtime')
    for (const launch of [unassigned, legacy]) expect(() => resolveTenantLaunch(launch)).toThrow(/tenant generation/i)
    write(entry, capability)
    for (const launch of [unassigned, legacy]) expect(resolveTenantLaunch(launch).env).toBe(input.env)
  })

  it('does not inspect the default installation when a different compatible release is assigned', () => {
    const current = fixture()
    const legacy = fixture()
    current.install(current.repoRoot, capability)
    legacy.install(legacy.repoRoot, '// old runtime')
    const sourceCli = legacy.input.args[0]!
    write(current.input.deploymentsFile, JSON.stringify({
      ...current.registry, releases: { stable: { ...current.registry.releases.stable, sourceCli } },
    }))
    const input = { ...current.input, args: legacy.input.args, cwd: legacy.repoRoot }
    expect(resolveTenantLaunch(input).cwd).toBe(current.repoRoot)
  })
})
