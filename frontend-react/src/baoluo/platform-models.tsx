import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, ApiError } from '@/baoluo/core'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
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
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DataPagination } from '@/components/data-pagination'
import { PageHeader } from '@/components/page-header'
import { StatusTag } from '@/components/status-tag'
import { useClientPagination } from '@/hooks/use-client-pagination'
import {
  automaticDefault,
  cloneSelectionDraft,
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
  selectionPayload,
  selectionValidationMessage,
  type ModelConfig,
  type ModelRoute,
  type ModelSelectionDraft,
  type ModelSelectionResponse,
  type ModelSlot,
} from './platform-logic'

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

export function ModelPage() {
  const [environment, setEnvironment] = useState<'production' | 'test'>(
    'production'
  )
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
    useState<ModelSelectionResponse | null>(null)
  const [selectionDraft, setSelectionDraft] =
    useState<ModelSelectionDraft | null>(null)
  const [selectionOriginal, setSelectionOriginal] = useState('')
  const [selectionRevision, setSelectionRevision] = useState('')
  const [selectionLoading, setSelectionLoading] = useState(false)
  const [selectionSaving, setSelectionSaving] = useState(false)
  const [selectionError, setSelectionError] = useState('')
  const [tenantQuery, setTenantQuery] = useState('')
  const [authorizedOnly, setAuthorizedOnly] = useState(false)
  const [selectedTenant, setSelectedTenant] = useState('')

  const providers = providerList(config)
  const unsaved = hasUnsavedModelChanges(config, drafts, apiKeys)
  const switchingDisabled =
    loading ||
    !!keyBusy ||
    publishBusy ||
    selectionLoading ||
    selectionSaving ||
    !!routeBusy
  const editingDisabled =
    switchingDisabled || (environment === 'production' && !modelRevision)
  const publishDisabled = publishBlocked(environment, unsaved, editingDisabled)
  const configuredSelection = selectionModelsFromCatalog(providers)
  const selectionDirty =
    !!selectionDraft &&
    JSON.stringify(selectionPayload(selectionDraft)) !== selectionOriginal
  const selectionEditingDisabled =
    selectionLoading || selectionSaving || !selectionRevision
  const validation = selectionDraft
    ? selectionValidationMessage(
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

  const loadSelection = useCallback(
    async (force = false) => {
      if (environment !== 'production') return
      const preserveDraft = !force && !!selectionRevision && selectionDirty
      setSelectionLoading(true)
      setSelectionError('')
      try {
        let nextRevision = ''
        const next = await api<ModelSelectionResponse>(
          '/api/baoluo/models/selection',
          {
            onRevision: (revision) => {
              nextRevision = revision ?? ''
            },
          }
        )
        if (
          next?.version !== 1 ||
          !Array.isArray(next.global) ||
          !next.tenants ||
          !Array.isArray(next.users) ||
          !('publishedDefault' in next)
        )
          throw new Error('模型权限配置格式不正确')
        setSelectionData(next)
        if (!preserveDraft) setSelectionRevision(nextRevision)
        if (!preserveDraft || !selectionDraft) {
          const cloned = cloneSelectionDraft(next)
          setSelectionDraft(cloned)
          setSelectionOriginal(JSON.stringify(selectionPayload(cloned)))
        }
        setSelectedTenant((current) => {
          const tenants =
            preserveDraft && selectionDraft
              ? selectionDraft.tenants
              : next.tenants
          if (current && tenants[current]) return current
          return Object.keys(tenants)[0] ?? ''
        })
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
    [environment, selectionDirty, selectionDraft, selectionRevision]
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
        if (environment === 'production') await loadSelection()
      } catch (cause) {
        setError(errorText(cause))
      } finally {
        setLoading(false)
      }
    },
    [config, drafts, environment, loadSelection, testRevision]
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
      const saved = await api<ModelSelectionResponse>(
        '/api/baoluo/models/selection',
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            'if-match': selectionRevision,
          },
          body: JSON.stringify(selectionPayload(selectionDraft)),
          onRevision: (value) => {
            nextRevision = value ?? ''
          },
        }
      )
      const cloned = cloneSelectionDraft(saved)
      setSelectionData(saved)
      setSelectionDraft(cloned)
      setSelectionOriginal(JSON.stringify(selectionPayload(cloned)))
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

  function updateDraft(updater: (draft: ModelSelectionDraft) => void) {
    setSelectionDraft((previous) => {
      if (!previous || selectionEditingDisabled) return previous
      const next = cloneSelectionDraft({
        version: 1,
        ...previous,
        users: selectionData?.users ?? [],
        publishedDefault: selectionData?.publishedDefault ?? null,
      })
      updater(next)
      return next
    })
  }

  const filteredUsers = useMemo(() => {
    const query = tenantQuery.trim().toLocaleLowerCase()
    return (selectionData?.users ?? []).filter((user) => {
      if (authorizedOnly && !selectionDraft?.tenants[user.name]) return false
      return (
        !query ||
        user.name.toLocaleLowerCase().includes(query) ||
        user.displayName.toLocaleLowerCase().includes(query)
      )
    })
  }, [
    authorizedOnly,
    selectionData?.users,
    selectionDraft?.tenants,
    tenantQuery,
  ])
  const tenantPager = useClientPagination(filteredUsers, {
    resetKey: `${tenantQuery.trim()}|${authorizedOnly ? 'authorized' : 'all'}`,
  })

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
              ) : (
                <span className='text-muted-foreground'>正式环境</span>
              )}
            </div>
            <Button
              variant='outline'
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
      {config && (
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

      {environment === 'production' && (
        <Card>
          <CardHeader>
            <CardTitle>对话模型权限</CardTitle>
          </CardHeader>
          <CardContent className='space-y-4'>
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
                <div className='space-y-2'>
                  <div className='text-sm font-medium'>全局可用列表</div>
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
                  <div className='divide-y divide-border'>
                    {selectionDraft.global.map((route, index) => (
                      <div
                        key={encodeRoute(route)}
                        className='flex items-center gap-2 py-2 text-sm'
                      >
                        <span className='w-6 text-muted-foreground'>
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
                          variant='ghost'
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
                          variant='ghost'
                          disabled={
                            selectionEditingDisabled ||
                            index === selectionDraft.global.length - 1
                          }
                          onClick={() =>
                            updateDraft((draft) => {
                              draft.global = reorderRoute(draft.global, index, 1)
                            })
                          }
                        >
                          下移
                        </Button>
                      </div>
                    ))}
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
                </div>

                <div className='space-y-3'>
                  <div className='text-sm font-medium'>租户权限</div>
                  <div className='flex flex-wrap items-center gap-3'>
                    <Input
                      className='max-w-xs'
                      aria-label='搜索租户'
                      placeholder='搜索租户名称'
                      value={tenantQuery}
                      onChange={(event) => setTenantQuery(event.target.value)}
                    />
                    <label className='flex items-center gap-2 text-sm'>
                      <Switch
                        checked={authorizedOnly}
                        onCheckedChange={setAuthorizedOnly}
                        aria-label='只看已授权租户'
                      />
                      只看已授权
                    </label>
                  </div>
                  {!filteredUsers.length && (
                    <p className='text-sm text-muted-foreground'>
                      没有匹配的租户。
                    </p>
                  )}
                  <div className='divide-y divide-border'>
                    {tenantPager.pageRows.map((user) => {
                      const entry = selectionDraft.tenants[user.name]
                      const models = effectiveTenantModels(user.name)
                      return (
                        <div key={user.name} className='space-y-3 py-3'>
                          <div className='flex flex-wrap items-center justify-between gap-2'>
                            <div>
                              <div className='font-medium'>
                                {user.displayName || user.name}
                              </div>
                              <div className='text-xs text-muted-foreground'>
                                {user.name}
                              </div>
                            </div>
                            <label className='flex items-center gap-2 text-sm'>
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
                                      setSelectedTenant(user.name)
                                    } else {
                                      delete draft.tenants[user.name]
                                      if (selectedTenant === user.name)
                                        setSelectedTenant('')
                                    }
                                  })
                                }
                              />
                              {entry ? '自选已开通' : '未开通自选'}
                            </label>
                          </div>
                          {entry && (
                            <>
                              <Button
                                size='sm'
                                variant='outline'
                                onClick={() =>
                                  setSelectedTenant(
                                    selectedTenant === user.name
                                      ? ''
                                      : user.name
                                  )
                                }
                              >
                                {selectedTenant === user.name
                                  ? '收起配置'
                                  : '配置'}
                              </Button>
                              {selectedTenant === user.name && (
                                <div className='space-y-3'>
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
                                          const current =
                                            draft.tenants[user.name]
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
                                          const current =
                                            draft.tenants[user.name]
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
                                  {entry.models !== null && (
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
                                                const current =
                                                  draft.tenants[user.name]
                                                if (
                                                  !current ||
                                                  current.models === null
                                                )
                                                  return
                                                if (value === true) {
                                                  if (
                                                    !containsRoute(
                                                      current.models,
                                                      route
                                                    )
                                                  )
                                                    current.models = [
                                                      ...current.models,
                                                      route,
                                                    ]
                                                } else {
                                                  current.models =
                                                    current.models.filter(
                                                      (item) =>
                                                        !sameRoute(item, route)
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
                                      {(entry.models ?? []).map(
                                        (route, index) => (
                                          <div
                                            key={encodeRoute(route)}
                                            className='flex items-center gap-2 text-sm'
                                          >
                                            <span className='flex-1'>
                                              {index + 1}.{' '}
                                              {routeText(route, providers)}
                                            </span>
                                            <Button
                                              size='sm'
                                              variant='ghost'
                                              disabled={
                                                selectionEditingDisabled ||
                                                index === 0
                                              }
                                              onClick={() =>
                                                updateDraft((draft) => {
                                                  const current =
                                                    draft.tenants[user.name]
                                                  if (
                                                    !current ||
                                                    current.models === null
                                                  )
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
                                              variant='ghost'
                                              disabled={
                                                selectionEditingDisabled ||
                                                index ===
                                                  (entry.models?.length ?? 0) -
                                                    1
                                              }
                                              onClick={() =>
                                                updateDraft((draft) => {
                                                  const current =
                                                    draft.tenants[user.name]
                                                  if (
                                                    !current ||
                                                    current.models === null
                                                  )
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
                                        )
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
                                          const current =
                                            draft.tenants[user.name]
                                          if (!current) return
                                          current.defaultModel =
                                            value === INHERIT_ROUTE
                                              ? null
                                              : (effectiveTenantModels(
                                                  user.name
                                                ).find(
                                                  (item) =>
                                                    encodeRoute(item) === value
                                                ) ?? null)
                                        })
                                      }
                                    >
                                      <SelectTrigger
                                        aria-label={
                                          (user.displayName || user.name) +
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
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      )
                    })}
                  </div>
                  <DataPagination
                    total={tenantPager.total}
                    page={tenantPager.page}
                    pageSize={tenantPager.pageSize}
                    onPageChange={tenantPager.setPage}
                    onPageSizeChange={tenantPager.setPageSize}
                  />
                </div>
                <div className='flex flex-wrap items-center justify-between gap-2 border-t pt-4'>
                  {validation ? (
                    <p className='text-sm text-warning'>{validation}</p>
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
          </CardContent>
        </Card>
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
