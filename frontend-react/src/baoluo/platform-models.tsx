import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, setParams, useParams } from '@/baoluo/core'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { useClientPagination } from '@/hooks/use-client-pagination'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DataPagination } from '@/components/data-pagination'
import { PageHeader } from '@/components/page-header'
import { StatusTag } from '@/components/status-tag'
import {
  automaticDefault,
  conflictRefreshMessage,
  containsRoute,
  decodeRoute,
  DEFAULT_MODEL_PROVIDER,
  encodeRoute,
  hasUnsavedModelChanges,
  INHERIT_ROUTE,
  isConflictStatus,
  maskSavedSecret,
  MODEL_SLOTS,
  modelsForSlot,
  providerLabel,
  providerList,
  publishBlocked,
  reorderRoute,
  routeIsConfigured,
  routeText,
  sameRoute,
  selectionModelsFromCatalog,
  tenantConfigLabel,
  tenantMatchesPermissionFilter,
  type ModelConfig,
  type ModelRoute,
  type ModelSlot,
  type TenantPermissionFilter,
} from './platform-logic'
import {
  copyPolicySelectionDraft,
  cloneModelCreditRates,
  cloneModelReasoningPolicy,
  clonePolicySelectionDraft,
  effortShort,
  formatCredits,
  formatShanghaiTime,
  parsePositiveCredits,
  policySelectionPayload,
  policySelectionSnapshot,
  policyValidationMessage,
  tenantReasoningSummary,
  validateModelCreditRates,
  REASONING_EFFORT_OPTIONS,
  type ModelCreditRate,
  type ModelCreditRates,
  type PolicySelectionDraft,
  type PolicySelectionResponse,
  type PolicyTenantSelection,
  type UsageAdminPayload,
} from './platform-models-policy'

const emptyDrafts = (): Record<ModelSlot, string> => ({
  conversation: '',
  imageToPrompt: '',
  videoToPrompt: '',
  dewuJudge: '',
  complianceVision: '',
  productAngle: '',
})

function errorText(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请重试。'
}

