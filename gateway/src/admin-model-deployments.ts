/** Publish immutable model policies to explicit tenants without granting features. */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { assertAdmin } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import { atomicWrite, modelSecretFile, readModelPolicy, type ModelPolicy, type ModelProvider } from './admin-models.ts'
import type { GatewayConfig } from './config.ts'
import { isValidUsername, loadUsers } from './users.ts'
import { readTenantDeployments, validateTenantDeploymentAssets, validateTenantDeployments, validateTenantGatewayCli, validateWindowsTenantRuntime, type TenantAssignment, type TenantDeploymentRegistry } from './tenant-deployments.ts'

export const tenantDeploymentsFile = (config: GatewayConfig): string => config.tenantDeploymentsFile ?? join(dirname(config.consoleSettingsFile), 'tenant-deployments.json')

/** Checks models advertised by live tenant processes before a registry commit. */
export type ValidateLiveConversation = (tenants: ReadonlySet<string>, route: ModelPolicy['routes']['conversation'], registryFile?: string) => void

function checkReleaseConversation(id: string, registry: TenantDeploymentRegistry, route: ModelPolicy['routes']['conversation']): void {
  const models = registry.releases[id]?.conversationModels
  const model = route === null ? undefined : `${route.provider}/${route.model}`
  if (models === undefined || (model !== undefined && !models.includes(model))) {
    throw new Error(`租户运行版本 ${id} 尚未确认支持对话模型热切换${model === undefined ? '' : `（${model}）`}`)
  }
}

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
function publishSnapshot(config: GatewayConfig, file: string, registry: TenantDeploymentRegistry, policy: ModelPolicy,
  update: (policyRevision: string) => TenantDeploymentRegistry): string {
  // Every provider that a saved route names needs its own key before publishing.
  for (const provider of new Set(Object.values(policy.routes).flatMap(route => route === null ? [] : [route.provider]))) {
    if (!existsSync(modelSecretFile(config, provider))) throw new Error('请先配置模型密钥')
  }
  const content = JSON.stringify(policy) + '\n'
  const sha256 = createHash('sha256').update(content).digest('hex')
  const policyRevision = `policy-${sha256.slice(0, 32)}-${randomBytes(8).toString('hex')}`
  const snapshot = join(dirname(file), 'model-policies', `${policyRevision}.json`)
  const credential = join(dirname(file), 'model-credentials', `${policyRevision}.key`)
  const planCredential = join(dirname(file), 'model-credentials', `${policyRevision}.qianwen-plan.key`)
  const openaiCredential = join(dirname(file), 'model-credentials', `${policyRevision}.openai-managed.key`)
  const providers = new Set(Object.values(policy.routes).flatMap(route => route === null ? [] : [route.provider]))
  mkdirSync(dirname(snapshot), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(credential), { recursive: true, mode: 0o700 })
  let saved = false
  let snapshotWritten = false
  let credentialWritten = false
  let planCredentialWritten = false
  let openaiCredentialWritten = false
  try {
    writeFileSync(snapshot, content, { flag: 'wx', mode: 0o600 })
    snapshotWritten = true
    if (existsSync(modelSecretFile(config))) {
      writeFileSync(credential, readFileSync(modelSecretFile(config)), { flag: 'wx', mode: 0o600 })
      credentialWritten = true
    }
    if (existsSync(modelSecretFile(config, 'qianwen-plan'))) {
      writeFileSync(planCredential, readFileSync(modelSecretFile(config, 'qianwen-plan')), { flag: 'wx', mode: 0o600 })
      planCredentialWritten = true
    }
    if (providers.has('openai') && existsSync(modelSecretFile(config, 'openai'))) {
      writeFileSync(openaiCredential, readFileSync(modelSecretFile(config, 'openai')), { flag: 'wx', mode: 0o600 })
      openaiCredentialWritten = true
    }
    const updated = update(policyRevision)
    const next: TenantDeploymentRegistry = { ...updated, revision: registry.revision + 1,
      policies: { ...registry.policies, [policyRevision]: { file: snapshot, sha256, keyFile: credential,
        ...(planCredentialWritten ? { planKeyFile: planCredential } : {}),
        ...(openaiCredentialWritten ? { openaiKeyFile: openaiCredential } : {}) } } }
    const selected = [...Object.values(next.assignments), ...(next.defaults.newTenants ? [next.defaults.newTenants] : [])]
      .filter(assignment => assignment.policyRevision === policyRevision)
    for (const releaseId of new Set(selected.map(assignment => assignment.releaseId))) {
      const verified = validateTenantDeploymentAssets(next, releaseId, policyRevision)
      if (process.platform === 'win32') validateWindowsTenantRuntime(releaseId, verified.releases[releaseId]!)
      validateTenantGatewayCli(verified.releases[releaseId]!, config.dshCli ?? join(config.repoRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
    }
    save(file, next)
    saved = true
    return policyRevision
  } finally {
    if (!saved) {
      if (snapshotWritten) unlinkSync(snapshot)
      if (credentialWritten) unlinkSync(credential)
      if (planCredentialWritten) unlinkSync(planCredential)
      if (openaiCredentialWritten) unlinkSync(openaiCredential)
    }
  }
}

export function publishModelPolicy(config: GatewayConfig, actor: string, tenant: unknown, releaseId: unknown,
  validateLive?: ValidateLiveConversation): TenantAssignment {
  assertAdmin(config, actor)
  if (typeof tenant !== 'string' || !loadUsers(config.usersFile).has(tenant)) throw new Error('请选择已有租户')
  if (typeof releaseId !== 'string') throw new Error('请选择已登记版本')
  const file = tenantDeploymentsFile(config)
  return locked(file, () => {
    const registry = readTenantDeployments(file)
    if (registry === undefined || registry.releases[releaseId] === undefined) throw new Error('版本尚未登记或验证')
    if (resolve(registry.tenantRoot) !== resolve(config.tenantRoot)) throw new Error('租户发布目录与网关配置不一致')
    const previous = registry.assignments[tenant]
    if (previous !== undefined && previous.releaseId !== releaseId) throw new Error('模型发布不能更改租户运行版本')
    validateTenantGatewayCli(registry.releases[releaseId]!, config.dshCli ?? join(config.repoRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
    const policy = readModelPolicy(config)
    const route = policy.routes.conversation
    if (validateLive !== undefined || route !== null) checkReleaseConversation(releaseId, registry, route)
    validateLive?.(new Set([tenant]), route, file)
    const policyRevision = publishSnapshot(config, file, registry, policy, revision => ({ ...registry,
      assignments: { ...registry.assignments, [tenant]: { releaseId, policyRevision: revision } },
    }))
    const assignment = { releaseId, policyRevision }
    appendAudit(config, { actor, action: 'models.publish', target: tenant, summary: `assigned ${releaseId} / ${policyRevision}` })
    return assignment
  })
}

/** Result of publishing in the registry-less (legacy) deployment mode. */
export type LegacyPublication = { legacy: true; routes: ModelPolicy['routes'] }

/** Legacy key files by provider, the same names the supervisor hands to every legacy tenant. */
function legacyKeyFile(config: GatewayConfig, provider: ModelProvider): string {
  return join(dirname(config.consoleSettingsFile), provider === 'qianwen' ? '.qianwen-api-key' : provider === 'qianwen-plan' ? '.qianwen-plan-api-key' : '.openai-managed-api-key')
}

/**
 * Apply the saved draft to the files legacy tenants read: the routing file and the
 * key of every provider a route names. The previous files are kept under
 * model-publish-backups so one publish can be undone by copying them back.
 */
function publishLegacyModelPolicy(config: GatewayConfig, actor: string, policy: ModelPolicy): LegacyPublication {
  const providers = [...new Set(Object.values(policy.routes).flatMap(route => route === null ? [] : [route.provider]))]
  for (const provider of providers) {
    if (!existsSync(modelSecretFile(config, provider))) throw new Error('请先配置模型密钥')
  }
  const root = dirname(config.consoleSettingsFile)
  const routingFile = join(root, 'model-routing.json')
  const targets = [routingFile, ...providers.map(provider => legacyKeyFile(config, provider))]
  const backup = join(root, 'model-publish-backups', new Date().toISOString().replace(/[:.]/gu, '-'))
  mkdirSync(backup, { recursive: true, mode: 0o700 })
  for (const target of targets) {
    if (existsSync(target)) writeFileSync(join(backup, basename(target)), readFileSync(target), { mode: 0o600 })
  }
  // Keys first: a route must never name a provider whose key is not in place yet.
  for (const provider of providers) atomicWrite(legacyKeyFile(config, provider), readFileSync(modelSecretFile(config, provider)))
  atomicWrite(routingFile, JSON.stringify(policy) + '\n')
  const named = Object.entries(policy.routes).filter(([, route]) => route !== null).map(([slot, route]) => `${slot}=${route!.provider}/${route!.model}`)
  appendAudit(config, { actor, action: 'models.publish', target: 'legacy', summary: `published to legacy tenants: ${named.length === 0 ? 'inherited routes only' : named.join(', ')}` })
  return { legacy: true, routes: policy.routes }
}

/** Publish saved model choices to all users and set the approved first-launch default. */
export function publishAllModelPolicy(config: GatewayConfig, actor: string, defaultReleaseId: string | undefined,
  validateLive?: ValidateLiveConversation): TenantAssignment | LegacyPublication {
  assertAdmin(config, actor)
  const file = tenantDeploymentsFile(config)
  return locked(file, () => {
    // Without a registry every tenant runs the legacy way: it reads the routing
    // file and the key files next to the console settings at call time.
    const users = loadUsers(config.usersFile)
    const policy = readModelPolicy(config)
    if (Object.values(policy.routes).some(route => route?.provider === 'openai')) {
      throw new Error('OpenAI 托管池仅支持逐租户手动分配')
    }
    if (readTenantDeployments(file, { validateAssets: false }) === undefined) {
      validateLive?.(new Set(users.keys()), policy.routes.conversation)
      return publishLegacyModelPolicy(config, actor, policy)
    }
    const registry = publicationRegistry(config, file)
    const releaseId = approvedDefaultRelease(registry, defaultReleaseId)
    const route = policy.routes.conversation
    if (validateLive !== undefined || route !== null) {
      const affectedReleases = new Set([releaseId, ...Array.from(users.keys(), user => registry.assignments[user]?.releaseId ?? releaseId)])
      for (const id of affectedReleases) checkReleaseConversation(id, registry, route)
    }
    validateLive?.(new Set(users.keys()), route, file)
    const policyRevision = publishSnapshot(config, file, registry, policy, revision => {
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
    const verified = validateTenantDeployments({ ...registry,
      releases: { [selected.releaseId]: registry.releases[selected.releaseId] },
      policies: { [selected.policyRevision]: registry.policies[selected.policyRevision] },
      assignments: { [tenant]: selected }, defaults: { newTenants: selected } })
    const release = verified.releases[selected.releaseId]!
    validateTenantGatewayCli(release, config.dshCli ?? join(config.repoRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
    if (process.platform === 'win32') validateWindowsTenantRuntime(selected.releaseId, release)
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
