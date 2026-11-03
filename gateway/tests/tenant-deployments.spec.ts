import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readTenantDeployments, resolveTenantLaunch, validateTenantDeployments, type TenantDeploymentRegistry } from '../src/tenant-deployments.ts'

const roots: string[] = []

function hash(file: string): string { return createHash('sha256').update(readFileSync(file)).digest('hex') }

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tenant-deployments-')))
  roots.push(root)
  const tenantRoot = join(root, 'tenants')
  const home = join(tenantRoot, 'alice')
  const releaseRoot = join(root, 'release')
  const policyRoot = join(root, 'release-policy-snapshots')
  const sourceRoot = join(root, 'gateway')
  const stateRoot = join(root, 'state')
  for (const dir of [tenantRoot, home, releaseRoot, policyRoot, join(releaseRoot, 'roles'), sourceRoot,
    join(sourceRoot, 'roles'), join(sourceRoot, 'admin-overlays'), stateRoot]) mkdirSync(dir, { recursive: true })
  const sourceCli = join(sourceRoot, 'legacy-cli.js')
  const cli = join(releaseRoot, 'bin.js')
  const sourcePolicy = join(sourceRoot, 'model-selection-policy.cordis.patch.yml')
  const sourceAdmin = join(sourceRoot, 'admin-surfaces.cordis.patch.yml')
  const targetPolicy = join(policyRoot, 'model-selection-policy.cordis.patch.yml')
  const targetAdmin = join(policyRoot, 'admin-surfaces.cordis.patch.yml')
  const rolePatch = join(sourceRoot, 'roles', 'member.cordis.patch.yml')
  const adminRolePatch = join(sourceRoot, 'roles', 'admin.cordis.patch.yml')
  const targetRolePatch = join(releaseRoot, 'roles', 'member.cordis.patch.yml')
  const targetAdminRolePatch = join(releaseRoot, 'roles', 'admin.cordis.patch.yml')
  const generatedRolePatch = join(sourceRoot, 'admin-overlays', 'member.cordis.patch.yml')
  const modelRoutingFile = join(stateRoot, 'model-routing.json')
  const keyFile = join(stateRoot, '.qianwen-api-key')
  const deploymentsFile = join(stateRoot, 'tenant-deployments.json')
  for (const [file, contents] of [
    [sourceCli, 'legacy-cli'], [cli, 'release-cli'], [sourcePolicy, 'legacy-model-policy'],
    [sourceAdmin, 'legacy-admin-policy'], [targetPolicy, 'release-model-policy'],
    [targetAdmin, 'release-admin-policy'], [rolePatch, 'member-role-policy'], [adminRolePatch, 'admin-role-policy'],
    [targetRolePatch, 'release-member-role-policy'], [targetAdminRolePatch, 'release-admin-role-policy'],
    [generatedRolePatch, 'live-generated-role-policy'], [modelRoutingFile, '{"route":"release"}'],
  ] as const) writeFileSync(file, contents)
  const registry: TenantDeploymentRegistry = {
    version: 1,
    revision: 3,
    tenantRoot,
    releases: {
      'dsh-2026.10': {
        repoRoot: releaseRoot,
        policyRoot,
        cli,
        cliSha256: hash(cli),
        sourceCli,
        patches: {
          [sourcePolicy]: { path: targetPolicy, sha256: hash(targetPolicy) },
          [sourceAdmin]: { path: targetAdmin, sha256: hash(targetAdmin) },
          [rolePatch]: { path: targetRolePatch, sha256: hash(targetRolePatch) },
          [adminRolePatch]: { path: targetAdminRolePatch, sha256: hash(targetAdminRolePatch) },
        },
      },
    },
    policies: { 'policy-7': { file: modelRoutingFile, sha256: hash(modelRoutingFile), keyFile } },
    assignments: { alice: { releaseId: 'dsh-2026.10', policyRevision: 'policy-7' } },
    defaults: { newTenants: { releaseId: 'dsh-2026.10', policyRevision: 'policy-7' } },
  }
  writeFileSync(deploymentsFile, JSON.stringify(registry))
  const args = [sourceCli, 'web', '--patch', sourcePolicy, '--patch', rolePatch, '--patch', generatedRolePatch, '--patch', sourceAdmin, '--no-open']
  const env: NodeJS.ProcessEnv = {
    DSH_HOME: home,
    DSH_TENANT_ROOT: join(home, 'workspaces'),
    DSH_TENANT_WORKSPACES_ROOT: join(home, 'workspaces'),
    DSH_TENANT_SCRATCH_ROOT: join(home, 'scratch'),
    DSH_TENANT_RETIRED_ROOT: join(home, 'retired-workspaces'),
    DSH_PERMISSION_MODE: 'ask',
    DSH_MODEL_ROUTING_FILE: join(stateRoot, 'legacy-routing.json'),
    DSH_QIANWEN_KEY_FILE: join(stateRoot, 'legacy-key'),
    DSH_GATEWAY_ADMIN: 'false',
  }
  return { root, tenantRoot, home, releaseRoot, policyRoot, sourceRoot, sourceCli, sourcePolicy, sourceAdmin, targetPolicy, targetAdmin,
    rolePatch, adminRolePatch, targetRolePatch, targetAdminRolePatch, generatedRolePatch, modelRoutingFile, keyFile, deploymentsFile,
    registry, args, env, cwd: sourceRoot, stateRoot }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('tenant deployment registry and launch resolver', () => {
  it('maps assigned tenant CLI, fixed patches, cwd and policy paths while preserving role patches and tenant environment', () => {
    const f = fixture()
    const result = resolveTenantLaunch({ deploymentsFile: f.deploymentsFile, tenantRoot: f.tenantRoot, user: 'alice', home: f.home,
      args: f.args, env: f.env, cwd: f.cwd })

    expect(result.args).toEqual([f.registry.releases['dsh-2026.10']!.cli, 'web', '--patch', f.targetPolicy,
      '--patch', f.targetRolePatch, '--patch', f.generatedRolePatch, '--patch', f.targetAdmin, '--no-open'])
    expect(result.cwd).toBe(f.releaseRoot)
    expect(result.deployment).toEqual({ releaseId: 'dsh-2026.10', policyRevision: 'policy-7' })
    expect(result.env).toMatchObject({
      DSH_HOME: f.home,
      DSH_TENANT_ROOT: join(f.home, 'workspaces'),
      DSH_TENANT_WORKSPACES_ROOT: join(f.home, 'workspaces'),
      DSH_TENANT_SCRATCH_ROOT: join(f.home, 'scratch'),
      DSH_TENANT_RETIRED_ROOT: join(f.home, 'retired-workspaces'),
      DSH_PERMISSION_MODE: 'ask',
      DSH_GATEWAY_ADMIN: 'false',
      DSH_MODEL_ROUTING_FILE: f.modelRoutingFile,
      DSH_QIANWEN_KEY_FILE: f.keyFile,
      DSH_TENANT_DEPLOYMENTS_FILE: f.deploymentsFile,
      DSH_TENANT_RELEASE_ID: 'dsh-2026.10',
      DSH_MODEL_POLICY_REVISION: 'policy-7',
    })
    expect(f.env.DSH_MODEL_ROUTING_FILE).not.toBe(f.modelRoutingFile)
  })

  it('maps the selected registered admin/member role patch without requiring the other role target', () => {
    const f = fixture()
    const args = f.args.map(arg => arg === f.rolePatch ? f.adminRolePatch : arg)
    const launch = resolveTenantLaunch({ deploymentsFile: f.deploymentsFile, tenantRoot: f.tenantRoot, user: 'alice', home: f.home,
      args, env: f.env, cwd: f.cwd })
    expect(launch.args).toContain(f.targetAdminRolePatch)
    expect(launch.args).not.toContain(f.targetRolePatch)
    expect(launch.args).toContain(f.generatedRolePatch)
  })

  it('passes unassigned tenants through exactly and does not apply the new tenant default to an existing home', () => {
    const f = fixture()
    const args = [...f.args]
    const env = { ...f.env }
    mkdirSync(join(f.tenantRoot, 'bob'))
    const launch = resolveTenantLaunch({ deploymentsFile: f.deploymentsFile, tenantRoot: f.tenantRoot, user: 'bob',
      home: join(f.tenantRoot, 'bob'), args, env, cwd: f.cwd })
    expect(launch.args).toBe(args)
    expect(launch.env).toBe(env)
    expect(launch.cwd).toBe(f.cwd)
    expect(launch).not.toHaveProperty('deployment')
    expect(env).not.toHaveProperty('DSH_TENANT_RELEASE_ID')
    expect(env.DSH_MODEL_ROUTING_FILE).toBe(f.env.DSH_MODEL_ROUTING_FILE)
  })

  it('isolates broken release and policy assets from unassigned tenants and other assignments', () => {
    const f = fixture()
    const otherHome = join(f.tenantRoot, 'carol')
    mkdirSync(otherHome)
    const otherReleaseRoot = join(f.root, 'release-other')
    const otherPolicyRoot = join(f.root, 'release-other-policies')
    mkdirSync(otherReleaseRoot)
    mkdirSync(otherPolicyRoot)
    const otherCli = join(otherReleaseRoot, 'bin.js')
    const otherTargetPolicy = join(otherPolicyRoot, 'model-selection-policy.cordis.patch.yml')
    const otherTargetAdmin = join(otherPolicyRoot, 'admin-surfaces.cordis.patch.yml')
    const otherRouting = join(f.stateRoot, 'other-model-routing.json')
    for (const [file, content] of [[otherCli, 'other-release-cli'], [otherTargetPolicy, 'other-release-policy'],
      [otherTargetAdmin, 'other-release-admin'], [otherRouting, '{"route":"other"}']] as const) writeFileSync(file, content)
    const registry = structuredClone(f.registry) as any
    registry.releases['dsh-other'] = {
      repoRoot: otherReleaseRoot,
      policyRoot: otherPolicyRoot,
      cli: otherCli,
      cliSha256: hash(otherCli),
      sourceCli: f.sourceCli,
      patches: {
        [f.sourcePolicy]: { path: otherTargetPolicy, sha256: hash(otherTargetPolicy) },
        [f.sourceAdmin]: { path: otherTargetAdmin, sha256: hash(otherTargetAdmin) },
      },
    }
    registry.policies['policy-other'] = { file: otherRouting, sha256: hash(otherRouting), keyFile: f.keyFile }
    registry.assignments.carol = { releaseId: 'dsh-other', policyRevision: 'policy-other' }
    writeFileSync(f.deploymentsFile, JSON.stringify(registry))

    writeFileSync(f.modelRoutingFile, 'tampered policy for alice')
    writeFileSync(f.registry.releases['dsh-2026.10']!.cli, 'tampered release for alice')

    const unassignedArgs = [...f.args]
    const unassignedEnv = { ...f.env, DSH_HOME: join(f.tenantRoot, 'bob') }
    mkdirSync(unassignedEnv.DSH_HOME!)
    const unassigned = resolveTenantLaunch({ deploymentsFile: f.deploymentsFile, tenantRoot: f.tenantRoot, user: 'bob',
      home: unassignedEnv.DSH_HOME!, args: unassignedArgs, env: unassignedEnv, cwd: f.cwd })
    expect(unassigned.args).toBe(unassignedArgs)
    expect(unassigned.env).toBe(unassignedEnv)

    const otherEnv = { ...f.env, DSH_HOME: otherHome }
    const other = resolveTenantLaunch({ deploymentsFile: f.deploymentsFile, tenantRoot: f.tenantRoot, user: 'carol',
      home: otherHome, args: f.args, env: otherEnv, cwd: f.cwd })
    expect(other.args[0]).toBe(otherCli)
    expect(other.env.DSH_MODEL_ROUTING_FILE).toBe(otherRouting)
    expect(() => readTenantDeployments(f.deploymentsFile)).toThrow(/SHA-256/u)
  })

  it('is idempotent after a supervisor has already resolved the assigned launch', () => {
    const f = fixture()
    const first = resolveTenantLaunch({ deploymentsFile: f.deploymentsFile, tenantRoot: f.tenantRoot, user: 'alice', home: f.home,
      args: f.args, env: f.env, cwd: f.cwd })
    const second = resolveTenantLaunch({ deploymentsFile: f.deploymentsFile, tenantRoot: f.tenantRoot, user: 'alice', home: f.home,
      args: first.args, env: first.env, cwd: first.cwd })
    expect(second.args).toBe(first.args)
    expect(second.env).toBe(first.env)
    expect(second.cwd).toBe(first.cwd)
    expect(second.deployment).toEqual(first.deployment)
  })

  it('supports an absent registry as legacy pass-through and reports malformed registry JSON', () => {
    const f = fixture()
    const missing = resolveTenantLaunch({ deploymentsFile: join(f.stateRoot, 'missing.json'), tenantRoot: f.tenantRoot, user: 'alice', home: f.home,
      args: f.args, env: f.env, cwd: f.cwd })
    expect(missing.args).toBe(f.args)
    expect(missing.env).toBe(f.env)
    writeFileSync(f.deploymentsFile, '{bad-json')
    expect(() => readTenantDeployments(f.deploymentsFile)).toThrow(/valid JSON/u)
  })

  it('allows release registration before the first policy is published', () => {
    const f = fixture()
    const registry = structuredClone(f.registry)
    registry.policies = {}
    registry.assignments = {}
    registry.defaults.newTenants = null
    expect(validateTenantDeployments(registry).policies).toEqual({})
  })

  it('rejects corrupt release, policy and patch hashes and requires policyRoot for external snapshots', () => {
    const f = fixture()
    const releaseCli = f.registry.releases['dsh-2026.10']!.cli
    writeFileSync(releaseCli, 'tampered release CLI')
    expect(() => validateTenantDeployments(f.registry)).toThrow(/SHA-256/u)
    writeFileSync(releaseCli, 'release-cli')

    writeFileSync(f.modelRoutingFile, 'tampered routing policy')
    expect(() => validateTenantDeployments(f.registry)).toThrow(/SHA-256/u)
    writeFileSync(f.modelRoutingFile, '{"route":"release"}')

    writeFileSync(f.targetPolicy, 'tampered')
    expect(() => validateTenantDeployments(f.registry)).toThrow(/SHA-256/u)
    writeFileSync(f.targetPolicy, 'release-model-policy')

    const missingPolicyRoot = structuredClone(f.registry) as unknown as Record<string, any>
    delete missingPolicyRoot.releases['dsh-2026.10'].policyRoot
    expect(() => validateTenantDeployments(missingPolicyRoot)).toThrow(/repoRoot or policyRoot/u)
  })

  it('rejects path traversal, homes outside the registry root, and unknown policyRoot patches', () => {
    const f = fixture()
    const traversal = structuredClone(f.registry) as unknown as Record<string, any>
    traversal.releases['dsh-2026.10'].patches[`${f.sourceRoot}${sep}..${sep}escape.patch.yml`] = {
      path: f.targetPolicy, sha256: hash(f.targetPolicy),
    }
    expect(() => validateTenantDeployments(traversal)).toThrow(/traversal/u)
    const outsideHome = join(f.root, 'alice')
    mkdirSync(outsideHome)
    expect(() => resolveTenantLaunch({ deploymentsFile: f.deploymentsFile, tenantRoot: f.tenantRoot, user: 'alice',
      home: outsideHome, args: f.args, env: f.env, cwd: f.cwd })).toThrow(/direct child/u)

    const unknownPolicyPatch = join(f.sourceRoot, 'unknown-policy.cordis.patch.yml')
    writeFileSync(unknownPolicyPatch, 'unexpected')
    const launch = [...f.args, '--patch', unknownPolicyPatch]
    expect(() => resolveTenantLaunch({ deploymentsFile: f.deploymentsFile, tenantRoot: f.tenantRoot, user: 'alice', home: f.home,
      args: launch, env: f.env, cwd: f.cwd })).toThrow(/unmapped patch inside immutable policyRoot/u)
  })

  it('rejects a registry reached through a reparse point', () => {
    const f = fixture()
    const link = join(f.root, 'linked-tenant-root')
    try { symlinkSync(f.tenantRoot, link, 'junction') }
    catch { return }
    const linked = structuredClone(f.registry) as unknown as Record<string, unknown>
    linked.tenantRoot = link
    expect(() => validateTenantDeployments(linked)).toThrow(/reparse point/u)
  })
})
