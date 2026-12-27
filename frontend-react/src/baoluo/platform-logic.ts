import type {
  Admin,
  ModelProvider,
  ReasoningEffort,
} from '../../../shared/baoluo/types'

export const ADMIN_USERNAME = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function validateAdminUsername(username: string): string {
  if (!ADMIN_USERNAME.test(username))
    return '账号需使用小写字母、数字及 . _ -，最长 64 位。'
  return ''
}

export function validateAdminPassword(password: string): string {
  if (!password) return '请填写密码。'
  if (password.length > 1024) return '密码须为 1–1024 个字符。'
  return ''
}

export function menusPayload(
  allMenus: boolean,
  selected: string[]
): string[] | null {
  return allMenus ? null : selected
}

export function menusLabel(visibleMenus: string[] | null): string {
  if (visibleMenus == null) return '全部菜单'
  if (visibleMenus.length === 0) return '空菜单'
  return `${visibleMenus.length} 项`
}

export function enabledAdminCount(admins: Pick<Admin, 'enabled'>[]): number {
  return admins.filter((admin) => admin.enabled).length
}

export function canDisableAdmin(
  admin: Pick<Admin, 'enabled'>,
  admins: Pick<Admin, 'enabled'>[]
): boolean {
  if (!admin.enabled) return true
  return enabledAdminCount(admins) > 1
}

export function parseProviderModels(text: string): string[] {
  return text
    .split(/[\n,]/u)
    .map((value) => value.trim())
    .filter(Boolean)
}

export function validateProviderForm(input: {
  name: string
  api: string
  baseURL: string
  models: string[]
  apiKey: string
  editing: boolean
}): string {
  const name = input.name.trim()
  if (name.length < 1 || name.length > 80) return '供应商名称长度须为 1–80 字符'
  if (input.api !== 'openai-completions' && input.api !== 'openai-responses')
    return '请选择受支持的接口协议'
  const baseURL = input.baseURL.trim()
  let url: URL
  try {
    url = new URL(baseURL)
  } catch {
    return '请输入有效的 API 地址'
  }
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return 'API 地址须为不含账号、查询参数的 HTTP(S) 地址'
  if (
    url.protocol === 'http:' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  )
    return '非本机 API 地址须使用 HTTPS'
  if (
    input.models.length < 1 ||
    input.models.length > 50 ||
    input.models.some((model) => !model.trim() || model.length > 120)
  )
    return '请填写 1–50 个有效模型 ID'
  if (new Set(input.models).size !== input.models.length)
    return '模型 ID 不能重复'
  const key = input.apiKey.trim()
  if (!input.editing && !key) return '请输入 API 密钥'
  if (key && (key.length > 8192 || /[\r\n]/u.test(key)))
    return 'API 密钥格式无效'
  return ''
}

export function providerPayload(input: {
  name: string
  api: ModelProvider['api']
  baseURL: string
  models: string
  apiKey: string
}) {
  return {
    name: input.name.trim(),
    api: input.api,
    baseURL: input.baseURL.trim(),
    models: parseProviderModels(input.models),
    apiKey: input.apiKey,
  }
}

export const REASONING_EFFORTS: ReasoningEffort[] = [
  'off',
  'low',
  'high',
  'max',
]

export function isReasoningEffort(value: string): value is ReasoningEffort {
  return REASONING_EFFORTS.includes(value as ReasoningEffort)
}

export function isConflictStatus(status: number): boolean {
  return status === 409 || status === 412 || status === 428
}

export function conflictRefreshMessage(): string {
  return '配置版本已变化，请刷新后重新核对。'
}

export type ModelSlot =
  | 'conversation'
  | 'imageToPrompt'
  | 'videoToPrompt'
  | 'dewuJudge'
  | 'complianceVision'
  | 'productAngle'

