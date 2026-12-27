import {
  routeIsConfigured,
  selectionValidationMessage,
  type ModelRoute,
  type ModelSelectionDraft,
  type ModelSelectionResponse,
  type TenantModelSelection,
} from './platform-logic'

export type ReasoningMode = 'inherit' | 'locked' | 'configurable'

export type ModelReasoningPolicy = {
  defaultEffort?: string
  allowedEfforts?: string[]
}

export type ReasoningPolicy = ModelReasoningPolicy & {
  mode: 'locked' | 'configurable'
  perModel?: Record<string, ModelReasoningPolicy>
}

export type QuotaDefaults = {
  visible: boolean
  weeklyCredits: number | null
  fallbackModel: ModelRoute | null
}

export type TenantQuota = {
  visible?: boolean
  weeklyCredits?: number | null
  fallbackModel?: ModelRoute | null
}

export type PolicyTenantSelection = TenantModelSelection & {
  reasoning?: ReasoningPolicy | null
  fallbackModel?: ModelRoute | null
  quota?: TenantQuota | null
}

export type PolicySelectionResponse = Omit<
  ModelSelectionResponse,
  'version' | 'tenants'
> & {
  version: 1 | 2
  reasoning?: ReasoningPolicy | null
  fallbackModel?: ModelRoute | null
  quotaDefaults?: QuotaDefaults | null
  tenants: Record<string, PolicyTenantSelection>
}

export type PolicySelectionDraft = Omit<ModelSelectionDraft, 'tenants'> & {
  reasoningMode: ReasoningMode
  reasoningDefault: string
  reasoningAllowed: string[]
  reasoningPerModel?: Record<string, ModelReasoningPolicy>
  quotaVisible: boolean
  quotaWeeklyCredits: string
  quotaFallback: string
  globalFallbackModel?: ModelRoute | null
  globalFallbackPresent: boolean
  quotaFallbackModel: ModelRoute | null
  quotaDefaultsPresent: boolean
  quotaDefaultsIsNull: boolean
  quotaTouched: boolean
  fallbackTouched: boolean
  tenants: Record<string, PolicyTenantSelection>
}

export type ModelCreditRate = {
  inputPerM: number
  cacheReadPerM: number
  cacheWritePerM: number
  outputPerM: number
  reasoningIncludedInOutput: boolean
}

export type ModelCreditRates = {
  version: 1
  calibrationFactor: number
  models: Record<string, ModelCreditRate>
}

export type TenantUsageSnapshot = {
  weekStart: string
  resetAt: string
  usedCredits: number
  weeklyCredits: number | null
  usedPercent: number | null
  remainingPercent: number | null
  exceeded: boolean
  visible: boolean
  fallbackModel: ModelRoute | null
  byModel: {
    model: string
    provider: string
    estimatedCredits: number
    sharePercent: number
    inputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    outputTokens: number
    reasoningTokens: number
  }[]
  scanError?: string
}

export type UsageAdminPayload = {
  version: 1
  weekStart: string
  resetAt: string
  updatedAt: string
  calibrationFactor: number
  poolEstimatedCredits: number
  unpricedModels: string[]
  scanErrors: { tenant: string; message: string }[]
  tenants: Record<string, TenantUsageSnapshot>
}

export const REASONING_EFFORT_OPTIONS = [
  { value: 'off', label: '关闭 (off)', short: '关闭' },
  { value: 'minimal', label: '极低 (minimal)', short: '极低' },
  { value: 'low', label: '低 (low)', short: '低' },
  { value: 'medium', label: '中 (medium)', short: '中' },
  { value: 'high', label: '高 (high)', short: '高' },
  { value: 'xhigh', label: '极高 (xhigh)', short: '极高' },
  { value: 'max', label: '最大 (max)', short: '最大' },
] as const

const REASONING_EFFORTS = new Set<string>(
  REASONING_EFFORT_OPTIONS.map((item) => item.value)
)