async function testRequest<T>(
  path: string,
  revision: string,
  body?: unknown
): Promise<{ data: T; revision: string }> {
  const headers = new Headers()
  if (body !== undefined) {
    if (!revision) throw new Error('请先刷新测试环境配置')
    headers.set('content-type', 'application/json')
    headers.set('if-match', revision)
  }
  const response = await fetch('/api/test-models' + path, {
    method: body === undefined ? 'GET' : 'PUT',
    headers,
    credentials: 'same-origin',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const data = await response.json()
  if (!response.ok) {
    const error = new ApiError(
      data.detail || data.error || `HTTP ${response.status}`,
      response.status
    )
    throw error
  }
  return { data: data as T, revision: response.headers.get('etag') || revision }
}

function cloneTenantEntry(entry: PolicyTenantSelection): PolicyTenantSelection {
  return {
    models:
      entry.models === null
        ? null
        : entry.models.map((route) => ({ ...route })),
    defaultModel: entry.defaultModel ? { ...entry.defaultModel } : null,
    ...(entry.reasoning === undefined
      ? {}
      : {
          reasoning: cloneModelReasoningPolicy(entry.reasoning),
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
          quota: entry.quota
            ? {
                ...entry.quota,
                ...(entry.quota.fallbackModel === undefined
                  ? {}
                  : {
                      fallbackModel: entry.quota.fallbackModel
                        ? { ...entry.quota.fallbackModel }
                        : null,
                    }),
              }
            : null,
        }),
  }
}

export function ModelPage() {
  const params = useParams()
  const [environment, setEnvironment] = useState<'production' | 'test'>(
    'production'
  )
  const section =
    environment === 'production' &&
    ['permissions', 'usage'].includes(params.get('section') ?? '')
      ? (params.get('section') as 'permissions' | 'usage')
      : 'assignment'
  const [config, setConfig] = useState<ModelConfig | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [modelRevision, setModelRevision] = useState('')
  const [testRevision, setTestRevision] = useState('')
  const [apiKeys, setApiKeys] = useState<Record<string, string>>({})
  const [drafts, setDrafts] = useState<Record<ModelSlot, string>>(emptyDrafts)
  const [keyBusy, setKeyBusy] = useState('')
  const [routeBusy, setRouteBusy] = useState<ModelSlot | ''>('')
  const [publishBusy, setPublishBusy] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const [selectionData, setSelectionData] =
    useState<PolicySelectionResponse | null>(null)
  const [selectionDraft, setSelectionDraft] =
    useState<PolicySelectionDraft | null>(null)
  const [selectionOriginal, setSelectionOriginal] = useState('')
  const [selectionRevision, setSelectionRevision] = useState('')
  const [selectionLoading, setSelectionLoading] = useState(false)
  const [selectionSaving, setSelectionSaving] = useState(false)
  const [selectionError, setSelectionError] = useState('')
  const [tenantQuery, setTenantQuery] = useState('')
  const [tenantFilter, setTenantFilter] =
    useState<TenantPermissionFilter>('all')
  const [drawerTenant, setDrawerTenant] = useState('')
  const [usageData, setUsageData] = useState<UsageAdminPayload | null>(null)
  const [usageLoading, setUsageLoading] = useState(false)
  const [usageError, setUsageError] = useState('')
  const [ratesDraft, setRatesDraft] = useState<ModelCreditRates | null>(null)
  const [ratesRevision, setRatesRevision] = useState('')
  const [ratesOriginal, setRatesOriginal] = useState('')
  const [ratesSaving, setRatesSaving] = useState(false)
  const [ratesExpanded, setRatesExpanded] = useState(false)
  const [newRateModel, setNewRateModel] = useState('')
  const drawerSnapshot = useRef<PolicyTenantSelection | null>(null)
  const drawerCompleted = useRef(false)

  const providers = providerList(config)
  const unsaved = hasUnsavedModelChanges(config, drafts, apiKeys)
  const switchingDisabled =
    loading ||
    !!keyBusy ||
    publishBusy ||
    selectionLoading ||
    selectionSaving ||
    ratesSaving ||
    !!routeBusy
  const editingDisabled =
    switchingDisabled || (environment === 'production' && !modelRevision)
  const publishDisabled = publishBlocked(environment, unsaved, editingDisabled)
  const configuredSelection = selectionModelsFromCatalog(providers)
  const selectionCandidates = useMemo(() => {
    const routes = new Map<string, ModelRoute>()
    const add = (route: ModelRoute | null | undefined) => {
      if (route) routes.set(encodeRoute(route), route)
    }
    for (const route of configuredSelection) add(route)
    if (selectionDraft) {
      selectionDraft.global.forEach(add)
      for (const entry of Object.values(selectionDraft.tenants)) {
        entry.models?.forEach(add)
        add(entry.defaultModel)
        add(entry.fallbackModel)
        add(entry.quota?.fallbackModel)
      }
      add(selectionData?.fallbackModel)
      add(selectionData?.quotaDefaults?.fallbackModel)
    }
    return [...routes.values()]
  }, [
    configuredSelection,
    selectionData?.fallbackModel,
    selectionData?.quotaDefaults?.fallbackModel,
    selectionDraft,
  ])
  const selectionDirty =
    !!selectionDraft &&
    JSON.stringify(policySelectionPayload(selectionDraft)) !== selectionOriginal
  const selectionEditingDisabled =
    selectionLoading || selectionSaving || !selectionRevision
  const validation = selectionDraft
    ? policyValidationMessage(
        selectionDraft,
        selectionData?.users ?? [],
        configuredSelection
      )
    : ''
  const selectionSaveDisabled =
    !selectionDirty ||
    !!validation ||
    !selectionRevision ||
    selectionLoading ||
    selectionSaving

  const usageSummary = useMemo(() => {
    const tenants = Object.values(usageData?.tenants ?? {})
    return {
      total: tenants.length,
      activeCount: tenants.filter((item) => item.usedCredits > 0).length,
      degradedCount: tenants.filter((item) => item.exceeded).length,
      rateCount: Object.keys(ratesDraft?.models ?? {}).length,
    }
  }, [ratesDraft?.models, usageData?.tenants])
  const ratesDirty =
    !!ratesDraft && JSON.stringify(ratesDraft) !== ratesOriginal
  const ratesValidation = ratesDraft ? validateModelCreditRates(ratesDraft) : ''

  const loadSelection = useCallback(
    async (force = false) => {
      if (environment !== 'production') return
      const preserveDraft = !force && !!selectionRevision && selectionDirty
      setSelectionLoading(true)
      setSelectionError('')
      try {
        let nextRevision = ''
        const next = await api<PolicySelectionResponse>(
          '/api/baoluo/models/selection',
          {
            onRevision: (revision) => {
              nextRevision = revision ?? ''
            },
          }
        )
        if (
          (next?.version !== 1 && next?.version !== 2) ||
          !Array.isArray(next.global) ||
          !next.tenants ||
          !Array.isArray(next.users) ||
          !('publishedDefault' in next)
        )
          throw new Error('模型权限配置格式不正确')
        setSelectionData(next)
        const unchangedSelection =
          !!selectionData &&
          policySelectionSnapshot(selectionData) ===
            policySelectionSnapshot(next)
        if (!preserveDraft || unchangedSelection)
          setSelectionRevision(nextRevision)
        if (!preserveDraft || !selectionDraft) {
          const cloned = clonePolicySelectionDraft(next)
          setSelectionDraft(cloned)
          setSelectionOriginal(JSON.stringify(policySelectionPayload(cloned)))
        }
      } catch (cause) {
        setSelectionError(errorText(cause))
        if (!preserveDraft) {
          setSelectionData(null)
          setSelectionDraft(null)
          setSelectionRevision('')
        }
      } finally {
        setSelectionLoading(false)
      }
    },
    [
      environment,
      selectionData,
      selectionDirty,
      selectionDraft,
      selectionRevision,
    ]
  )

  const loadUsageAndRates = useCallback(
    async (force = false) => {
      if (environment !== 'production') return
      const preserveRates =
        !force &&
        !!ratesOriginal &&
        JSON.stringify(ratesDraft) !== ratesOriginal
      setUsageLoading(true)
      setUsageError('')
      try {
        let nextRatesRevision = ''
        const [usage, rates] = await Promise.all([
          api<UsageAdminPayload>('/api/baoluo/models/usage'),
          api<ModelCreditRates>('/api/baoluo/models/credit-rates', {
            onRevision: (revision) => {
              nextRatesRevision = revision ?? ''
            },
          }),
        ])
        setUsageData(usage)
        if (usage.unpricedModels.length) setRatesExpanded(true)
        if (!preserveRates || !ratesDraft) {
          const cloned = cloneModelCreditRates(rates)
          setRatesDraft(cloned)
          setRatesOriginal(JSON.stringify(cloned))
          setRatesRevision(nextRatesRevision)
        }
      } catch (cause) {
        setUsageError(errorText(cause))
      } finally {
        setUsageLoading(false)
      }
    },
    [environment, ratesDraft, ratesOriginal]
  )

  const load = useCallback(
    async (savedSlot?: ModelSlot) => {
      const edited = new Map(
        MODEL_SLOTS.filter(
          (slot) =>
            config !== null &&
            slot.id !== savedSlot &&
            drafts[slot.id] !== encodeRoute(config.routes[slot.id])
        ).map((slot) => [slot.id, drafts[slot.id]])
      )
      setLoading(true)
      setError('')
      setModelRevision('')
      try {
        let next: ModelConfig
        if (environment === 'test') {
          const result = await testRequest<ModelConfig>('', testRevision)
          next = result.data
          setTestRevision(result.revision)
        } else {
          let draftRevision = ''
          next = await api<ModelConfig>('/api/baoluo/models', {
            onRevision: (revision) => {
              draftRevision = revision ?? ''
            },
          })
          if (!draftRevision)
            throw new Error('模型配置缺少版本信息，请刷新后重试')
          setModelRevision(draftRevision)
        }
        setConfig(next)
        setDrafts((previous) => {
          const nextDrafts = { ...previous }
          for (const slot of MODEL_SLOTS)
            nextDrafts[slot.id] =
              edited.get(slot.id) ?? encodeRoute(next.routes[slot.id])
          return nextDrafts
        })
        if (environment === 'production')
          await Promise.all([loadSelection(), loadUsageAndRates()])
      } catch (cause) {
        setError(errorText(cause))
      } finally {
        setLoading(false)
      }
    },
    [
      config,
      drafts,
      environment,
      loadSelection,
      loadUsageAndRates,
      testRevision,
    ]
  )

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0)
    return () => window.clearTimeout(timer)
    // Initial load and environment switches reload from the server.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [environment])

  async function productionWrite(method: string, path: string, body: unknown) {
    if (!modelRevision) throw new Error('请先刷新并核对模型配置')
    const revision = modelRevision
    setModelRevision('')
    try {
      await api(path, {
        method,
        headers: { 'content-type': 'application/json', 'if-match': revision },
        body: JSON.stringify(body),
      })
    } catch (cause) {
      setError('请刷新后重新核对模型配置')
      throw cause
    }
  }

  async function saveKey(provider: string) {
    if (editingDisabled) return
    const key = (apiKeys[provider] ?? '').trim()
    if (!key) {
      toast.error(`请输入${providerLabel(provider, providers)} API Key`)
      return
    }
    setKeyBusy(provider)
    try {
      if (environment === 'test') {
        const result = await testRequest('/credential', testRevision, {
          apiKey: key,
          provider,
        })
        setTestRevision(result.revision)
      } else {
        await productionWrite('PUT', '/api/baoluo/models/credential', {
          apiKey: key,
          provider,
        })
      }
      toast.success(
        environment === 'production' ? '密钥草稿已保存' : '密钥已保存'
      )
      setApiKeys((previous) => ({ ...previous, [provider]: '' }))
      await load()
    } catch (cause) {
      if (cause instanceof ApiError && isConflictStatus(cause.status))
        toast.error(conflictRefreshMessage())
      else toast.error(errorText(cause))
    } finally {
      setKeyBusy('')
    }
  }

  async function saveRoute(slot: ModelSlot, value: string | null) {
    if (editingDisabled) return
    const model = value === null ? null : decodeRoute(value).model
    const provider =
      value === null ? DEFAULT_MODEL_PROVIDER : decodeRoute(value).provider
    setRouteBusy(slot)
    try {
      if (environment === 'test') {
        const result = await testRequest('/route', testRevision, {
          slot,
          model,
          provider,
        })
        setTestRevision(result.revision)
      } else {
        await productionWrite('PUT', '/api/baoluo/models/route', {
          slot,
          model,
          provider,
        })
      }
      toast.success(
        environment === 'production'
          ? model
            ? '模型草稿已保存'
            : '草稿已恢复为原有配置'
          : model
            ? '模型分配已保存'
            : '已恢复为原有配置'
      )
      await load(slot)
    } catch (cause) {
      if (cause instanceof ApiError && isConflictStatus(cause.status))
        toast.error(conflictRefreshMessage())
      else toast.error(errorText(cause))
    } finally {
      setRouteBusy('')
    }
  }

  async function publish() {
    if (environment !== 'production' || publishDisabled) return
    setPublishBusy(true)
    try {
      await productionWrite('POST', '/api/baoluo/models/publish-all', {})
      toast.success('已应用到正式环境，正在运行的租户需重启后生效')
      setPublishOpen(false)
      await load()
    } catch (cause) {
      if (cause instanceof ApiError && isConflictStatus(cause.status))
        toast.error(conflictRefreshMessage())
      else toast.error(errorText(cause))
    } finally {
      setPublishBusy(false)
    }
  }

  async function saveSelection() {
    if (!selectionDraft || selectionSaveDisabled) return
    setSelectionSaving(true)
    setSelectionError('')
    try {
      let nextRevision = ''
      const saved = await api<PolicySelectionResponse>(
        '/api/baoluo/models/selection',
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            'if-match': selectionRevision,
          },
          body: JSON.stringify(policySelectionPayload(selectionDraft)),
          onRevision: (value) => {
            nextRevision = value ?? ''
          },
        }
      )
      const cloned = clonePolicySelectionDraft(saved)
      setSelectionData(saved)
      setSelectionDraft(cloned)
      setSelectionOriginal(JSON.stringify(policySelectionPayload(cloned)))
      setSelectionRevision(nextRevision)
      toast.success('对话模型权限已保存并立即生效')
      await load()
    } catch (cause) {
      if (cause instanceof ApiError && isConflictStatus(cause.status)) {
        setSelectionRevision('')
        setSelectionError(conflictRefreshMessage())
        toast.error(conflictRefreshMessage())
      } else {
        setSelectionError(errorText(cause))
        toast.error(errorText(cause))
      }
    } finally {
      setSelectionSaving(false)
    }
  }

  function updateDraft(updater: (draft: PolicySelectionDraft) => void) {
    setSelectionDraft((previous) => {
      if (!previous || selectionEditingDisabled) return previous
      const next = copyPolicySelectionDraft(previous)
      updater(next)
      return next
    })
  }

  function setGlobalReasoningMode(value: string) {
    if (value !== 'inherit' && value !== 'locked' && value !== 'configurable')
      return
    updateDraft((draft) => {
      draft.reasoningMode = value
    })
  }

  function setGlobalReasoningDefault(value: string) {
    updateDraft((draft) => {
      draft.reasoningDefault = value
    })
  }

  function setGlobalReasoningAllowed(value: string[]) {
    updateDraft((draft) => {
      draft.reasoningAllowed = [...new Set(value)]
    })
  }

  function setGlobalFallback(value: string) {
    updateDraft((draft) => {
      const route = value === INHERIT_ROUTE ? null : decodeRoute(value)
      draft.quotaFallback = value
      draft.globalFallbackModel = route ? { ...route } : null
      draft.globalFallbackPresent = true
      draft.quotaFallbackModel = route ? { ...route } : null
      draft.quotaDefaultsPresent = true
      draft.quotaDefaultsIsNull = false
      draft.quotaTouched = true
      draft.fallbackTouched = true
    })
  }

  function setTenantReasoningMode(name: string, value: string) {
    updateDraft((draft) => {
      const entry = draft.tenants[name]
      if (!entry) return
      if (value === 'inherit') {
        delete entry.reasoning
        return
      }
      if (value !== 'locked' && value !== 'configurable') return
      entry.reasoning = {
        mode: value,
        ...(entry.reasoning?.defaultEffort
          ? { defaultEffort: entry.reasoning.defaultEffort }
          : {}),
        ...(value === 'configurable' && entry.reasoning?.allowedEfforts?.length
          ? { allowedEfforts: [...entry.reasoning.allowedEfforts] }
          : {}),
        ...(entry.reasoning?.perModel === undefined
          ? {}
          : { perModel: { ...entry.reasoning.perModel } }),
      }
    })
  }

  function setTenantReasoningDefault(name: string, value: string) {
    updateDraft((draft) => {
      const reasoning = draft.tenants[name]?.reasoning
      if (!reasoning) return
      if (value) reasoning.defaultEffort = value
      else delete reasoning.defaultEffort
    })
  }

  function setTenantReasoningAllowed(name: string, value: string[]) {
    updateDraft((draft) => {
      const reasoning = draft.tenants[name]?.reasoning
      if (!reasoning) return
      const levels = [...new Set(value)]
      if (levels.length) reasoning.allowedEfforts = levels
      else delete reasoning.allowedEfforts
    })
  }

  function tenantQuotaVisibility(
    entry: PolicyTenantSelection
  ): 'inherit' | 'show' | 'hide' {
    if (entry.quota?.visible === true) return 'show'
    if (entry.quota?.visible === false) return 'hide'
    return 'inherit'
  }

  function setTenantQuotaVisibility(name: string, value: string) {
    updateDraft((draft) => {
      const entry = draft.tenants[name]
      if (!entry) return
      if (value === 'inherit') {
        if (entry.quota) {
          delete entry.quota.visible
          if (
            entry.quota.weeklyCredits === undefined &&
            entry.quota.fallbackModel === undefined
          )
            delete entry.quota
        }
        return
      }
      entry.quota ??= {}
      entry.quota.visible = value === 'show'
    })
  }

  function setTenantWeeklyCredits(name: string, value: string) {
    updateDraft((draft) => {
      const entry = draft.tenants[name]
      if (!entry) return
      const trimmed = value.trim()
      if (!trimmed) {
        if (entry.quota) {
          delete entry.quota.weeklyCredits
          if (
            entry.quota.visible === undefined &&
            entry.quota.fallbackModel === undefined
          )
            delete entry.quota
        }
        return
      }
      const parsed = Number(trimmed)
      entry.quota ??= {}
      entry.quota.weeklyCredits =
        Number.isFinite(parsed) && parsed > 0 ? parsed : -1
    })
  }

  function setTenantFallback(name: string, value: string) {
    updateDraft((draft) => {
      const entry = draft.tenants[name]
      if (!entry) return
      if (value === INHERIT_ROUTE) {
        delete entry.fallbackModel
        if (entry.quota) {
          delete entry.quota.fallbackModel
          if (
            entry.quota.visible === undefined &&
            entry.quota.weeklyCredits === undefined
          )
            delete entry.quota
        }
        return
      }
      delete entry.fallbackModel
      entry.quota ??= {}
      entry.quota.fallbackModel = decodeRoute(value)
    })
  }

  function globalReasoningSummary() {
    if (!selectionDraft || selectionDraft.reasoningMode === 'inherit')
      return '按模型自身默认行为运行，客户端不显示思考强度开关。'
    if (selectionDraft.reasoningMode === 'locked')
      return `锁定为「${effortShort(selectionDraft.reasoningDefault)}」，客户端不显示思考强度。`
    const levels = selectionDraft.reasoningAllowed.length
      ? selectionDraft.reasoningAllowed.map(effortShort).join(' / ')
      : '全部已声明档位'
    return `允许租户通过滑动条在「${levels}」间切换，默认「${effortShort(selectionDraft.reasoningDefault)}」（默认档不在按钮上显示）。`
  }

  function updateRates(update: (draft: ModelCreditRates) => void) {
    setRatesDraft((previous) => {
      if (!previous) return previous
      const next = cloneModelCreditRates(previous)
      update(next)
      return next
    })
  }

  function addRateRow() {
    const id = newRateModel.trim()
    if (!id || !ratesDraft || Object.hasOwn(ratesDraft.models, id)) return
    updateRates((draft) => {
      draft.models[id] = {
        inputPerM: 0,
        cacheReadPerM: 0,
        cacheWritePerM: 0,
        outputPerM: 0,
        reasoningIncludedInOutput: true,
      }
    })
    setNewRateModel('')
  }

  async function refreshUsage() {
    if (!usageData || (!ratesRevision && !modelRevision) || usageLoading) return
    if (ratesDirty) {
      toast.error('请先保存 Credits 折算表，再重新统计用量。')
      return
    }
    setUsageLoading(true)
    setUsageError('')
    try {
      const refreshed = await api<UsageAdminPayload>(
        '/api/baoluo/models/usage/refresh',
        {
          method: 'POST',
          headers: { 'if-match': ratesRevision || modelRevision },
        }
      )
      setUsageData(refreshed)
      toast.success('本周对话用量已重新统计')
    } catch (cause) {
      const message =
        cause instanceof ApiError && isConflictStatus(cause.status)
          ? conflictRefreshMessage()
          : errorText(cause)
      if (cause instanceof ApiError && isConflictStatus(cause.status))
        setRatesRevision('')
      setUsageError(message)
      toast.error(message)
    } finally {
      setUsageLoading(false)
    }
  }

  async function saveRates() {
    if (!ratesDraft || !ratesRevision || ratesSaving) return
    const invalid = validateModelCreditRates(ratesDraft)
    if (invalid) {
      setUsageError(invalid)
      toast.error(invalid)
      return
    }
    setRatesSaving(true)
    setUsageError('')
    try {
      let nextRevision = ''
      const saved = await api<ModelCreditRates>(
        '/api/baoluo/models/credit-rates',
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            'if-match': ratesRevision,
          },
          body: JSON.stringify(ratesDraft),
          onRevision: (revision) => {
            nextRevision = revision ?? ''
          },
        }
      )
      const cloned = cloneModelCreditRates(saved)
      setRatesDraft(cloned)
      setRatesOriginal(JSON.stringify(cloned))
      setRatesRevision(nextRevision)
      toast.success('Credits 折算表已保存并重算用量')
      await loadUsageAndRates(true)
    } catch (cause) {
      if (cause instanceof ApiError && isConflictStatus(cause.status)) {
        setRatesRevision('')
        setUsageError(conflictRefreshMessage())
        toast.error(conflictRefreshMessage())
      } else {
        setUsageError(errorText(cause))
        toast.error(errorText(cause))
      }
    } finally {
      setRatesSaving(false)
    }
  }

  const filteredUsers = useMemo(() => {
    const query = tenantQuery.trim().toLocaleLowerCase()
    return (selectionData?.users ?? []).filter((user) => {
      const entry = selectionDraft?.tenants[user.name]
      const hasPolicyOverride =
        !!entry &&
        (entry.reasoning != null ||
          entry.fallbackModel != null ||
          (!!entry.quota && Object.keys(entry.quota).length > 0))
      if (
        !tenantMatchesPermissionFilter(entry, tenantFilter) &&
        !(tenantFilter === 'custom' && hasPolicyOverride)
      )
        return false
      return (
        !query ||
        user.name.toLocaleLowerCase().includes(query) ||
        user.displayName.toLocaleLowerCase().includes(query)
      )
    })
  }, [tenantFilter, selectionData?.users, selectionDraft?.tenants, tenantQuery])
  const tenantPager = useClientPagination(filteredUsers, {
    resetKey: `${tenantQuery.trim()}|${tenantFilter}`,
  })

  function openTenantDrawer(name: string) {
    const entry = selectionDraft?.tenants[name]
    if (!entry) return
    drawerSnapshot.current = cloneTenantEntry(entry)
    drawerCompleted.current = false
    setDrawerTenant(name)
  }
  function closeTenantDrawer(restore: boolean) {
    if (restore && drawerTenant && drawerSnapshot.current) {
      const snapshot = drawerSnapshot.current
      updateDraft((draft) => {
        draft.tenants[drawerTenant] = cloneTenantEntry(snapshot)
      })
    }
    drawerSnapshot.current = null
    setDrawerTenant('')
  }

  function effectiveTenantModels(name: string): ModelRoute[] {
    const entry = selectionDraft?.tenants[name]
    return !entry || entry.models === null
      ? (selectionDraft?.global ?? [])
      : entry.models
  }

  return (
    <div className='space-y-5'>
      <PageHeader
        title='模型管理'
        actions={
          <Button
            variant='outline'
            disabled={switchingDisabled}
            onClick={() => void load()}
          >
            <RefreshCw className={loading ? 'animate-spin' : ''} />
            刷新
          </Button>
        }
      />
      <div className='flex flex-wrap items-center justify-between gap-3'>
        <Tabs
          value={environment}
          onValueChange={(value) => {
            if (switchingDisabled) return
            setEnvironment(value as 'production' | 'test')
            setConfig(null)
            setApiKeys({})
            setDrafts(emptyDrafts())
            setTestRevision('')
            setModelRevision('')
          }}
        >
          <TabsList>
            <TabsTrigger value='production'>正式环境</TabsTrigger>
            <TabsTrigger value='test'>测试环境 · 3080</TabsTrigger>
          </TabsList>
        </Tabs>
        {environment === 'production' && (
          <div className='flex min-w-0 flex-1 items-center justify-between gap-3 rounded-lg border border-card-border bg-surface-sunken px-4 py-2.5 text-sm'>
            <div className='flex min-w-0 items-center gap-2'>
              {unsaved ? (
                <>
                  <span
                    aria-hidden
                    className='size-1.5 shrink-0 rounded-full bg-warning'
                  />
                  <span>有未保存的修改</span>
                </>
              ) : null}
            </div>
            <Button
              disabled={publishDisabled}
              onClick={() => setPublishOpen(true)}
            >
              应用到正式环境
            </Button>
          </div>
        )}
      </div>
      {error && (
        <p role='alert' className='text-sm text-destructive'>
          {error}{' '}
          <Button variant='link' size='sm' onClick={() => void load()}>
            刷新
          </Button>
        </p>
      )}
      {loading && !config && (
        <p className='text-sm text-muted-foreground'>正在读取模型配置…</p>
      )}
      {environment === 'production' && (
        <Tabs
          value={section}
          onValueChange={(value) => {
            setParams({
              section:
                value === 'permissions' || value === 'usage' ? value : '',
            })
            if (value === 'usage' && !usageData && !usageLoading)
              void loadUsageAndRates()
          }}
        >
          <TabsList>
            <TabsTrigger value='assignment'>
              供应商与模型分配
              {unsaved ? ' · 未保存' : ''}
            </TabsTrigger>
            <TabsTrigger value='permissions'>
              对话模型权限
              {selectionDirty ? ' · 未保存' : ''}
            </TabsTrigger>
            <TabsTrigger value='usage'>
              本周用量
              {usageSummary.degradedCount > 0
                ? ` · ${usageSummary.degradedCount} 降级`
                : ''}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      )}
      {config && (environment === 'test' || section === 'assignment') && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>模型供应商</CardTitle>
            </CardHeader>
            <CardContent className='divide-y divide-border'>
              {providers.map((provider) => (
                <form
                  key={provider.id}
                  className='grid grid-cols-1 items-center gap-3 py-3 md:grid-cols-[minmax(0,1fr)_minmax(240px,360px)_auto]'
                  onSubmit={(event) => {
                    event.preventDefault()
                    void saveKey(provider.id)
                  }}
                >
                  <div className='flex min-w-0 flex-wrap items-center gap-2'>
                    <div className='font-medium'>{provider.label}</div>
                    <StatusTag
                      tone={
                        provider.credentialConfigured ? 'success' : 'warning'
                      }
                    >
                      {provider.credentialConfigured
                        ? '密钥已配置'
                        : '未配置密钥'}
                    </StatusTag>
                    {provider.credentialConfigured ? (
                      <span className='text-xs text-muted-foreground'>
                        已保存 {maskSavedSecret(true)}
                      </span>
                    ) : null}
                  </div>
                  <Input
                    type='password'
                    autoComplete='new-password'
                    placeholder='输入新密钥以保存或替换，保存后不回显'
                    disabled={editingDisabled}
                    aria-label={provider.label + ' API Key'}
                    value={apiKeys[provider.id] ?? ''}
                    onChange={(event) =>
                      setApiKeys((previous) => ({
                        ...previous,
                        [provider.id]: event.target.value,
                      }))
                    }
                  />
                  <Button
                    type='submit'
                    variant='outline'
                    disabled={
                      !(apiKeys[provider.id] ?? '').trim() || editingDisabled
                    }
                  >
                    {keyBusy === provider.id
                      ? '保存中…'
                      : environment === 'production'
                        ? '保存密钥草稿'
                        : '保存密钥'}
                  </Button>
                </form>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>模型分配</CardTitle>
            </CardHeader>
            <CardContent>
              {!providers.some((provider) => provider.credentialConfigured) && (
                <p className='mb-3 text-sm text-warning'>
                  请先配置 API Key，再分配模型。
                </p>
              )}
              <div className='divide-y divide-border'>
                {MODEL_SLOTS.map((slot) => {
                  const current = config.routes[slot.id]
                  const draft = drafts[slot.id]
                  const selected =
                    draft && draft !== INHERIT_ROUTE
                      ? providers
                          .find(
                            (provider) =>
                              provider.id === decodeRoute(draft).provider
                          )
                          ?.models.find(
                            (model) => model.id === decodeRoute(draft).model
                          )
                      : undefined
                  const canUse = !!providers.find(
                    (provider) =>
                      provider.id === decodeRoute(draft || '').provider
                  )?.credentialConfigured
                  return (
                    <div key={slot.id} className='space-y-2 py-3'>
                      <div className='grid grid-cols-1 items-center gap-3 md:grid-cols-[180px_minmax(240px,360px)_auto_auto]'>
                        <div>
                          <div className='font-medium'>{slot.title}</div>
                          {slot.note ? (
                            <p className='text-xs text-muted-foreground'>
                              {slot.note}
                            </p>
                          ) : null}
                        </div>
                        <Select
                          value={draft || INHERIT_ROUTE}
                          disabled={editingDisabled}
                          onValueChange={(value) =>
                            setDrafts((previous) => ({
                              ...previous,
                              [slot.id]: value,
                            }))
                          }
                        >
                          <SelectTrigger
                            className='w-full min-w-60'
                            aria-label={slot.title + '模型'}
                          >
                            <SelectValue placeholder='选择模型' />
                          </SelectTrigger>
                          <SelectContent>
                            {!current && (
                              <SelectItem value={INHERIT_ROUTE} disabled>
                                {environment === 'test'
                                  ? '沿用测试原配置'
                                  : '沿用原有配置'}
                              </SelectItem>
                            )}
                            {providers.flatMap((provider) =>
                              modelsForSlot(provider, slot).map((model) => (
                                <SelectItem
                                  key={provider.id + '::' + model.id}
                                  value={provider.id + '::' + model.id}
                                >
                                  {providers.length > 1
                                    ? provider.label + ' / '
                                    : ''}
                                  {model.id}
                                  {slot.id === 'videoToPrompt' &&
                                  model.capabilities.includes('audio')
                                    ? ' · 支持音频'
                                    : ''}
                                </SelectItem>
                              ))
                            )}
                          </SelectContent>
                        </Select>
                        <div className='flex flex-wrap items-center gap-2'>
                          <span className='text-xs text-muted-foreground'>
                            {current
                              ? '当前：' + routeText(current, providers)
                              : '当前：沿用原有配置'}
                          </span>
                          <StatusTag tone={current ? 'success' : 'muted'}>
                            {current ? '已分配' : '沿用配置'}
                          </StatusTag>
                        </div>
                        <div className='flex flex-wrap items-center gap-2'>
                          <Button
                            size='sm'
                            variant='outline'
                            disabled={
                              editingDisabled ||
                              !draft ||
                              draft === INHERIT_ROUTE ||
                              !canUse ||
                              draft === encodeRoute(current)
                            }
                            onClick={() => void saveRoute(slot.id, draft)}
                          >
                            {routeBusy === slot.id
                              ? '保存中…'
                              : environment === 'production'
                                ? '保存草稿'
                                : '保存'}
                          </Button>
                          {(current || (draft && draft !== INHERIT_ROUTE)) && (
                            <Button
                              size='sm'
                              variant='ghost'
                              disabled={editingDisabled}
                              onClick={() => void saveRoute(slot.id, null)}
                            >
                              {environment === 'production'
                                ? '恢复原配置'
                                : '恢复原有配置'}
                            </Button>
                          )}
                        </div>
                      </div>
                      {slot.id === 'conversation' &&
                        selected &&
                        !selected.capabilities.includes('image') && (
                          <p className='text-xs text-warning'>
                            该模型未声明图片输入能力，依赖看图的工具可能无法工作。
                          </p>
                        )}
                    </div>
                  )
                })}
              </div>
            </CardContent>
          </Card>
        </>
      )}

      {environment === 'production' && section === 'permissions' && (
        <div className='space-y-4'>
          {selectionError && (
            <p role='alert' className='text-sm text-destructive'>
              {selectionError}{' '}
              <Button
                variant='link'
                size='sm'
                onClick={() => void loadSelection(true)}
              >
                刷新
              </Button>
            </p>
          )}
          {selectionLoading && !selectionDraft && (
            <p className='text-sm text-muted-foreground'>正在读取权限配置…</p>
          )}
          {selectionData && selectionDraft && (
            <>
              <Card>
                <CardHeader>
                  <CardTitle className='text-base font-semibold'>
                    全局默认对话模型
                  </CardTitle>
                </CardHeader>
                <CardContent className='space-y-4'>
                  <div className='grid gap-4 lg:grid-cols-2'>
                    <div className='space-y-2'>
                      <div className='text-sm font-medium'>可用模型</div>
                      <div className='space-y-2 rounded-lg bg-surface-sunken p-3'>
                        {configuredSelection.map((route) => {
                          const checked = containsRoute(
                            selectionDraft.global,
                            route
                          )
                          return (
                            <label
                              key={encodeRoute(route)}
                              className='flex items-center gap-2 text-sm'
                            >
                              <Checkbox
                                checked={checked}
                                disabled={selectionEditingDisabled}
                                onCheckedChange={(value) =>
                                  updateDraft((draft) => {
                                    if (value === true) {
                                      if (!containsRoute(draft.global, route))
                                        draft.global = [...draft.global, route]
                                    } else {
                                      draft.global = draft.global.filter(
                                        (item) => !sameRoute(item, route)
                                      )
                                    }
                                    for (const entry of Object.values(
                                      draft.tenants
                                    )) {
                                      if (
                                        entry.models === null &&
                                        entry.defaultModel &&
                                        !containsRoute(
                                          draft.global,
                                          entry.defaultModel
                                        )
                                      )
                                        entry.defaultModel = null
                                    }
                                  })
                                }
                              />
                              {routeText(route, providers)}
                            </label>
                          )
                        })}
                        {!configuredSelection.length && (
                          <p className='text-sm text-muted-foreground'>
                            暂无已配置密钥的对话模型
                          </p>
                        )}
                      </div>
                    </div>
                    <div className='space-y-2'>
                      <div className='text-sm font-medium'>回退顺序</div>
                      <div className='divide-y divide-border rounded-lg bg-surface-sunken px-3'>
                        {selectionDraft.global.map((route, index) => (
                          <div
                            key={encodeRoute(route)}
                            className='flex items-center gap-2 py-2 text-sm'
                          >
                            <span className='w-6 text-muted-foreground tabular-nums'>
                              {index + 1}
                            </span>
                            <span className='min-w-0 flex-1'>
                              {routeText(route, providers)}
                              {!routeIsConfigured(route, configuredSelection)
                                ? ' · 尚未配置'
                                : ''}
                            </span>
                            <Button
                              size='sm'
                              variant='outline'
                              disabled={selectionEditingDisabled || index === 0}
                              onClick={() =>
                                updateDraft((draft) => {
                                  draft.global = reorderRoute(
                                    draft.global,
                                    index,
                                    -1
                                  )
                                })
                              }
                            >
                              上移
                            </Button>
                            <Button
                              size='sm'
                              variant='outline'
                              disabled={
                                selectionEditingDisabled ||
                                index === selectionDraft.global.length - 1
                              }
                              onClick={() =>
                                updateDraft((draft) => {
                                  draft.global = reorderRoute(
                                    draft.global,
                                    index,
                                    1
                                  )
                                })
                              }
                            >
                              下移
                            </Button>
                          </div>
                        ))}
                        {!selectionDraft.global.length && (
                          <p className='py-3 text-sm text-muted-foreground'>
                            尚未选择全局可用模型
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                  <p className='text-sm'>
                    最终默认模型：
                    {automaticDefault(
                      selectionDraft.global,
                      selectionData.publishedDefault
                    )
                      ? routeText(
                          automaticDefault(
                            selectionDraft.global,
                            selectionData.publishedDefault
                          )!,
                          providers
                        )
                      : '无可用模型'}
                  </p>
                </CardContent>
              </Card>

              <div className='grid gap-4 xl:grid-cols-2'>
                <Card>
                  <CardHeader>
                    <CardTitle className='text-base'>
                      全局思考强度策略
                    </CardTitle>
                  </CardHeader>
                  <CardContent className='space-y-4'>
                    <div className='space-y-2'>
                      <div className='text-sm font-medium'>策略模式</div>
                      <Select
                        value={selectionDraft.reasoningMode}
                        disabled={selectionEditingDisabled}
                        onValueChange={setGlobalReasoningMode}
                      >
                        <SelectTrigger aria-label='全局思考档位策略'>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value='inherit'>按模型默认</SelectItem>
                          <SelectItem value='locked'>锁定档位</SelectItem>
                          <SelectItem value='configurable'>
                            允许滑动自选
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    {selectionDraft.reasoningMode !== 'inherit' && (
                      <div className='grid gap-4 md:grid-cols-2'>
                        <div className='space-y-2'>
                          <div className='text-sm font-medium'>默认档位</div>
                          <Select
                            value={
                              selectionDraft.reasoningDefault || INHERIT_ROUTE
                            }
                            disabled={selectionEditingDisabled}
                            onValueChange={(value) =>
                              setGlobalReasoningDefault(
                                value === INHERIT_ROUTE ? '' : value
                              )
                            }
                          >
                            <SelectTrigger aria-label='全局默认思考档位'>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value={INHERIT_ROUTE}>
                                按模型默认
                              </SelectItem>
                              {REASONING_EFFORT_OPTIONS.map((option) => (
                                <SelectItem
                                  key={option.value}
                                  value={option.value}
                                >
                                  {option.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        {selectionDraft.reasoningMode === 'configurable' && (
                          <fieldset className='space-y-2'>
                            <legend className='text-sm font-medium'>
                              开放档位（留空表示全部）
                            </legend>
                            <div className='grid grid-cols-2 gap-2 rounded-lg bg-surface-sunken p-3 sm:grid-cols-4'>
                              {REASONING_EFFORT_OPTIONS.map((option) => (
                                <label
                                  key={option.value}
                                  className='flex items-center gap-2 text-sm'
                                >
                                  <Checkbox
                                    checked={selectionDraft.reasoningAllowed.includes(
                                      option.value
                                    )}
                                    disabled={selectionEditingDisabled}
                                    onCheckedChange={(checked) => {
                                      const current =
                                        selectionDraft.reasoningAllowed
                                      setGlobalReasoningAllowed(
                                        checked === true
                                          ? [...current, option.value]
                                          : current.filter(
                                              (value) => value !== option.value
                                            )
                                      )
                                    }}
                                  />
                                  {option.short}
                                </label>
                              ))}
                            </div>
                          </fieldset>
                        )}
                      </div>
                    )}
                    <p className='rounded-lg bg-surface-sunken p-3 text-sm text-muted-foreground'>
                      {globalReasoningSummary()}
                    </p>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className='text-base'>
                      每周统一额度与降级
                    </CardTitle>
                    <p className='text-xs text-muted-foreground'>
                      所有已选模型共用，每周一 00:00（北京时间）重置
                    </p>
                  </CardHeader>
                  <CardContent className='space-y-4'>
                    <div className='flex items-center justify-between gap-4 rounded-lg bg-surface-sunken p-3'>
                      <div>
                        <div className='text-sm font-medium'>
                          客户端展示本周总额度百分比
                        </div>
                        <p className='mt-1 text-xs text-muted-foreground'>
                          仅对已开通自选的租户显示，不展示 Credits 或单价
                        </p>
                      </div>
                      <Switch
                        checked={selectionDraft.quotaVisible}
                        disabled={selectionEditingDisabled}
                        aria-label='客户端周用量可见'
                        onCheckedChange={(checked) =>
                          updateDraft((draft) => {
                            draft.quotaVisible = checked
                            draft.quotaTouched = true
                          })
                        }
                      />
                    </div>
                    <div className='grid gap-4 md:grid-cols-2'>
                      <label className='space-y-2'>
                        <span className='text-sm font-medium'>
                          全局每周统一上限（Credits）
                        </span>
                        <Input
                          inputMode='decimal'
                          value={selectionDraft.quotaWeeklyCredits}
                          placeholder='留空不限，所有已选模型共用'
                          disabled={selectionEditingDisabled}
                          aria-label='全局每周 Credits 上限'
                          onChange={(event) =>
                            updateDraft((draft) => {
                              draft.quotaWeeklyCredits = event.target.value
                              draft.quotaTouched = true
                            })
                          }
                        />
                      </label>
                      <div className='space-y-2'>
                        <div className='text-sm font-medium'>
                          超额自动降级模型
                        </div>
                        <Select
                          value={selectionDraft.quotaFallback}
                          disabled={selectionEditingDisabled}
                          onValueChange={setGlobalFallback}
                        >
                          <SelectTrigger aria-label='全局超额降级模型'>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={INHERIT_ROUTE}>
                              自动（全局已发布对话模型）
                            </SelectItem>
                            {selectionCandidates.map((route) => (
                              <SelectItem
                                key={encodeRoute(route)}
                                value={encodeRoute(route)}
                                disabled={
                                  !routeIsConfigured(route, configuredSelection)
                                }
                              >
                                {routeText(route, providers)}
                                {!routeIsConfigured(route, configuredSelection)
                                  ? ' · 尚未配置'
                                  : ''}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    {parsePositiveCredits(selectionDraft.quotaWeeklyCredits) ===
                      'invalid' && (
                      <p role='alert' className='text-sm text-destructive'>
                        每周 Credits 上限必须是正数，或留空表示不限。
                      </p>
                    )}
                  </CardContent>
                </Card>
              </div>

              <Card className='gap-0 overflow-hidden py-0'>
                <div className='flex flex-wrap items-center gap-2 border-b border-border px-4 py-3'>
                  <Input
                    className='max-w-xs'
                    aria-label='搜索成员'
                    placeholder='搜索姓名或登录名'
                    value={tenantQuery}
                    onChange={(event) => setTenantQuery(event.target.value)}
                  />
                  <Select
                    value={tenantFilter}
                    onValueChange={(value) =>
                      setTenantFilter(value as TenantPermissionFilter)
                    }
                  >
                    <SelectTrigger className='w-40' aria-label='筛选成员权限'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value='all'>全部</SelectItem>
                      <SelectItem value='authorized'>已开通自选</SelectItem>
                      <SelectItem value='custom'>单独配置过</SelectItem>
                    </SelectContent>
                  </Select>
                  <span className='ms-auto text-xs text-muted-foreground'>
                    共 {filteredUsers.length} 人
                  </span>
                </div>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>成员</TableHead>
                      <TableHead>自选</TableHead>
                      <TableHead>配置方式</TableHead>
                      <TableHead>默认模型</TableHead>
                      <TableHead>思考策略 / 本周</TableHead>
                      <TableHead className='text-end'>操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {tenantPager.pageRows.map((user) => {
                      const entry = selectionDraft.tenants[user.name]
                      return (
                        <TableRow key={user.name}>
                          <TableCell>
                            <div className='font-medium'>
                              {user.displayName || user.name}
                            </div>
                            <div className='text-xs text-muted-foreground'>
                              {user.name}
                            </div>
                          </TableCell>
                          <TableCell>
                            <Switch
                              checked={!!entry}
                              disabled={selectionEditingDisabled}
                              aria-label={user.name + ' 对话模型权限'}
                              onCheckedChange={(enabled) =>
                                updateDraft((draft) => {
                                  if (enabled) {
                                    draft.tenants[user.name] = {
                                      models: null,
                                      defaultModel: null,
                                    }
                                  } else {
                                    delete draft.tenants[user.name]
                                    if (drawerTenant === user.name) {
                                      drawerSnapshot.current = null
                                      setDrawerTenant('')
                                    }
                                  }
                                })
                              }
                            />
                          </TableCell>
                          <TableCell>{tenantConfigLabel(entry)}</TableCell>
                          <TableCell>
                            {!entry
                              ? '—'
                              : entry.defaultModel
                                ? routeText(entry.defaultModel, providers)
                                : '自动选择'}
                          </TableCell>
                          <TableCell>
                            {!entry ? (
                              '—'
                            ) : (
                              <div className='space-y-1 text-xs'>
                                <div>
                                  {tenantReasoningSummary(
                                    entry,
                                    selectionDraft
                                  )}
                                </div>
                                {usageData?.tenants[user.name] && (
                                  <div className='text-muted-foreground'>
                                    本周{' '}
                                    {usageData.tenants[user.name]!
                                      .usedPercent !== null
                                      ? `${usageData.tenants[user.name]!.usedPercent}%`
                                      : `${formatCredits(usageData.tenants[user.name]!.usedCredits)} Cr`}
                                    {usageData.tenants[user.name]!.exceeded
                                      ? ' · 已降级'
                                      : ''}
                                  </div>
                                )}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className='text-end'>
                            <Button
                              size='sm'
                              variant='outline'
                              disabled={!entry || selectionEditingDisabled}
                              onClick={() => openTenantDrawer(user.name)}
                            >
                              配置
                            </Button>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                    {!filteredUsers.length && (
                      <TableRow>
                        <TableCell
                          colSpan={6}
                          className='h-24 text-center text-muted-foreground'
                        >
                          没有匹配的成员。
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
                <div className='px-4 py-3'>
                  <DataPagination
                    total={tenantPager.total}
                    page={tenantPager.page}
                    pageSize={tenantPager.pageSize}
                    onPageChange={tenantPager.setPage}
                    onPageSizeChange={tenantPager.setPageSize}
                  />
                </div>
              </Card>
              <div className='flex flex-wrap items-center justify-between gap-2 rounded-lg border border-card-border bg-card px-4 py-3'>
                {validation ? (
                  <p className='text-sm text-warning'>{validation}</p>
                ) : selectionDirty ? (
                  <p className='flex items-center gap-2 text-sm'>
                    <span
                      aria-hidden
                      className='size-1.5 shrink-0 rounded-full bg-warning'
                    />
                    有未保存的修改
                  </p>
                ) : (
                  <p className='text-sm text-muted-foreground'>
                    保存后立即生效
                  </p>
                )}
                <Button
                  disabled={selectionSaveDisabled}
                  onClick={() => void saveSelection()}
                >
                  {selectionSaving ? '保存中…' : '保存并立即生效'}
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {environment === 'production' && section === 'usage' && (
        <div className='space-y-4'>
          {usageError && (
            <p role='alert' className='text-sm text-destructive'>
              {usageError}{' '}
              <Button
                variant='link'
                size='sm'
                onClick={() => void loadUsageAndRates(true)}
              >
                {ratesDirty ? '放弃本地折算草稿并重读' : '重试读取用量与折算表'}
              </Button>
            </p>
          )}
          {usageLoading && !usageData && (
            <p className='text-sm text-muted-foreground'>
              正在读取本周对话用量…
            </p>
          )}
          {usageData && (
            <>
              <div className='grid gap-3 sm:grid-cols-2 xl:grid-cols-4'>
                <Card>
                  <CardContent className='space-y-1 p-4'>
                    <p className='text-xs text-muted-foreground'>
                      本周对话总估算
                    </p>
                    <p className='text-2xl font-semibold tabular-nums'>
                      {formatCredits(usageData.poolEstimatedCredits)}{' '}
                      <span className='text-sm font-normal text-muted-foreground'>
                        Credits
                      </span>
                    </p>
                    <p className='text-xs text-muted-foreground'>
                      当前校准系数 ×{usageData.calibrationFactor}
                    </p>
                  </CardContent>
                </Card>
                <Card>
                  <CardContent className='space-y-1 p-4'>
                    <p className='text-xs text-muted-foreground'>
                      超额降级租户
                    </p>
                    <p
                      className={
                        'text-2xl font-semibold tabular-nums ' +
                        (usageSummary.degradedCount ? 'text-warning' : '')
                      }
                    >
                      {usageSummary.degradedCount}{' '}
                      <span className='text-sm font-normal text-muted-foreground'>
                        / {usageSummary.total} 人
                      </span>
                    </p>
                    <p className='text-xs text-muted-foreground'>
                      {usageSummary.activeCount} 人本周有对话消耗
                    </p>
                  </CardContent>
                </Card>
                <Card>
                  <CardContent className='space-y-1 p-4'>
                    <p className='text-xs text-muted-foreground'>
                      下次自然周重置
                    </p>
                    <p className='text-lg font-semibold tabular-nums'>
                      {formatShanghaiTime(usageData.resetAt)}
                    </p>
                    <p className='text-xs text-muted-foreground'>
                      每周一 00:00（北京时间）自动恢复
                    </p>
                  </CardContent>
                </Card>
                <Card>
                  <CardContent className='space-y-1 p-4'>
                    <p className='text-xs text-muted-foreground'>
                      最近统计时间
                    </p>
                    <p className='text-lg font-semibold tabular-nums'>
                      {formatShanghaiTime(usageData.updatedAt)}
                    </p>
                    <Button
                      size='sm'
                      variant='link'
                      className='h-auto px-0'
                      disabled={
                        usageLoading ||
                        ratesDirty ||
                        (!ratesRevision && !modelRevision)
                      }
                      onClick={() => void refreshUsage()}
                    >
                      立即重新统计
                    </Button>
                  </CardContent>
                </Card>
              </div>

              {!!usageData.unpricedModels.length && (
                <p
                  role='status'
                  className='rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm'
                >
                  以下模型尚未配置折算单价，暂按 0 计算：
                  {usageData.unpricedModels.join('、')}
                </p>
              )}
              {!!usageData.scanErrors.length && (
                <p
                  role='status'
                  className='rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm'
                >
                  部分租户数据库读取失败：
                  {usageData.scanErrors
                    .map((item) => `${item.tenant} (${item.message})`)
                    .join('；')}
                </p>
              )}

              <Card className='gap-0 overflow-hidden py-0'>
                <CardHeader className='flex flex-row flex-wrap items-center justify-between gap-2 border-b px-4 py-3'>
                  <div>
                    <p className='text-xs text-muted-foreground'>
                      统计周期 {formatShanghaiTime(usageData.weekStart)} →{' '}
                      {formatShanghaiTime(usageData.resetAt)} · 仅对话模型
                    </p>
                    <CardTitle className='mt-1 text-base'>
                      租户本周用量
                    </CardTitle>
                  </div>
                  <Button
                    size='sm'
                    variant='outline'
                    disabled={
                      usageLoading ||
                      ratesDirty ||
                      (!ratesRevision && !modelRevision)
                    }
                    onClick={() => void refreshUsage()}
                  >
                    {usageLoading ? '统计中…' : '刷新用量'}
                  </Button>
                </CardHeader>
                <CardContent className='overflow-x-auto p-0'>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>租户</TableHead>
                        <TableHead>已用 / 上限</TableHead>
                        <TableHead>额度进度</TableHead>
                        <TableHead>状态</TableHead>
                        <TableHead>客户端</TableHead>
                        <TableHead>主要模型占比</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {Object.entries(usageData.tenants).map(([name, snap]) => {
                        const user = selectionData?.users.find(
                          (item) => item.name === name
                        )
                        const percent = snap.usedPercent
                        return (
                          <TableRow key={name}>
                            <TableCell>
                              <div className='font-medium'>
                                {user?.displayName || name}
                              </div>
                              <div className='text-xs text-muted-foreground'>
                                {name}
                              </div>
                            </TableCell>
                            <TableCell className='whitespace-nowrap tabular-nums'>
                              <span className='font-medium'>
                                {formatCredits(snap.usedCredits)}
                              </span>{' '}
                              <span className='text-muted-foreground'>
                                /{' '}
                                {snap.weeklyCredits != null
                                  ? formatCredits(snap.weeklyCredits)
                                  : '不限'}
                              </span>
                            </TableCell>
                            <TableCell className='min-w-40'>
                              {percent === null ? (
                                <span className='text-muted-foreground'>—</span>
                              ) : (
                                <div className='flex items-center gap-2'>
                                  <div className='h-2 min-w-16 flex-1 overflow-hidden rounded-full bg-muted'>
                                    <div
                                      className={
                                        'h-full rounded-full ' +
                                        (snap.exceeded
                                          ? 'bg-destructive'
                                          : percent >= 80
                                            ? 'bg-warning'
                                            : 'bg-primary')
                                      }
                                      style={{
                                        width: `${Math.min(100, Math.max(0, percent))}%`,
                                      }}
                                    />
                                  </div>
                                  <span className='text-xs tabular-nums'>
                                    {percent}%
                                  </span>
                                </div>
                              )}
                            </TableCell>
                            <TableCell>
                              {snap.scanError ? (
                                <StatusTag tone='destructive'>
                                  读取失败
                                </StatusTag>
                              ) : snap.exceeded ? (
                                <StatusTag tone='destructive'>已降级</StatusTag>
                              ) : (percent ?? 0) >= 80 ? (
                                <StatusTag tone='warning'>即将用尽</StatusTag>
                              ) : (
                                <StatusTag tone='success'>正常</StatusTag>
                              )}
                            </TableCell>
                            <TableCell>
                              {snap.visible && snap.weeklyCredits
                                ? '展示总额度 %'
                                : '隐藏'}
                            </TableCell>
                            <TableCell className='min-w-52'>
                              {snap.byModel.length ? (
                                <div className='flex flex-wrap gap-1'>
                                  {snap.byModel.slice(0, 3).map((item) => (
                                    <span
                                      key={item.model}
                                      className='rounded-full bg-surface-sunken px-2 py-1 text-xs'
                                    >
                                      {item.model}{' '}
                                      <strong>{item.sharePercent}%</strong>
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <span className='text-muted-foreground'>
                                  本周暂无调用
                                </span>
                              )}
                            </TableCell>
                          </TableRow>
                        )
                      })}
                      {!Object.keys(usageData.tenants).length && (
                        <TableRow>
                          <TableCell
                            colSpan={6}
                            className='h-20 text-center text-muted-foreground'
                          >
                            当前统计周期没有租户用量。
                          </TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>

              {ratesDraft && (
                <Card className='gap-0 overflow-hidden py-0'>
                  <button
                    type='button'
                    className='flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left'
                    aria-expanded={ratesExpanded}
                    onClick={() => setRatesExpanded((expanded) => !expanded)}
                  >
                    <span>
                      <span className='block text-xs text-muted-foreground'>
                        对账与单价校准 · 已配置 {usageSummary.rateCount} 个模型
                      </span>
                      <span className='mt-1 block font-semibold'>
                        模型 Credits 折算表
                      </span>
                    </span>
                    <span className='text-sm text-muted-foreground'>
                      校准系数 ×{ratesDraft.calibrationFactor} ·{' '}
                      {ratesExpanded ? '收起' : '展开调整'}
                    </span>
                  </button>
                  {ratesExpanded && (
                    <CardContent className='space-y-4 border-t p-4'>
                      <div className='flex flex-wrap items-end justify-between gap-3'>
                        <p className='max-w-2xl text-sm text-muted-foreground'>
                          按每百万 Token 折算
                          Credits。若与百炼控制台实际账单有偏差，可微调全局校准系数。
                        </p>
                        <label className='space-y-1'>
                          <span className='text-xs font-medium'>
                            全局校准系数
                          </span>
                          <Input
                            type='number'
                            min='0.01'
                            step='0.05'
                            className='w-32'
                            value={ratesDraft.calibrationFactor}
                            disabled={ratesSaving}
                            onChange={(event) =>
                              updateRates((draft) => {
                                draft.calibrationFactor = Number(
                                  event.target.value
                                )
                              })
                            }
                          />
                        </label>
                      </div>
                      <div className='overflow-x-auto rounded-lg border border-border'>
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>模型 ID</TableHead>
                              <TableHead>输入 / M</TableHead>
                              <TableHead>缓存读 / M</TableHead>
                              <TableHead>缓存写 / M</TableHead>
                              <TableHead>输出 / M</TableHead>
                              <TableHead>输出含思考</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {Object.entries(ratesDraft.models).map(
                              ([modelId, rate]) => {
                                const updateNumber = (
                                  key: keyof Omit<
                                    ModelCreditRate,
                                    'reasoningIncludedInOutput'
                                  >,
                                  value: string
                                ) =>
                                  updateRates((draft) => {
                                    const current = draft.models[modelId]
                                    if (current)
                                      current[key] = value.trim()
                                        ? Number(value)
                                        : 0
                                  })
                                return (
                                  <TableRow key={modelId}>
                                    <TableCell className='font-mono text-xs'>
                                      {modelId}
                                    </TableCell>
                                    <TableCell>
                                      <Input
                                        type='number'
                                        min='0'
                                        step='any'
                                        className='w-28'
                                        value={rate.inputPerM}
                                        disabled={ratesSaving}
                                        aria-label={`${modelId} 输入 Credits / M`}
                                        onChange={(event) =>
                                          updateNumber(
                                            'inputPerM',
                                            event.target.value
                                          )
                                        }
                                      />
                                    </TableCell>
                                    <TableCell>
                                      <Input
                                        type='number'
                                        min='0'
                                        step='any'
                                        className='w-28'
                                        value={rate.cacheReadPerM}
                                        disabled={ratesSaving}
                                        aria-label={`${modelId} 缓存读 Credits / M`}
                                        onChange={(event) =>
                                          updateNumber(
                                            'cacheReadPerM',
                                            event.target.value
                                          )
                                        }
                                      />
                                    </TableCell>
                                    <TableCell>
                                      <Input
                                        type='number'
                                        min='0'
                                        step='any'
                                        className='w-28'
                                        value={rate.cacheWritePerM}
                                        disabled={ratesSaving}
                                        aria-label={`${modelId} 缓存写 Credits / M`}
                                        onChange={(event) =>
                                          updateNumber(
                                            'cacheWritePerM',
                                            event.target.value
                                          )
                                        }
                                      />
                                    </TableCell>
                                    <TableCell>
                                      <Input
                                        type='number'
                                        min='0'
                                        step='any'
                                        className='w-28'
                                        value={rate.outputPerM}
                                        disabled={ratesSaving}
                                        aria-label={`${modelId} 输出 Credits / M`}
                                        onChange={(event) =>
                                          updateNumber(
                                            'outputPerM',
                                            event.target.value
                                          )
                                        }
                                      />
                                    </TableCell>
                                    <TableCell>
                                      <Switch
                                        checked={rate.reasoningIncludedInOutput}
                                        disabled={ratesSaving}
                                        aria-label={`${modelId} 输出计价包含思考 Token`}
                                        onCheckedChange={(checked) =>
                                          updateRates((draft) => {
                                            const current =
                                              draft.models[modelId]
                                            if (current)
                                              current.reasoningIncludedInOutput =
                                                checked
                                          })
                                        }
                                      />
                                    </TableCell>
                                  </TableRow>
                                )
                              }
                            )}
                            {!Object.keys(ratesDraft.models).length && (
                              <TableRow>
                                <TableCell
                                  colSpan={6}
                                  className='h-16 text-center text-muted-foreground'
                                >
                                  还没有 Credits 折算项。
                                </TableCell>
                              </TableRow>
                            )}
                          </TableBody>
                        </Table>
                      </div>
                      <div className='flex flex-wrap items-end gap-2'>
                        <label className='space-y-1'>
                          <span className='text-xs font-medium'>
                            新增模型 ID
                          </span>
                          <Input
                            className='w-60'
                            value={newRateModel}
                            placeholder='例如 qwen4-max'
                            disabled={ratesSaving}
                            onChange={(event) =>
                              setNewRateModel(event.target.value)
                            }
                          />
                        </label>
                        <Button
                          size='sm'
                          variant='outline'
                          disabled={
                            !newRateModel.trim() ||
                            Object.hasOwn(
                              ratesDraft.models,
                              newRateModel.trim()
                            ) ||
                            ratesSaving
                          }
                          onClick={addRateRow}
                        >
                          添加模型
                        </Button>
                        <span className='flex-1' />
                        <Button
                          disabled={
                            !ratesRevision ||
                            ratesSaving ||
                            !!ratesValidation ||
                            !ratesDirty
                          }
                          onClick={() => void saveRates()}
                        >
                          {ratesSaving ? '保存中…' : '保存折算表并重算'}
                        </Button>
                      </div>
                      {ratesValidation && (
                        <p role='alert' className='text-sm text-destructive'>
                          {ratesValidation}
                        </p>
                      )}
                    </CardContent>
                  )}
                </Card>
              )}
            </>
          )}
          {!usageLoading && !usageData && !usageError && (
            <p className='text-sm text-muted-foreground'>
              无法读取本周对话用量。
            </p>
          )}
        </div>
      )}

      {environment === 'production' &&
        section === 'permissions' &&
        drawerTenant &&
        selectionDraft?.tenants[drawerTenant] && (
          <Sheet
            open
            onOpenChange={(open) => {
              if (!open) closeTenantDrawer(!drawerCompleted.current)
            }}
          >
            <SheetContent
              side='right'
              className='w-full gap-0 overflow-y-auto sm:max-w-[480px]'
            >
              {(() => {
                const user = selectionData?.users.find(
                  (item) => item.name === drawerTenant
                )
                const entry = selectionDraft.tenants[drawerTenant]
                const models = effectiveTenantModels(drawerTenant)
                const tenantFallback =
                  entry?.fallbackModel ?? entry?.quota?.fallbackModel
                if (!entry) return null
                return (
                  <>
                    <SheetHeader className='border-b'>
                      <SheetTitle>
                        {user?.displayName || drawerTenant}
                      </SheetTitle>
                      <SheetDescription>{drawerTenant}</SheetDescription>
                    </SheetHeader>
                    <div className='space-y-4 p-4'>
                      <div className='inline-flex rounded-md bg-muted p-0.5'>
                        <button
                          type='button'
                          className={
                            'rounded-md px-3 py-1 text-sm ' +
                            (entry.models === null
                              ? 'bg-card shadow-sm'
                              : 'bg-transparent')
                          }
                          disabled={selectionEditingDisabled}
                          onClick={() =>
                            updateDraft((draft) => {
                              const current = draft.tenants[drawerTenant]
                              if (!current) return
                              current.models = null
                              if (
                                current.defaultModel &&
                                !containsRoute(
                                  draft.global,
                                  current.defaultModel
                                )
                              )
                                current.defaultModel = null
                            })
                          }
                        >
                          继承全局
                        </button>
                        <button
                          type='button'
                          className={
                            'rounded-md px-3 py-1 text-sm ' +
                            (entry.models !== null
                              ? 'bg-card shadow-sm'
                              : 'bg-transparent')
                          }
                          disabled={selectionEditingDisabled}
                          onClick={() =>
                            updateDraft((draft) => {
                              const current = draft.tenants[drawerTenant]
                              if (!current) return
                              current.models = (
                                current.models ?? draft.global
                              ).map((route) => ({ ...route }))
                            })
                          }
                        >
                          单独配置
                        </button>
                      </div>
                      {entry.models !== null ? (
                        <div className='space-y-2 rounded-lg bg-surface-sunken p-3'>
                          {configuredSelection.map((route) => (
                            <label
                              key={encodeRoute(route)}
                              className='flex items-center gap-2 text-sm'
                            >
                              <Checkbox
                                checked={containsRoute(
                                  entry.models ?? [],
                                  route
                                )}
                                disabled={selectionEditingDisabled}
                                onCheckedChange={(value) =>
                                  updateDraft((draft) => {
                                    const current = draft.tenants[drawerTenant]
                                    if (!current || current.models === null)
                                      return
                                    if (value === true) {
                                      if (!containsRoute(current.models, route))
                                        current.models = [
                                          ...current.models,
                                          route,
                                        ]
                                    } else {
                                      current.models = current.models.filter(
                                        (item) => !sameRoute(item, route)
                                      )
                                    }
                                    if (
                                      current.defaultModel &&
                                      !containsRoute(
                                        current.models,
                                        current.defaultModel
                                      )
                                    )
                                      current.defaultModel = null
                                  })
                                }
                              />
                              {routeText(route, providers)}
                            </label>
                          ))}
                          {(entry.models ?? []).map((route, index) => (
                            <div
                              key={encodeRoute(route)}
                              className='flex items-center gap-2 text-sm'
                            >
                              <span className='flex-1'>
                                {index + 1}. {routeText(route, providers)}
                              </span>
                              <Button
                                size='sm'
                                variant='outline'
                                disabled={
                                  selectionEditingDisabled || index === 0
                                }
                                onClick={() =>
                                  updateDraft((draft) => {
                                    const current = draft.tenants[drawerTenant]
                                    if (!current || current.models === null)
                                      return
                                    current.models = reorderRoute(
                                      current.models,
                                      index,
                                      -1
                                    )
                                  })
                                }
                              >
                                上移
                              </Button>
                              <Button
                                size='sm'
                                variant='outline'
                                disabled={
                                  selectionEditingDisabled ||
                                  index === (entry.models?.length ?? 0) - 1
                                }
                                onClick={() =>
                                  updateDraft((draft) => {
                                    const current = draft.tenants[drawerTenant]
                                    if (!current || current.models === null)
                                      return
                                    current.models = reorderRoute(
                                      current.models,
                                      index,
                                      1
                                    )
                                  })
                                }
                              >
                                下移
                              </Button>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className='space-y-1 rounded-lg bg-surface-sunken p-3 text-sm'>
                          {selectionDraft.global.map((route) => (
                            <div key={encodeRoute(route)}>
                              {routeText(route, providers)}
                            </div>
                          ))}
                          {!selectionDraft.global.length && (
                            <p className='text-muted-foreground'>
                              全局列表为空
                            </p>
                          )}
                        </div>
                      )}
                      <div className='space-y-2'>
                        <div className='text-sm'>默认模型</div>
                        <Select
                          value={
                            entry.defaultModel
                              ? encodeRoute(entry.defaultModel)
                              : INHERIT_ROUTE
                          }
                          disabled={selectionEditingDisabled}
                          onValueChange={(value) =>
                            updateDraft((draft) => {
                              const current = draft.tenants[drawerTenant]
                              if (!current) return
                              current.defaultModel =
                                value === INHERIT_ROUTE
                                  ? null
                                  : (effectiveTenantModels(drawerTenant).find(
                                      (item) => encodeRoute(item) === value
                                    ) ?? null)
                            })
                          }
                        >
                          <SelectTrigger
                            aria-label={
                              (user?.displayName || drawerTenant) +
                              ' 默认对话模型'
                            }
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={INHERIT_ROUTE}>
                              自动选择
                            </SelectItem>
                            {models.map((route) => (
                              <SelectItem
                                key={encodeRoute(route)}
                                value={encodeRoute(route)}
                              >
                                {routeText(route, providers)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <Card className='gap-0 py-0'>
                        <CardHeader className='px-3 py-3'>
                          <CardTitle className='text-sm'>
                            思考强度覆盖
                          </CardTitle>
                        </CardHeader>
                        <CardContent className='space-y-3 px-3 pb-3'>
                          <Select
                            value={entry.reasoning?.mode ?? 'inherit'}
                            disabled={selectionEditingDisabled}
                            onValueChange={(value) =>
                              setTenantReasoningMode(drawerTenant, value)
                            }
                          >
                            <SelectTrigger aria-label='租户思考强度模式'>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value='inherit'>继承全局</SelectItem>
                              <SelectItem value='locked'>锁定档位</SelectItem>
                              <SelectItem value='configurable'>
                                允许滑动自选
                              </SelectItem>
                            </SelectContent>
                          </Select>
                          {entry.reasoning && (
                            <>
                              <Select
                                value={
                                  entry.reasoning.defaultEffort || INHERIT_ROUTE
                                }
                                disabled={selectionEditingDisabled}
                                onValueChange={(value) =>
                                  setTenantReasoningDefault(
                                    drawerTenant,
                                    value === INHERIT_ROUTE ? '' : value
                                  )
                                }
                              >
                                <SelectTrigger aria-label='租户默认思考档位'>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value={INHERIT_ROUTE}>
                                    按模型默认
                                  </SelectItem>
                                  {REASONING_EFFORT_OPTIONS.map((option) => (
                                    <SelectItem
                                      key={option.value}
                                      value={option.value}
                                    >
                                      {option.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                              {entry.reasoning.mode === 'configurable' && (
                                <fieldset className='space-y-2'>
                                  <legend className='text-sm font-medium'>
                                    允许档位（留空表示全部）
                                  </legend>
                                  <div className='grid grid-cols-2 gap-2 rounded-lg bg-surface-sunken p-3 sm:grid-cols-4'>
                                    {REASONING_EFFORT_OPTIONS.map((option) => (
                                      <label
                                        key={option.value}
                                        className='flex items-center gap-2 text-sm'
                                      >
                                        <Checkbox
                                          checked={
                                            entry.reasoning?.allowedEfforts?.includes(
                                              option.value
                                            ) ?? false
                                          }
                                          disabled={selectionEditingDisabled}
                                          onCheckedChange={(checked) => {
                                            const current =
                                              entry.reasoning?.allowedEfforts ??
                                              []
                                            setTenantReasoningAllowed(
                                              drawerTenant,
                                              checked === true
                                                ? [...current, option.value]
                                                : current.filter(
                                                    (value) =>
                                                      value !== option.value
                                                  )
                                            )
                                          }}
                                        />
                                        {option.short}
                                      </label>
                                    ))}
                                  </div>
                                </fieldset>
                              )}
                            </>
                          )}
                          <p className='text-xs text-muted-foreground'>
                            {tenantReasoningSummary(entry, selectionDraft)}
                          </p>
                        </CardContent>
                      </Card>
                      <Card className='gap-0 py-0'>
                        <CardHeader className='px-3 py-3'>
                          <CardTitle className='text-sm'>
                            每周统一额度覆盖
                          </CardTitle>
                        </CardHeader>
                        <CardContent className='space-y-3 px-3 pb-3'>
                          <div className='space-y-2'>
                            <div className='text-sm font-medium'>
                              客户端额度可见性
                            </div>
                            <Select
                              value={tenantQuotaVisibility(entry)}
                              disabled={selectionEditingDisabled}
                              onValueChange={(value) =>
                                setTenantQuotaVisibility(drawerTenant, value)
                              }
                            >
                              <SelectTrigger aria-label='租户额度可见性'>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value='inherit'>
                                  继承全局
                                </SelectItem>
                                <SelectItem value='show'>
                                  显示总额度百分比
                                </SelectItem>
                                <SelectItem value='hide'>隐藏</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          <label className='block space-y-2'>
                            <span className='text-sm font-medium'>
                              每周统一 Credits 上限
                            </span>
                            <Input
                              inputMode='decimal'
                              value={
                                entry.quota?.weeklyCredits != null &&
                                entry.quota.weeklyCredits > 0
                                  ? String(entry.quota.weeklyCredits)
                                  : ''
                              }
                              placeholder='留空继承全局'
                              disabled={selectionEditingDisabled}
                              aria-label='租户每周 Credits 上限'
                              onChange={(event) =>
                                setTenantWeeklyCredits(
                                  drawerTenant,
                                  event.target.value
                                )
                              }
                            />
                          </label>
                          <div className='space-y-2'>
                            <div className='text-sm font-medium'>
                              超额降级模型
                            </div>
                            <Select
                              value={
                                tenantFallback
                                  ? encodeRoute(tenantFallback)
                                  : INHERIT_ROUTE
                              }
                              disabled={selectionEditingDisabled}
                              onValueChange={(value) =>
                                setTenantFallback(drawerTenant, value)
                              }
                            >
                              <SelectTrigger aria-label='租户超额降级模型'>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value={INHERIT_ROUTE}>
                                  继承全局
                                </SelectItem>
                                {selectionCandidates.map((route) => (
                                  <SelectItem
                                    key={encodeRoute(route)}
                                    value={encodeRoute(route)}
                                    disabled={
                                      !routeIsConfigured(
                                        route,
                                        configuredSelection
                                      )
                                    }
                                  >
                                    {routeText(route, providers)}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        </CardContent>
                      </Card>
                    </div>
                    <SheetFooter className='border-t sm:flex-row sm:justify-between'>
                      <Button
                        variant='ghost'
                        disabled={selectionEditingDisabled}
                        onClick={() =>
                          updateDraft((draft) => {
                            const current = draft.tenants[drawerTenant]
                            if (!current) return
                            current.models = null
                            if (
                              current.defaultModel &&
                              !containsRoute(draft.global, current.defaultModel)
                            )
                              current.defaultModel = null
                          })
                        }
                      >
                        恢复模型列表继承
                      </Button>
                      <div className='flex gap-2'>
                        <Button
                          variant='outline'
                          onClick={() => closeTenantDrawer(true)}
                        >
                          取消
                        </Button>
                        <Button
                          onClick={() => {
                            drawerCompleted.current = true
                            closeTenantDrawer(false)
                          }}
                        >
                          完成
                        </Button>
                      </div>
                    </SheetFooter>
                  </>
                )
              })()}
            </SheetContent>
          </Sheet>
        )}

      <Dialog
        open={publishOpen}
        onOpenChange={(open) => {
          if (!publishBusy) setPublishOpen(open)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>应用到正式环境</DialogTitle>
            <DialogDescription>
              将已保存的全部模型配置应用到所有现有及新租户；正在运行的租户需重启后生效。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant='outline'
              disabled={publishBusy}
              onClick={() => setPublishOpen(false)}
            >
              取消
            </Button>
            <Button
              disabled={publishBusy || publishDisabled}
              onClick={() => void publish()}
            >
              {publishBusy ? '处理中…' : '应用到正式环境'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