export type ModelRoute = { provider: string; model: string }
export type CatalogModel = { id: string; capabilities: string[] }
export type CatalogProvider = {
  id: string
  label: string
  models: CatalogModel[]
  credentialConfigured: boolean
}
export type ModelBaseline = {
  observations: {
    source: string
    model: string
    provider: string | null
    count: number
  }[]
  unknownCount: number
}
export type ModelConfig = {
  models: CatalogModel[]
  providers?: CatalogProvider[]
  routes: Record<ModelSlot, ModelRoute | null>
  credentialConfigured: boolean
  baseline?: Record<ModelSlot, ModelBaseline>
}
export type TenantModelSelection = {
  models: ModelRoute[] | null
  defaultModel: ModelRoute | null
}
export type ModelSelectionResponse = {
  version: 1
  global: ModelRoute[]
  tenants: Record<string, TenantModelSelection>
  users: { name: string; displayName: string }[]
  publishedDefault: ModelRoute | null
}
export type ModelSelectionDraft = {
  global: ModelRoute[]
  tenants: Record<string, TenantModelSelection>
}

export const MODEL_SLOTS: {
  id: ModelSlot
  title: string
  capability: string
  note?: string
}[] = [
  { id: 'conversation', title: '全局对话', capability: 'text' },
  { id: 'imageToPrompt', title: '图片反推', capability: 'image' },
  { id: 'videoToPrompt', title: '视频反推', capability: 'video' },
  { id: 'dewuJudge', title: '得物筛款', capability: 'image' },
  { id: 'complianceVision', title: '商品合规检测', capability: 'image' },
  {
    id: 'productAngle',
    title: '商品套图角度',
    capability: 'image',
    note: '只作用于套图流程中的角度判断',
  },
]

export const INHERIT_ROUTE = '__inherit__'
export const DEFAULT_MODEL_PROVIDER = 'qianwen-plan'
const LEGACY_PROVIDER_LABELS: Record<string, string> = {
  qianwen: '千问 AI 平台',
}

export function encodeRoute(route: ModelRoute | null | undefined): string {
  return route ? `${route.provider}::${route.model}` : INHERIT_ROUTE
}

export function decodeRoute(value: string): ModelRoute {
  const at = value.indexOf('::')
  return at < 0
    ? { provider: DEFAULT_MODEL_PROVIDER, model: value }
    : { provider: value.slice(0, at), model: value.slice(at + 2) }
}

export function providerList(config: ModelConfig | null): CatalogProvider[] {
  if (!config) return []
  return (
    config.providers ?? [
      {
        id: DEFAULT_MODEL_PROVIDER,
        label: '千问 Plan',
        models: config.models ?? [],
        credentialConfigured: config.credentialConfigured,
      },
    ]
  )
}

export function modelsForSlot(
  provider: CatalogProvider,
  slot: { id: ModelSlot; capability: string }
): CatalogModel[] {
  if (provider.id === 'openai' && slot.id !== 'conversation') return []
  return provider.models.filter(
    (model) =>
      model.capabilities.includes(slot.capability) &&
      (slot.id !== 'conversation' || model.capabilities.includes('tools'))
  )
}

export function providerLabel(
  id: string,
  providers: CatalogProvider[]
): string {
  return (
    providers.find((provider) => provider.id === id)?.label ??
    LEGACY_PROVIDER_LABELS[id] ??
    id
  )
}

export function routeText(
  route: ModelRoute,
  providers: CatalogProvider[]
): string {
  const only = providers.length === 1 ? providers[0] : undefined
  return only && route.provider === only.id
    ? route.model
    : `${providerLabel(route.provider, providers)} / ${route.model}`
}

export function sameRoute(
  left: ModelRoute | null | undefined,
  right: ModelRoute | null | undefined
): boolean {
  return (
    !!left &&
    !!right &&
    left.provider === right.provider &&
    left.model === right.model
  )
}

export function containsRoute(
  routes: ModelRoute[],
  route: ModelRoute | null
): boolean {
  return !!route && routes.some((item) => sameRoute(item, route))
}

export function hasUnsavedModelChanges(
  config: ModelConfig | null,
  drafts: Record<ModelSlot, string>,
  apiKeys: Record<string, string>
): boolean {
  if (Object.values(apiKeys).some((value) => !!value.trim())) return true
  if (!config) return false
  return MODEL_SLOTS.some(
    (slot) => drafts[slot.id] !== encodeRoute(config.routes[slot.id])
  )
}