export function cloneModelReasoningPolicy(
  policy: ReasoningPolicy
): ReasoningPolicy
export function cloneModelReasoningPolicy(policy: null): null
export function cloneModelReasoningPolicy(policy: undefined): undefined
export function cloneModelReasoningPolicy(
  policy: ReasoningPolicy | null | undefined
): ReasoningPolicy | null | undefined
export function cloneModelReasoningPolicy(
  policy: ReasoningPolicy | null | undefined
): ReasoningPolicy | null | undefined {
  if (policy === undefined || policy === null) return policy
  return {
    mode: policy.mode,
    ...(policy.defaultEffort ? { defaultEffort: policy.defaultEffort } : {}),
    ...(policy.allowedEfforts?.length
      ? { allowedEfforts: [...policy.allowedEfforts] }
      : {}),
    ...(policy.perModel === undefined
      ? {}
      : {
          perModel: Object.fromEntries(
            Object.entries(policy.perModel).map(([model, settings]) => [
              model,
              {
                ...(settings.defaultEffort === undefined
                  ? {}
                  : { defaultEffort: settings.defaultEffort }),
                ...(settings.allowedEfforts === undefined
                  ? {}
                  : { allowedEfforts: [...settings.allowedEfforts] }),
              },
            ])
          ),
        }),
  }
}

function cloneTenantQuota(quota: TenantQuota): TenantQuota
function cloneTenantQuota(quota: null): null
function cloneTenantQuota(quota: undefined): undefined
function cloneTenantQuota(
  quota: TenantQuota | null | undefined
): TenantQuota | null | undefined
function cloneTenantQuota(
  quota: TenantQuota | null | undefined
): TenantQuota | null | undefined {
  if (quota === undefined || quota === null) return quota
  return {
    ...(quota.visible === undefined ? {} : { visible: quota.visible }),
    ...(quota.weeklyCredits === undefined
      ? {}
      : { weeklyCredits: quota.weeklyCredits }),
    ...(quota.fallbackModel === undefined
      ? {}
      : {
          fallbackModel: quota.fallbackModel
            ? { ...quota.fallbackModel }
            : null,
        }),
  }
}

export function clonePolicySelectionDraft(
  value: PolicySelectionResponse
): PolicySelectionDraft {
  const tenants = Object.create(null) as Record<string, PolicyTenantSelection>
  for (const [name, entry] of Object.entries(value.tenants)) {
    tenants[name] = {
      models:
        entry.models === null
          ? null
          : entry.models.map((route) => ({ ...route })),
      defaultModel: entry.defaultModel ? { ...entry.defaultModel } : null,
      ...(entry.reasoning === undefined
        ? {}
        : {
            reasoning:
              entry.reasoning === null
                ? null
                : cloneModelReasoningPolicy(entry.reasoning),
          }),
      ...(entry.fallbackModel === undefined
        ? {}
        : {
            fallbackModel: entry.fallbackModel
              ? { ...entry.fallbackModel }
              : null,
          }),
      ...(entry.quota === undefined
        ? {}
        : {
            quota: entry.quota === null ? null : cloneTenantQuota(entry.quota),
          }),
    }
  }
  const quota = value.quotaDefaults
  const effectiveFallback = value.fallbackModel ?? quota?.fallbackModel ?? null
  return {
    global: value.global.map((route) => ({ ...route })),
    reasoningMode: value.reasoning?.mode ?? 'inherit',
    reasoningDefault: value.reasoning?.defaultEffort ?? '',
    reasoningAllowed: value.reasoning?.allowedEfforts
      ? [...value.reasoning.allowedEfforts]
      : [],
    ...(value.reasoning?.perModel === undefined
      ? {}
      : {
          reasoningPerModel: Object.fromEntries(
            Object.entries(value.reasoning.perModel).map(([model, policy]) => [
              model,
              {
                ...(policy.defaultEffort === undefined
                  ? {}
                  : { defaultEffort: policy.defaultEffort }),
                ...(policy.allowedEfforts === undefined
                  ? {}
                  : { allowedEfforts: [...policy.allowedEfforts] }),
              },
            ])
          ),
        }),
    quotaVisible: quota?.visible ?? false,
    quotaWeeklyCredits:
      quota?.weeklyCredits != null ? String(quota.weeklyCredits) : '',
    quotaFallback: effectiveFallback
      ? `${effectiveFallback.provider}::${effectiveFallback.model}`
      : '__inherit__',
    ...(value.fallbackModel === undefined
      ? {}
      : {
          globalFallbackModel: value.fallbackModel
            ? { ...value.fallbackModel }
            : null,
        }),
    globalFallbackPresent: Object.hasOwn(value, 'fallbackModel'),
    quotaFallbackModel: quota?.fallbackModel
      ? { ...quota.fallbackModel }
      : null,
    quotaDefaultsPresent: Object.hasOwn(value, 'quotaDefaults'),
    quotaDefaultsIsNull: value.quotaDefaults === null,
    quotaTouched: false,
    fallbackTouched: false,
    tenants,
  }
}

