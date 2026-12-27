/** Instant per-tenant permissions for choosing an already-published conversation model. */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assertAdmin } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import { atomicWrite, isConfiguredConversationModel, modelSecretFile, type ModelProvider } from './admin-models.ts'
import { tenantDeploymentsFile } from './admin-model-deployments.ts'
import type { GatewayConfig } from './config.ts'
import { readTenantDeployments, validateTenantDeploymentAssets, type TenantDeploymentRegistry } from './tenant-deployments.ts'
import { isValidUsername, loadUsers } from './users.ts'
import type { Supervisor } from './supervisor.ts'

export type ConversationRoute = { provider: ModelProvider; model: string }
export type ConversationModelReasoningPolicy = {
  defaultEffort?: string
  allowedEfforts?: string[]
}
export type ConversationReasoningPolicy = {
  mode: 'locked' | 'configurable'
  defaultEffort?: string
  allowedEfforts?: string[]
  perModel?: Record<string, ConversationModelReasoningPolicy>
}
export type ConversationQuotaDefaults = {
  visible: boolean
  weeklyCredits: number | null
  fallbackModel: ConversationRoute | null
}
export type ConversationTenantQuota = {
  visible?: boolean
  weeklyCredits?: number | null
  fallbackModel?: ConversationRoute | null
}
export type ConversationTenantPermission = {
  models: ConversationRoute[] | null
  defaultModel: ConversationRoute | null
  reasoning?: ConversationReasoningPolicy | null
  fallbackModel?: ConversationRoute | null
  quota?: ConversationTenantQuota | null
}
export type ConversationModelSelection = {
  version: 1 | 2
  global: ConversationRoute[]
  reasoning?: ConversationReasoningPolicy | null
  fallbackModel?: ConversationRoute | null
  quotaDefaults?: ConversationQuotaDefaults | null
  tenants: Record<string, ConversationTenantPermission>
}

const VALID_REASONING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

type PublishedTenant = {
  registryFile?: string
  policy?: TenantDeploymentRegistry['policies'][string]
  release?: TenantDeploymentRegistry['releases'][string]
}

/** The single state file DSH reads on every conversation turn. */
export function conversationSelectionFile(config: GatewayConfig): string {
  return join(dirname(config.consoleSettingsFile), 'conversation-model-selection.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...keys, ...optional])
  return keys.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => allowed.has(key))
}

function parseEffortList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some(item => typeof item !== 'string' || !VALID_REASONING_LEVELS.has(item))) {
    throw new Error(`${label} 只能包含有效的思考档位（off/minimal/low/medium/high/xhigh/max）`)
  }
  return [...new Set(value as string[])]
}

function parseModelReasoning(value: unknown, label: string): ConversationModelReasoningPolicy {
  if (!isRecord(value) || !exactKeys(value, [], ['defaultEffort', 'allowedEfforts'])) {
    throw new Error(`${label} 格式无效`)
  }
  const result: ConversationModelReasoningPolicy = {}
  if (value.defaultEffort !== undefined) {
    if (typeof value.defaultEffort !== 'string' || !VALID_REASONING_LEVELS.has(value.defaultEffort)) {
      throw new Error(`${label} 的 defaultEffort 无效`)
    }
    result.defaultEffort = value.defaultEffort
  }
  if (value.allowedEfforts !== undefined) {
    result.allowedEfforts = parseEffortList(value.allowedEfforts, `${label} 的 allowedEfforts`)
    if (result.defaultEffort !== undefined && !result.allowedEfforts.includes(result.defaultEffort)) {
      throw new Error(`${label} 的 defaultEffort 必须包含在 allowedEfforts 中`)
    }
  }
  return result
}