export function publishBlocked(
  environment: 'production' | 'test',
  unsaved: boolean,
  editingDisabled: boolean
): boolean {
  return environment !== 'production' || unsaved || editingDisabled
}

export function cloneSelectionDraft(
  value: ModelSelectionResponse
): ModelSelectionDraft {
  const tenants = Object.create(null) as Record<string, TenantModelSelection>
  for (const [name, entry] of Object.entries(value.tenants))
    tenants[name] = {
      models:
        entry.models === null
          ? null
          : entry.models.map((route) => ({ ...route })),
      defaultModel: entry.defaultModel ? { ...entry.defaultModel } : null,
    }
  return {
    global: value.global.map((route) => ({ ...route })),
    tenants,
  }
}

export function selectionPayload(value: ModelSelectionDraft): {
  version: 1
  global: ModelRoute[]
  tenants: Record<string, TenantModelSelection>
} {
  const tenants = Object.create(null) as Record<string, TenantModelSelection>
  for (const [name, entry] of Object.entries(value.tenants))
    tenants[name] = {
      models:
        entry.models === null
          ? null
          : entry.models.map((route) => ({ ...route })),
      defaultModel: entry.defaultModel ? { ...entry.defaultModel } : null,
    }
  return {
    version: 1,
    global: value.global.map((route) => ({ ...route })),
    tenants,
  }
}

export function reorderRoute(
  routes: ModelRoute[],
  index: number,
  offset: -1 | 1
): ModelRoute[] {
  const next = [...routes]
  const target = index + offset
  if (index < 0 || target < 0 || target >= next.length) return next
  ;[next[index], next[target]] = [next[target]!, next[index]!]
  return next
}

export function selectionModelsFromCatalog(
  providers: CatalogProvider[]
): ModelRoute[] {
  return providers
    .filter((provider) => provider.credentialConfigured)
    .flatMap((provider) =>
      modelsForSlot(provider, { id: 'conversation', capability: 'text' }).map(
        (model) => ({ provider: provider.id, model: model.id })
      )
    )
}

export function routeIsConfigured(
  route: ModelRoute,
  configured: ModelRoute[]
): boolean {
  return configured.some((item) => sameRoute(item, route))
}

export function automaticDefault(
  models: ModelRoute[],
  published: ModelRoute | null | undefined
): ModelRoute | null {
  return published && containsRoute(models, published)
    ? published
    : (models[0] ?? null)
}

export function selectionValidationMessage(
  draft: ModelSelectionDraft,
  users: { name: string; displayName: string }[],
  configured: ModelRoute[]
): string {
  for (const [name, entry] of Object.entries(draft.tenants)) {
    const effective = entry.models === null ? draft.global : entry.models
    const label = users.find((user) => user.name === name)?.displayName || name
    if (effective.length === 0) return `${label} 已获授权，但没有可用的对话模型`
    if (entry.defaultModel && !containsRoute(effective, entry.defaultModel))
      return `${label} 的默认模型不在可用列表中`
    if (effective.some((route) => !routeIsConfigured(route, configured)))
      return `${label} 的列表包含尚未配置的对话模型`
  }
  if (draft.global.some((route) => !routeIsConfigured(route, configured)))
    return '全局列表包含尚未配置的对话模型'
  return ''
}

export type TenantPermissionFilter = 'all' | 'authorized' | 'custom'

export function tenantMatchesPermissionFilter(
  entry: TenantModelSelection | undefined,
  filter: TenantPermissionFilter
): boolean {
  if (filter === 'all') return true
  if (!entry) return false
  if (filter === 'authorized') return true
  return entry.models !== null || entry.defaultModel !== null
}

export function tenantConfigLabel(
  entry: TenantModelSelection | undefined
): string {
  if (!entry) return '—'
  if (entry.models === null) return '跟随全局'
  return `单独配置 ${entry.models.length} 个`
}

export function maskSavedSecret(configured: boolean): string {
  return configured ? '••••••••' : '未配置'
}