export function copyPolicySelectionDraft(
  value: PolicySelectionDraft
): PolicySelectionDraft {
  const tenants = Object.create(null) as Record<string, PolicyTenantSelection>
  for (const [name, entry] of Object.entries(value.tenants)) {
    tenants[name] = {
      models:
        entry.models === null
          ? null
          : entry.models.map((route) => ({ ...route })),
      defaultModel: entry.defaultModel ? { ...entry.defaultModel } : null,
      ...(entry.reasoning === undefined
        ? {}
        : {
            reasoning:
              entry.reasoning === null
                ? null
                : cloneModelReasoningPolicy(entry.reasoning),
          }),
      ...(entry.fallbackModel === undefined
        ? {}
        : {
            fallbackModel: entry.fallbackModel
              ? { ...entry.fallbackModel }
              : null,
          }),
      ...(entry.quota === undefined
        ? {}
        : {
            quota: entry.quota === null ? null : cloneTenantQuota(entry.quota),
          }),
    }
  }
  return {
    global: value.global.map((route) => ({ ...route })),
    reasoningMode: value.reasoningMode,
    reasoningDefault: value.reasoningDefault,
    reasoningAllowed: [...value.reasoningAllowed],
    ...(value.reasoningPerModel === undefined
      ? {}
      : {
          reasoningPerModel: Object.fromEntries(
            Object.entries(value.reasoningPerModel).map(([model, policy]) => [
              model,
              {
                ...(policy.defaultEffort === undefined
                  ? {}
                  : { defaultEffort: policy.defaultEffort }),
                ...(policy.allowedEfforts === undefined
                  ? {}
                  : { allowedEfforts: [...policy.allowedEfforts] }),
              },
            ])
          ),
        }),
    quotaVisible: value.quotaVisible,
    quotaWeeklyCredits: value.quotaWeeklyCredits,
    quotaFallback: value.quotaFallback,
    ...(value.globalFallbackModel === undefined
      ? {}
      : {
          globalFallbackModel: value.globalFallbackModel
            ? { ...value.globalFallbackModel }
            : null,
        }),
    globalFallbackPresent: value.globalFallbackPresent,
    quotaFallbackModel: value.quotaFallbackModel
      ? { ...value.quotaFallbackModel }
      : null,
    quotaDefaultsPresent: value.quotaDefaultsPresent,
    quotaDefaultsIsNull: value.quotaDefaultsIsNull,
    quotaTouched: value.quotaTouched,
    fallbackTouched: value.fallbackTouched,
    tenants,
  }
}

export function parsePositiveCredits(raw: string): number | null | 'invalid' {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const value = Number(trimmed)
  return Number.isFinite(value) && value > 0 ? value : 'invalid'
}