function parseReasoningPolicy(value: unknown, label: string): ConversationReasoningPolicy | null {
  if (value === null) return null
  if (!isRecord(value) || !exactKeys(value, ['mode'], ['defaultEffort', 'allowedEfforts', 'perModel'])
    || (value.mode !== 'locked' && value.mode !== 'configurable')) {
    throw new Error(`${label} 格式无效`)
  }
  const base = parseModelReasoning(
    {
      ...(value.defaultEffort === undefined ? {} : { defaultEffort: value.defaultEffort }),
      ...(value.allowedEfforts === undefined ? {} : { allowedEfforts: value.allowedEfforts }),
    },
    label,
  )
  const result: ConversationReasoningPolicy = { mode: value.mode, ...base }
  if (value.perModel !== undefined) {
    if (!isRecord(value.perModel)) throw new Error(`${label} 的 perModel 格式无效`)
    const perModel: Record<string, ConversationModelReasoningPolicy> = Object.create(null) as Record<string, ConversationModelReasoningPolicy>
    for (const [modelId, rawModel] of Object.entries(value.perModel)) {
      if (!modelId.trim()) throw new Error(`${label} 的 perModel 含空模型名`)
      perModel[modelId] = parseModelReasoning(rawModel, `${label}.${modelId}`)
    }
    result.perModel = perModel
  }
  return result
}

