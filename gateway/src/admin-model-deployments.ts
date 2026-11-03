/** Publish immutable model policies to explicit tenants without granting features. */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { assertAdmin } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import { modelSecretFile, readModelPolicy } from './admin-models.ts'
import type { GatewayConfig } from './config.ts'
import { isValidUsername, loadUsers } from './users.ts'
import { readTenantDeployments, validateTenantDeploymentAssets, validateTenantDeployments, validateTenantGatewayCli, type TenantAssignment, type TenantDeploymentRegistry } from './tenant-deployments.ts'

export const tenantDeploymentsFile = (config: GatewayConfig): string => config.tenantDeploymentsFile ?? join(dirname(config.consoleSettingsFile), 'tenant-deployments.json')

function locked<T>(file: string, action: () => T): T {
  const protectedDirectory = join(dirname(file), 'model-policies')
  mkdirSync(protectedDirectory, { recursive: true, mode: 0o700 })
  const lockFile = join(protectedDirectory, '.tenant-deployments.lock')
  let fd: number
  try { fd = openSync(lockFile, 'wx', 0o600) }
  catch { throw new Error('租户发布配置正在更新，请稍后刷新重试') }
  try { return action() } finally { closeSync(fd); unlinkSync(lockFile) }
}

function save(file: string, registry: TenantDeploymentRegistry): void {
  validateTenantDeployments(registry, { validateAssets: false })
  const temporary = join(dirname(file), 'model-policies', `.registry-${randomBytes(8).toString('hex')}.tmp`)
  try {
    writeFileSync(temporary, JSON.stringify(registry, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temporary, file)
  } finally { if (existsSync(temporary)) unlinkSync(temporary) }
}

export function deploymentPayload(config: GatewayConfig, defaultReleaseId?: string): object {
  const registry = readTenantDeployments(tenantDeploymentsFile(config))
  if (registry !== undefined && resolve(registry.tenantRoot) !== resolve(config.tenantRoot)) throw new Error('租户发布目录与网关配置不一致')
  return {
    revision: registry?.revision ?? 0,
    tenants: [...loadUsers(config.usersFile).values()].map(user => ({
      name: user.name, displayName: user.displayName ?? '', homeExists: existsSync(join(config.tenantRoot, user.name)),
      assignment: registry?.assignments[user.name] ?? null,
    })),
    releases: Object.keys(registry?.releases ?? {}).map(id => ({ id })),
    policies: Object.entries(registry?.policies ?? {}).map(([id, policy]) => {
      const text = readFileSync(policy.file)
      if (createHash('sha256').update(text).digest('hex') !== policy.sha256) throw new Error('已发布模型策略校验失败')
      return { id, routes: (JSON.parse(text.toString('utf8')) as { routes: unknown }).routes }
    }),
    defaultReleaseId: defaultReleaseId && registry?.releases[defaultReleaseId] ? defaultReleaseId : null,
    newTenantDefault: registry?.defaults.newTenants ?? null,
    legacyDefault: registry?.defaults.newTenants == null,
  }
}

function approvedDefaultRelease(registry: TenantDeploymentRegistry, defaultReleaseId: string | undefined): string {
  if (!defaultReleaseId || !registry.releases[defaultReleaseId]) throw new Error('缺少已验证的正式默认运行版本')
  return defaultReleaseId
}

function publicationRegistry(config: GatewayConfig, file: string): TenantDeploymentRegistry {
  const registry = readTenantDeployments(file, { validateAssets: false })
  if (registry === undefined) throw new Error('版本尚未登记或验证')
  if (resolve(registry.tenantRoot) !== resolve(config.tenantRoot)) throw new Error('租户发布目录与网关配置不一致')
  return registry
}

/** Save one policy snapshot and validate every selected runtime before switching assignments. */
function publishSnapshot(config: GatewayConfig, file: string, registry: TenantDeploymentRegistry,
  update: (policyRevision: string) => TenantDeploymentRegistry): string {
  const policy = readModelPolicy(config)
  if (Object.values(policy.routes).some(route => route !== null) && !existsSync(modelSecretFile(config))) throw new Error('请先配置模型密钥')
  const content = JSON.stringify(policy) + '\n'
  const sha256 = createHash('sha256').update(content).digest('hex')
  const policyRevision = `policy-${sha256.slice(0, 32)}-${randomBytes(8).toString('hex')}`
  const snapshot = join(dirname(file), 'model-policies', `${policyRevision}.json`)
  const credential = join(dirname(file), 'model-credentials', `${policyRevision}.key`)
  mkdirSync(dirname(snapshot), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(credential), { recursive: true, mode: 0o700 })
  let saved = false
  let snapshotWritten = false
  let credentialWritten = false
  try {
    writeFileSync(snapshot, content, { flag: 'wx', mode: 0o600 })
    snapshotWritten = true
    if (existsSync(modelSecretFile(config))) {
      writeFileSync(credential, readFileSync(modelSecretFile(config)), { flag: 'wx', mode: 0o600 })
      credentialWritten = true
    }
    const updated = update(policyRevision)
    const next: TenantDeploymentRegistry = { ...updated, revision: registry.revision + 1,
      policies: { ...registry.policies, [policyRevision]: { file: snapshot, sha256, keyFile: credential } } }
    const selected = [...Object.values(next.assignments), ...(next.defaults.newTenants ? [next.defaults.newTenants] : [])]
      .filter(assignment => assignment.policyRevision === policyRevision)
    for (const releaseId of new Set(selected.map(assignment => assignment.releaseId))) {
      const verified = validateTenantDeploymentAssets(next, releaseId, policyRevision)
      validateTenantGatewayCli(verified.releases[releaseId]!, config.dshCli ?? join(config.repoRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
    }
    save(file, next)
    saved = true
    return policyRevision
  } finally {
    if (!saved) {
      if (snapshotWritten) unlinkSync(snapshot)
      if (credentialWritten) unlinkSync(credential)
    }
  }
}

export function publishModelPolicy(config: GatewayConfig, actor: string, tenant: unknown, releaseId: unknown): TenantAssignment {
  assertAdmin(config, actor)
  if (typeof tenant !== 'string' || !loadUsers(config.usersFile).has(tenant)) throw new Error('请选择已有租户')
  if (typeof releaseId !== 'string') throw new Error('请选择已登记版本')
  const file = tenantDeploymentsFile(config)
  return locked(file, () => {
    const registry = readTenantDeployments(file)
    if (registry === undefined || registry.releases[releaseId] === undefined) throw new Error('版本尚未登记或验证')
    if (resolve(registry.tenantRoot) !== resolve(config.tenantRoot)) throw new Error('租户发布目录与网关配置不一致')
    const policy = readModelPolicy(config)
    if (Object.values(policy.routes).some(route => route !== null) && !existsSync(modelSecretFile(config))) throw new Error('请先配置模型密钥')
    const content = JSON.stringify(policy) + '\n'
    const sha256 = createHash('sha256').update(content).digest('hex')
    // A publication owns both its route snapshot and credential reference.
    // Rotating the draft credential must never change an older assignment.
    const policyRevision = `policy-${sha256.slice(0, 32)}-${randomBytes(8).toString('hex')}`
    const snapshot = join(dirname(file), 'model-policies', `${policyRevision}.json`)
    const credential = join(dirname(file), 'model-credentials', `${policyRevision}.key`)
    mkdirSync(dirname(snapshot), { recursive: true })
    mkdirSync(dirname(credential), { recursive: true, mode: 0o700 })
    writeFileSync(snapshot, content, { flag: 'wx', mode: 0o600 })
    if (existsSync(modelSecretFile(config))) writeFileSync(credential, readFileSync(modelSecretFile(config)), { flag: 'wx', mode: 0o600 })
    const assignment = { releaseId, policyRevision }
    save(file, { ...registry, revision: registry.revision + 1,
      policies: { ...registry.policies, [policyRevision]: { file: snapshot, sha256, keyFile: credential } },
      assignments: { ...registry.assignments, [tenant]: assignment } })
    appendAudit(config, { actor, action: 'models.publish', target: tenant, summary: `assigned ${releaseId} / ${policyRevision}` })
    return assignment
  })
}

/** Publish saved model choices to all users and set the approved first-launch default. */
export function publishAllModelPolicy(config: GatewayConfig, actor: string, defaultReleaseId: string | undefined): TenantAssignment {
  assertAdmin(config, actor)
  const file = tenantDeploymentsFile(config)
  return locked(file, () => {
    const registry = publicationRegistry(config, file)
    const releaseId = approvedDefaultRelease(registry, defaultReleaseId)
    const users = loadUsers(config.usersFile)
    const policyRevision = publishSnapshot(config, file, registry, revision => {
      const assignments = { ...registry.assignments }
      for (const tenant of users.keys()) {
        assignments[tenant] = { releaseId: registry.assignments[tenant]?.releaseId ?? releaseId, policyRevision: revision }
      }
      return { ...registry, assignments, defaults: { newTenants: { releaseId, policyRevision: revision } } }
    })
    appendAudit(config, { actor, action: 'models.publish', target: 'all', summary: `published model policy ${policyRevision} to ${users.size} users; retained assigned runtimes; new tenants use ${releaseId}` })
    return { releaseId, policyRevision }
  })
}

/** Called only before first home creation. Existing unassigned homes keep legacy. */
export function assignNewTenantDefault(config: GatewayConfig, tenant: string, home: string): void {
  if (existsSync(home)) return
  const file = tenantDeploymentsFile(config)
  const current = readTenantDeployments(file, { validateAssets: false })
  if (current !== undefined) {
    const canonical = (path: string): string => {
      const value = realpathSync.native(path)
      return process.platform === 'win32' ? value.toLowerCase() : value
    }
    if (!isValidUsername(tenant) || !loadUsers(config.usersFile).has(tenant)
      || canonical(current.tenantRoot) !== canonical(config.tenantRoot)
      || canonical(dirname(home)) !== canonical(config.tenantRoot)
      || resolve(home) !== resolve(config.tenantRoot, tenant)) throw new Error('新租户发布目录与网关配置不一致')
  }
  if (current === undefined || current.assignments[tenant] !== undefined || current.defaults.newTenants === null) return
  locked(file, () => {
    const registry = readTenantDeployments(file, { validateAssets: false })!
    if (existsSync(home) || registry.assignments[tenant] !== undefined || registry.defaults.newTenants === null) return
    const selected = registry.defaults.newTenants
    // A broken canary must not block a first launch onto another approved
    // default. Validate only the assets that this new tenant would receive.
    validateTenantDeployments({ ...registry,
      releases: { [selected.releaseId]: registry.releases[selected.releaseId] },
      policies: { [selected.policyRevision]: registry.policies[selected.policyRevision] },
      assignments: { [tenant]: selected }, defaults: { newTenants: selected } })
    save(file, { ...registry, revision: registry.revision + 1,
      assignments: { ...registry.assignments, [tenant]: { ...registry.defaults.newTenants } } })
  })
}

/** Hold the deployment lock while retiring one assignment and applying account deletion. */
export function withTenantModelAssignmentRemoved<T>(config: GatewayConfig, tenant: string, action: () => T): T {
  if (!isValidUsername(tenant)) throw new Error('租户账号名称无效')
  const file = tenantDeploymentsFile(config)
  return locked(file, () => {
    if (!loadUsers(config.usersFile).has(tenant)) throw new Error(`没有用户 ${JSON.stringify(tenant)}`)
    const registry = readTenantDeployments(file, { validateAssets: false })
    // A missing registry is the supported legacy deployment mode.
    if (registry === undefined) return action()
    if (resolve(registry.tenantRoot) !== resolve(config.tenantRoot)) {
      throw new Error('租户发布目录与网关配置不一致')
    }
    if (!Object.hasOwn(registry.assignments, tenant)) return action()
    const assignments = { ...registry.assignments }
    delete assignments[tenant]
    save(file, { ...registry, revision: registry.revision + 1, assignments })
    try {
      return action()
    } catch (deleteError) {
      try {
        save(file, registry)
      } catch (restoreError) {
        const describe = (error: unknown): string => error instanceof Error ? error.message : String(error)
        throw new AggregateError([deleteError, restoreError],
          `user deletion failed (${describe(deleteError)}); deployment registry restoration also failed (${describe(restoreError)})`)
      }
      throw deleteError
    }
  })
}