export function policySelectionPayload(value: PolicySelectionDraft): {
  version: 1 | 2
  global: ModelRoute[]
  reasoning?: ReasoningPolicy
  fallbackModel?: ModelRoute | null
  quotaDefaults?: QuotaDefaults | null
  tenants: Record<string, PolicyTenantSelection>
} {
  const tenants = Object.create(null) as Record<string, PolicyTenantSelection>
  let needsV2 = false
  for (const [name, entry] of Object.entries(value.tenants)) {
    const row: PolicyTenantSelection = {
      models:
        entry.models === null
          ? null
          : entry.models.map((route) => ({ ...route })),
      defaultModel: entry.defaultModel ? { ...entry.defaultModel } : null,
    }
    if (entry.reasoning !== undefined) {
      row.reasoning =
        entry.reasoning === null
          ? null
          : cloneModelReasoningPolicy(entry.reasoning)
      needsV2 = true
    }
    if (entry.fallbackModel !== undefined) {
      row.fallbackModel = entry.fallbackModel
        ? { ...entry.fallbackModel }
        : null
      needsV2 = true
    }
    if (entry.quota !== undefined) {
      row.quota = entry.quota === null ? null : cloneTenantQuota(entry.quota)
      needsV2 = true
    }
    tenants[name] = row
  }

  const credits = parsePositiveCredits(value.quotaWeeklyCredits)
  const selectedFallbackRoute =
    value.quotaFallback && value.quotaFallback !== '__inherit__'
      ? decodeModelRoute(value.quotaFallback)
      : null
  const hasGlobalReasoning = value.reasoningMode !== 'inherit'
  const hasGlobalQuota =
    value.quotaTouched ||
    value.quotaDefaultsPresent ||
    value.quotaVisible ||
    credits !== null
  if (hasGlobalReasoning || hasGlobalQuota) needsV2 = true
  if (value.globalFallbackPresent || value.fallbackTouched) needsV2 = true

  const payload: {
    version: 1 | 2
    global: ModelRoute[]
    reasoning?: ReasoningPolicy
    fallbackModel?: ModelRoute | null
    quotaDefaults?: QuotaDefaults | null
    tenants: Record<string, PolicyTenantSelection>
  } = {
    version: needsV2 ? 2 : 1,
    global: value.global.map((route) => ({ ...route })),
    tenants,
  }
  if (hasGlobalReasoning) {
    payload.reasoning = {
      mode: value.reasoningMode === 'locked' ? 'locked' : 'configurable',
      ...(value.reasoningDefault
        ? { defaultEffort: value.reasoningDefault }
        : {}),
      ...(value.reasoningMode === 'configurable' &&
      value.reasoningAllowed.length
        ? { allowedEfforts: [...value.reasoningAllowed] }
        : {}),
      ...(value.reasoningPerModel === undefined
        ? {}
        : { perModel: clonePerModel(value.reasoningPerModel) }),
    }
  }
  if (value.fallbackTouched) {
    payload.fallbackModel = selectedFallbackRoute
  } else if (value.globalFallbackPresent) {
    payload.fallbackModel = value.globalFallbackModel ?? null
  }
  if (hasGlobalQuota) {
    if (!value.quotaTouched && value.quotaDefaultsIsNull) {
      payload.quotaDefaults = null
    } else {
      payload.quotaDefaults = {
        visible: value.quotaVisible,
        weeklyCredits: credits === 'invalid' ? null : credits,
        fallbackModel: value.fallbackTouched
          ? selectedFallbackRoute
          : value.quotaFallbackModel,
      }
    }
  }
  return payload
}

export function policySelectionSnapshot(
  value: PolicySelectionResponse
): string {
  return JSON.stringify({
    selection: policySelectionPayload(clonePolicySelectionDraft(value)),
    users: value.users,
    publishedDefault: value.publishedDefault,
  })
}

function clonePerModel(
  policies: Record<string, ModelReasoningPolicy>
): Record<string, ModelReasoningPolicy> {
  return Object.fromEntries(
    Object.entries(policies).map(([model, policy]) => [
      model,
      {
        ...(policy.defaultEffort === undefined
          ? {}
          : { defaultEffort: policy.defaultEffort }),
        ...(policy.allowedEfforts === undefined
          ? {}
          : { allowedEfforts: [...policy.allowedEfforts] }),
      },
    ])
  )
}

function decodeModelRoute(value: string): ModelRoute {
  const at = value.indexOf('::')
  return at < 0
    ? { provider: 'qianwen-plan', model: value }
    : { provider: value.slice(0, at), model: value.slice(at + 2) }
}