function parseWeeklyCredits(value: unknown, label: string): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} 必须是正数或 null（不限）`)
  }
  return value
}

function parseQuotaDefaults(value: unknown): ConversationQuotaDefaults | null {
  if (value === null) return null
  if (!isRecord(value) || !exactKeys(value, ['visible', 'weeklyCredits', 'fallbackModel'])
    || typeof value.visible !== 'boolean') {
    throw new Error('全局额度默认配置格式无效')
  }
  return {
    visible: value.visible,
    weeklyCredits: parseWeeklyCredits(value.weeklyCredits, '全局 weeklyCredits'),
    fallbackModel: optionalRoute(value.fallbackModel, '全局 fallbackModel'),
  }
}

function parseTenantQuota(value: unknown, tenant: string): ConversationTenantQuota | null {
  if (value === null) return null
  if (!isRecord(value) || !exactKeys(value, [], ['visible', 'weeklyCredits', 'fallbackModel'])) {
    throw new Error(`租户 ${tenant} 的额度配置格式无效`)
  }
  const result: ConversationTenantQuota = {}
  if (value.visible !== undefined) {
    if (typeof value.visible !== 'boolean') throw new Error(`租户 ${tenant} 的 visible 必须是布尔值`)
    result.visible = value.visible
  }
  if (value.weeklyCredits !== undefined) {
    result.weeklyCredits = parseWeeklyCredits(value.weeklyCredits, `租户 ${tenant} 的 weeklyCredits`)
  }
  if (value.fallbackModel !== undefined) {
    result.fallbackModel = optionalRoute(value.fallbackModel, `租户 ${tenant} 的 fallbackModel`)
  }
  return result
}

function hasV2Fields(selection: ConversationModelSelection): boolean {
  if (selection.reasoning !== undefined || selection.fallbackModel !== undefined || selection.quotaDefaults !== undefined) {
    return true
  }
  return Object.values(selection.tenants).some(
    entry => entry.reasoning !== undefined || entry.fallbackModel !== undefined || entry.quota !== undefined,
  )
}

function route(value: unknown, label: string): ConversationRoute {
  if (!isRecord(value) || !exactKeys(value, ['provider', 'model'])
    || !isConfiguredConversationModel(value.provider, value.model)) {
    throw new Error(`${label} 只能使用已配置的对话模型`)
  }
  return { provider: value.provider, model: value.model as string }
}

function optionalRoute(value: unknown, label: string): ConversationRoute | null {
  return value === null ? null : route(value, label)
}

function routeList(value: unknown, label: string): ConversationRoute[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error(`${label} 必须是最多 100 个对话模型的列表`)
  const result = value.map((item, index) => route(item, `${label}[${String(index)}]`))
  const seen = new Set<string>()
  for (const item of result) {
    const key = `${item.provider}/${item.model}`
    if (seen.has(key)) throw new Error(`${label} 不能重复包含同一个对话模型`)
    seen.add(key)
  }
  return result
}

function parseSelection(value: unknown): ConversationModelSelection {
  if (!isRecord(value) || !exactKeys(value, ['version', 'global', 'tenants'], ['reasoning', 'fallbackModel', 'quotaDefaults'])
    || (value.version !== 1 && value.version !== 2) || !isRecord(value.tenants)) {
    throw new Error('模型自选配置格式无效')
  }
  const global = routeList(value.global, 'global')
  const tenants: ConversationModelSelection['tenants'] = Object.create(null) as ConversationModelSelection['tenants']
  for (const [name, raw] of Object.entries(value.tenants)) {
    if (!isValidUsername(name) || !isRecord(raw) || !exactKeys(raw, ['models', 'defaultModel'], ['reasoning', 'fallbackModel', 'quota'])) {
      throw new Error(`租户 ${JSON.stringify(name)} 的模型权限格式无效`)
    }
    tenants[name] = {
      models: raw.models === null ? null : routeList(raw.models, `租户 ${name} 的 models`),
      defaultModel: optionalRoute(raw.defaultModel, `租户 ${name} 的 defaultModel`),
      ...(raw.reasoning === undefined ? {} : { reasoning: parseReasoningPolicy(raw.reasoning, `租户 ${name} 的思考策略`) }),
      ...(raw.fallbackModel === undefined ? {} : { fallbackModel: optionalRoute(raw.fallbackModel, `租户 ${name} 的降级模型`) }),
      ...(raw.quota === undefined ? {} : { quota: parseTenantQuota(raw.quota, name) }),
    }
  }
  const result: ConversationModelSelection = {
    version: value.version,
    global,
    tenants,
    ...(value.reasoning === undefined ? {} : { reasoning: parseReasoningPolicy(value.reasoning, '全局思考策略') }),
    ...(value.fallbackModel === undefined ? {} : { fallbackModel: optionalRoute(value.fallbackModel, '全局降级模型') }),
    ...(value.quotaDefaults === undefined ? {} : { quotaDefaults: parseQuotaDefaults(value.quotaDefaults) }),
  }
  if (hasV2Fields(result)) result.version = 2
  return result
}

function emptySelection(): ConversationModelSelection {
  return { version: 1, global: [], tenants: Object.create(null) as ConversationModelSelection['tenants'] }
}

/** Read the persisted conversation model selection file (returns empty when absent). */
export function readConversationSelection(config: GatewayConfig): ConversationModelSelection {
  return readSelection(config)
}

/** Read the currently published global conversation route, if any. */
export function readPublishedDefaultRoute(config: GatewayConfig): ConversationRoute | null {
  const registry = readTenantDeployments(tenantDeploymentsFile(config), { validateAssets: false })
  return publishedDefault(config, registry)
}

function readSelection(config: GatewayConfig): ConversationModelSelection {
  const file = conversationSelectionFile(config)
  if (!existsSync(file)) return emptySelection()
  return parseSelection(JSON.parse(readFileSync(file, 'utf8')))
}

function policyConversationRoute(file: string): ConversationRoute | null {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!isRecord(parsed) || !isRecord(parsed.routes) || !Object.hasOwn(parsed.routes, 'conversation')) {
    throw new Error('已发布模型配置格式无效')
  }
  return optionalRoute(parsed.routes.conversation, '已发布对话模型')
}

function publishedDefault(config: GatewayConfig, registry: TenantDeploymentRegistry | undefined): ConversationRoute | null {
  if (registry !== undefined) {
    const assignment = registry.defaults.newTenants
    if (assignment !== null) {
      const verified = validateTenantDeploymentAssets(registry, assignment.releaseId, assignment.policyRevision)
      return policyConversationRoute(verified.policies[assignment.policyRevision]!.file)
    }
  }
  const file = join(dirname(config.consoleSettingsFile), 'model-routing.json')
  if (!existsSync(file)) return null
  return policyConversationRoute(file)
}

function publishedTenant(config: GatewayConfig, tenant: string, registry: TenantDeploymentRegistry | undefined,
  verifiedAssignments: Map<string, PublishedTenant>): PublishedTenant {
  if (registry === undefined) return {}
  const registryFile = tenantDeploymentsFile(config)
  const assignment = registry.assignments[tenant]
  if (assignment === undefined && existsSync(join(config.tenantRoot, tenant))) return { registryFile }
  const selected = assignment ?? registry.defaults.newTenants ?? undefined
  if (selected === undefined) throw new Error(`租户 ${tenant} 尚无已发布模型配置`)
  const key = JSON.stringify([selected.releaseId, selected.policyRevision])
  const cached = verifiedAssignments.get(key)
  if (cached) return cached
  const verified = validateTenantDeploymentAssets(registry, selected.releaseId, selected.policyRevision)
  const result = { registryFile, policy: verified.policies[selected.policyRevision]!, release: verified.releases[selected.releaseId]! }
  verifiedAssignments.set(key, result)
  return result
}

function credentialPath(config: GatewayConfig, provider: ModelProvider,
  selected: PublishedTenant): string | undefined {
  if (selected.policy === undefined) {
    if (provider === 'openai') return modelSecretFile(config, 'openai')
    return join(dirname(config.consoleSettingsFile), provider === 'qianwen' ? '.qianwen-api-key' : '.qianwen-plan-api-key')
  }
  return provider === 'qianwen' ? selected.policy.keyFile : provider === 'qianwen-plan' ? selected.policy.planKeyFile : selected.policy.openaiKeyFile
}

function assertRouteAvailable(config: GatewayConfig, tenant: string, selected: PublishedTenant,
  candidate: ConversationRoute, supervisor: Supervisor, verifiedKeys: Set<string>): void {
  const keyFile = credentialPath(config, candidate.provider, selected)
  if (keyFile === undefined || (!verifiedKeys.has(keyFile) && (!existsSync(keyFile) || readFileSync(keyFile, 'utf8').trim() === ''))) {
    throw new Error(`租户 ${tenant} 的已发布配置没有 ${candidate.provider} 模型密钥`)
  }
  verifiedKeys.add(keyFile)
  if (selected.release !== undefined) {
    const release = selected.release
    if (release.conversationModels === undefined
      || !release.conversationModels.includes(`${candidate.provider}/${candidate.model}`)) {
      throw new Error(`租户 ${tenant} 的运行版本尚未确认支持 ${candidate.provider}/${candidate.model}`)
    }
  }
  supervisor.assertConversationModels(new Set([tenant]), candidate, selected.registryFile)
}

function sameRoute(left: ConversationRoute, right: ConversationRoute): boolean {
  return left.provider === right.provider && left.model === right.model
}

// The console submits the entire permission file. A change to the global list
// also changes every inheriting tenant, but never a tenant with its own list.
function sameChoices(previous: ConversationModelSelection, tenant: string,
  effective: ConversationRoute[], defaultModel: ConversationRoute | null): boolean {
  const before = previous.tenants[tenant]
  if (before === undefined) return false
  const models = before.models ?? previous.global
  const sameDefault = before.defaultModel === null ? defaultModel === null
    : defaultModel !== null && sameRoute(before.defaultModel, defaultModel)
  return sameDefault && models.length === effective.length
    && models.every((route, index) => sameRoute(route, effective[index]!))
}

/** Give already-starting tenants time to announce their catalog before acquiring the write lock. */
export async function waitForSelectionCatalogs(config: GatewayConfig, value: unknown, supervisor: Supervisor): Promise<void> {
  const starting = supervisor.running.filter(backend => backend.starting !== undefined)
  if (!starting.length) return
  const next = parseSelection(value)
  const previous = readSelection(config)
  const pending = starting.flatMap(({ user }) => {
    const entry = next.tenants[user]
    if (!entry || sameChoices(previous, user, entry.models ?? next.global, entry.defaultModel)) return []
    return [supervisor.awaitPendingStart(user)]
  })
  if (!pending.length) return
  // Leave room for the Console request deadline. The locked save still checks
  // the revision and the actual running generation after this wait.
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([Promise.all(pending), new Promise<void>(resolve => { timer = setTimeout(resolve, 8000) })])
  } finally { clearTimeout(timer) }
}

function validateSelection(config: GatewayConfig, selection: ConversationModelSelection,
  supervisor: Supervisor, registry: TenantDeploymentRegistry | undefined): void {
  const users = loadUsers(config.usersFile)
  const previous = readSelection(config)
  // Most tenants share a release and credential. Reuse verification only for this save.
  const verifiedAssignments = new Map<string, PublishedTenant>()
  const verifiedKeys = new Set<string>()
  for (const tenant of Object.keys(selection.tenants)) {
    if (!users.has(tenant)) throw new Error(`租户账号 ${JSON.stringify(tenant)} 不存在`)
  }
  for (const [tenant, permission] of Object.entries(selection.tenants)) {
    const effective = permission.models ?? selection.global
    if (effective.length === 0) throw new Error(`租户 ${tenant} 已启用模型自选，但可用模型列表不能为空`)
    if (permission.defaultModel !== null && !effective.some(item => sameRoute(item, permission.defaultModel!))) {
      throw new Error(`租户 ${tenant} 的默认模型必须包含在其可用模型列表中`)
    }
    const fallback = permission.fallbackModel ?? permission.quota?.fallbackModel ?? selection.fallbackModel ?? selection.quotaDefaults?.fallbackModel
    if (sameChoices(previous, tenant, effective, permission.defaultModel)) {
      if (fallback) {
        const published = publishedTenant(config, tenant, registry, verifiedAssignments)
        assertRouteAvailable(config, tenant, published, fallback, supervisor, verifiedKeys)
      }
      continue
    }
    const published = publishedTenant(config, tenant, registry, verifiedAssignments)
    for (const candidate of effective) assertRouteAvailable(config, tenant, published, candidate, supervisor, verifiedKeys)
    if (fallback) assertRouteAvailable(config, tenant, published, fallback, supervisor, verifiedKeys)
  }
}

/** GET payload combines the persisted permissions with current account labels and the published default. */
export function modelSelectionPayload(config: GatewayConfig): object {
  const selection = readSelection(config)
  const registry = readTenantDeployments(tenantDeploymentsFile(config), { validateAssets: false })
  const users = loadUsers(config.usersFile)
  const tenants = Object.fromEntries(Object.entries(selection.tenants).filter(([name]) => users.has(name)))
  return {
    ...selection,
    tenants,
    users: [...users.values()].map(user => ({ name: user.name, displayName: user.displayName ?? '' })),
    publishedDefault: publishedDefault(config, registry),
  }
}

/** Validate and atomically replace the permission file under the admin model mutation lock. */
export function setModelSelection(config: GatewayConfig, actor: string, value: unknown, supervisor: Supervisor): void {
  assertAdmin(config, actor)
  const selection = parseSelection(value)
  const registry = readTenantDeployments(tenantDeploymentsFile(config), { validateAssets: false })
  validateSelection(config, selection, supervisor, registry)
  const namedTenants = Object.keys(selection.tenants).length
  const globalModels = selection.global.length
  const content = JSON.stringify(selection) + '\n'
  atomicWrite(conversationSelectionFile(config), content)
  appendAudit(config, { actor, action: 'models.selection', target: 'all',
    summary: `updated conversation model permissions for ${String(namedTenants)} tenants (${String(globalModels)} global models)` })
}

/** Remove permission before login reuse, restoring the previous bytes if account deletion fails. */
export function withConversationSelectionRemoved<T>(config: GatewayConfig, tenant: string, remove: () => T): T {
  const selection = readSelection(config)
  if (!Object.hasOwn(selection.tenants, tenant)) return remove()
  const file = conversationSelectionFile(config)
  const original = readFileSync(file)
  delete selection.tenants[tenant]
  atomicWrite(file, JSON.stringify(selection) + '\n')
  try { return remove() }
  catch (error) {
    try { atomicWrite(file, original) }
    catch (restore) { throw new AggregateError([error, restore], '删除账号失败，无法恢复对话模型权限') }
    throw error
  }
}