export function policyValidationMessage(
  draft: PolicySelectionDraft,
  users: { name: string; displayName: string }[],
  configured: ModelRoute[]
): string {
  const selectionError = selectionValidationMessage(draft, users, configured)
  if (selectionError) return selectionError
  const labelFor = (name: string) =>
    users.find((user) => user.name === name)?.displayName || name
  if (parsePositiveCredits(draft.quotaWeeklyCredits) === 'invalid')
    return '全局每周 Credits 上限必须是正数，或留空表示不限'
  const invalidEffort = (value: string) => !REASONING_EFFORTS.has(value)
  if (draft.reasoningDefault && invalidEffort(draft.reasoningDefault))
    return '全局默认思考档位无效'
  if (draft.reasoningAllowed.some(invalidEffort))
    return '全局允许的思考档位无效'
  if (
    draft.reasoningMode === 'configurable' &&
    draft.reasoningDefault &&
    draft.reasoningAllowed.length &&
    !draft.reasoningAllowed.includes(draft.reasoningDefault)
  )
    return '全局默认思考档位必须包含在允许档位中'

  const fallback =
    draft.quotaFallback === '__inherit__'
      ? null
      : decodeModelRoute(draft.quotaFallback)
  if (fallback && !routeIsConfigured(fallback, configured))
    return '全局超额降级模型必须是已配置的对话模型'
  if (
    draft.globalFallbackModel &&
    !routeIsConfigured(draft.globalFallbackModel, configured)
  )
    return '全局默认降级模型必须是已配置的对话模型'
  if (
    draft.quotaFallbackModel &&
    !routeIsConfigured(draft.quotaFallbackModel, configured)
  )
    return '全局额度降级模型必须是已配置的对话模型'

  for (const [name, entry] of Object.entries(draft.tenants)) {
    const weeklyCredits = entry.quota?.weeklyCredits
    if (
      weeklyCredits !== undefined &&
      weeklyCredits !== null &&
      weeklyCredits <= 0
    )
      return `${labelFor(name)} 的每周 Credits 上限必须是正数`
    if (
      entry.reasoning?.defaultEffort &&
      invalidEffort(entry.reasoning.defaultEffort)
    )
      return `${labelFor(name)} 的默认思考档位无效`
    if (entry.reasoning?.allowedEfforts?.some(invalidEffort))
      return `${labelFor(name)} 的允许思考档位无效`
    if (
      entry.reasoning?.mode === 'configurable' &&
      entry.reasoning.defaultEffort &&
      entry.reasoning.allowedEfforts?.length &&
      !entry.reasoning.allowedEfforts.includes(entry.reasoning.defaultEffort)
    )
      return `${labelFor(name)} 的默认思考档位必须包含在允许档位中`
    const tenantFallback =
      entry.fallbackModel ?? entry.quota?.fallbackModel ?? fallback
    if (tenantFallback && !routeIsConfigured(tenantFallback, configured))
      return `${labelFor(name)} 的超额降级模型必须是已配置的对话模型`
    if (
      entry.fallbackModel &&
      !routeIsConfigured(entry.fallbackModel, configured)
    )
      return `${labelFor(name)} 的默认降级模型必须是已配置的对话模型`
    if (
      entry.quota?.fallbackModel &&
      !routeIsConfigured(entry.quota.fallbackModel, configured)
    )
      return `${labelFor(name)} 的额度降级模型必须是已配置的对话模型`
  }
  return ''
}

export function cloneModelCreditRates(
  value: ModelCreditRates
): ModelCreditRates {
  return {
    version: 1,
    calibrationFactor: value.calibrationFactor,
    models: Object.fromEntries(
      Object.entries(value.models).map(([model, rate]) => [model, { ...rate }])
    ),
  }
}

export function validateModelCreditRates(value: ModelCreditRates): string {
  if (!Number.isFinite(value.calibrationFactor) || value.calibrationFactor <= 0)
    return '全局校准系数必须是大于 0 的有限数字'
  for (const [model, rate] of Object.entries(value.models)) {
    if (!model.trim()) return '模型 ID 不能为空'
    if (
      ![
        rate.inputPerM,
        rate.cacheReadPerM,
        rate.cacheWritePerM,
        rate.outputPerM,
      ].every((amount) => Number.isFinite(amount) && amount >= 0)
    )
      return `${model} 的 Credits 单价必须是非负有限数字`
    if (typeof rate.reasoningIncludedInOutput !== 'boolean')
      return `${model} 的思考 Token 计费选项无效`
  }
  return ''
}

export function effortShort(value: string | undefined): string {
  if (!value) return '默认'
  return (
    REASONING_EFFORT_OPTIONS.find((option) => option.value === value)?.short ??
    value
  )
}

export function tenantReasoningSummary(
  entry: PolicyTenantSelection,
  draft: PolicySelectionDraft
): string {
  const effective =
    entry.reasoning ??
    (draft.reasoningMode === 'inherit'
      ? undefined
      : {
          mode: draft.reasoningMode,
          defaultEffort: draft.reasoningDefault || undefined,
        })
  if (!effective) return '思考：模型默认'
  return effective.mode === 'locked'
    ? `思考：锁定 ${effortShort(effective.defaultEffort)}`
    : `思考：滑动自选（默认 ${effortShort(effective.defaultEffort)}）`
}

export function formatCredits(value: number): string {
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })
}

export function formatShanghaiTime(iso: string, withYear = false): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    ...(withYear ? { year: 'numeric' } : {}),
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}
