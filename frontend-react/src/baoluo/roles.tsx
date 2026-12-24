import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { api, openMember, useConsole, useParams } from '@/baoluo/core'
import {
  AlertCircle,
  ArrowRight,
  Check,
  ExternalLink,
  Plus,
  Shield,
  Trash2,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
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
import { Switch } from '@/components/ui/switch'
import { PageHeader } from '@/components/page-header'
import type {
  CapabilityReviewRole,
  Entitlements,
  Role,
  RolesData,
} from '../../../frontend/src/types'
import {
  affectedMembers,
  copyData,
  quotaChanges,
  quotaFromRole,
  sourceLabel,
} from './roles-logic'

type Change = { label: string; before: string; after: string }
type Draft = {
  role: string
  kind: 'features' | 'quota'
  revision: string
  data: RolesData
  features?: Record<string, boolean>
  touched?: string[]
  quota?: Entitlements
  preview: boolean
}
type Action = {
  kind: 'create' | 'delete' | 'review'
  role: string
  base?: string
  revision: string
}

// Keep the preview across member navigation, and clear it on session end even
// when this page is unmounted.
const roleDraftStore = (() => {
  type Snapshot = { draft: Draft | null; selected: string }
  let snapshot: Snapshot = { draft: null, selected: '' }
  const listeners = new Set<() => void>()
  function update(next: Snapshot) {
    snapshot = next
    listeners.forEach((listener) => listener())
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('baoluo-session-end', () =>
      update({ draft: null, selected: '' })
    )
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    update,
  }
})()

function featureValue(role: Role, id: string) {
  return role.featureStates[id]?.enabled ?? true
}
function featureText(role: Role, id: string) {
  if (role.featureStates[id]?.partial) return '部分开启'
  return featureValue(role, id) ? '开启' : '关闭'
}
function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
function isConflict(error: unknown) {
  return (
    !!error &&
    typeof error === 'object' &&
    'status' in error &&
    (error.status === 409 || error.status === 412 || error.status === 428)
  )
}
function write<T>(
  path: string,
  method: string,
  revision: string,
  body?: unknown
) {
  return api<T>(path, {
    method,
    headers: { 'content-type': 'application/json', 'if-match': revision },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}
function rolePath(name: string) {
  return '/api/baoluo/roles/' + encodeURIComponent(name)
}
function changesFor(draft: Draft): Change[] {
  const role = draft.data.roles.find((item) => item.name === draft.role)
  if (!role) return []
  if (draft.kind === 'quota' && draft.quota)
    return quotaChanges(quotaFromRole(role), draft.quota, draft.data)
  return draft.data.features.flatMap((feature) => {
    if (!draft.touched?.includes(feature.id)) return []
    const next = draft.features?.[feature.id]
    if (
      next === undefined ||
      (next === featureValue(role, feature.id) &&
        !role.featureStates[feature.id]?.partial)
    )
      return []
    return [
      {
        label: feature.name,
        before: featureText(role, feature.id),
        after: next ? '开启' : '关闭',
      },
    ]
  })
}

// The gateway replaces the role's feature map on save. Preserve its existing
// console-owned entries without pinning inherited or partially enabled rows.
function featurePayload(draft: Draft): Record<string, boolean> {
  const role = draft.data.roles.find((item) => item.name === draft.role)
  const result: Record<string, boolean> = {}
  for (const feature of draft.data.features) {
    const state = role?.featureStates[feature.id]
    const source = state?.source as { layer: string; file?: string } | undefined
    if (
      source?.layer === 'console' &&
      source.file?.split(/[\\/]/).pop() === draft.role + '.cordis.patch.yml'
    ) {
      result[feature.id] = featureValue(role!, feature.id)
    }
    if (
      draft.touched?.includes(feature.id) &&
      draft.features?.[feature.id] !== undefined &&
      (draft.features[feature.id] !== featureValue(role!, feature.id) ||
        state?.partial)
    ) {
      result[feature.id] = draft.features[feature.id]
    }
  }
  return result
}

export function RolesPage() {
  const { roles, errors, refresh, revision } = useConsole()
  const params = useParams()
  const requestedRole = params.get('role') || ''
  const highlightRef = useRef<HTMLButtonElement | null>(null)
  const { draft, selected } = useSyncExternalStore(
    roleDraftStore.subscribe,
    roleDraftStore.getSnapshot
  )
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [conflict, setConflict] = useState(false)
  const [action, setAction] = useState<Action | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [copyFrom, setCopyFrom] = useState('')
  const [reviewResult, setReviewResult] = useState<{
    revision: string
    roles: CapabilityReviewRole[]
  } | null>(null)
  const reviews = reviewResult?.revision === revision ? reviewResult.roles : []

  function setDraft(next: Draft | null) {
    roleDraftStore.update({ ...roleDraftStore.getSnapshot(), draft: next })
  }
  function selectRole(name: string) {
    roleDraftStore.update({ ...roleDraftStore.getSnapshot(), selected: name })
  }
  const role =
    roles?.roles.find((item) => item.name === selected) ||
    roles?.roles.find((item) => item.name === roles.defaultRole) ||
    roles?.roles[0]
  const draftRole = draft?.data.roles.find((item) => item.name === draft.role)
  const changes = draft ? changesFor(draft) : []
  const dirty = changes.length > 0
  const showingDraft = !!draft && draft.role === role?.name
  const featureDraft =
    showingDraft && draft?.kind === 'features' ? draft.features : undefined
  const quotaDraft =
    showingDraft && draft?.kind === 'quota' ? draft.quota : undefined
  const quota = quotaDraft || (role && roles ? quotaFromRole(role) : null)
  const writable = !!roles?.writable && !!revision
  const staleDraft = !!draft && (conflict || draft.revision !== revision)

  const rolesAvailable = roles !== null
  const appliedRole = useRef('')
  useEffect(() => {
    if (!requestedRole || !roles) return
    if (appliedRole.current === requestedRole) return
    if (!roles.roles.some((item) => item.name === requestedRole)) return
    if (draft && dirty && draft.role !== requestedRole) return
    selectRole(requestedRole)
    appliedRole.current = requestedRole
  }, [requestedRole, roles, draft, dirty])
  useEffect(() => {
    if (!requestedRole) return
    highlightRef.current?.scrollIntoView({ block: 'nearest' })
  }, [requestedRole, role?.name])
  useEffect(() => {
    let live = true
    if (!rolesAvailable) return
    let reviewRevision = ''
    api<{ roles: CapabilityReviewRole[] }>(
      '/api/baoluo/roles/capability-review',
      {
        onRevision: (tag) => {
          reviewRevision = tag || ''
        },
      }
    )
      .then((result) => {
        if (live && reviewRevision === revision)
          setReviewResult({ revision, roles: result.roles || [] })
      })
      .catch(() => {
        if (live) setReviewResult({ revision, roles: [] })
      })
    return () => {
      live = false
    }
  }, [revision, rolesAvailable])
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  function begin(kind: Draft['kind']): Draft | null {
    if (!role || !roles || !writable) return null
    if (draft) {
      if (draft.role !== role.name || draft.kind !== kind) {
        setMessage('请先保存或撤销当前修改。')
        return null
      }
      return draft
    }
    return {
      role: role.name,
      kind,
      revision,
      data: copyData(roles),
      preview: false,
      ...(kind === 'features'
        ? {
            features: Object.fromEntries(
              roles.features.map((feature) => [
                feature.id,
                featureValue(role, feature.id),
              ])
            ),
          }
        : { quota: quotaFromRole(role) }),
    }
  }
  function updateFeature(id: string, enabled: boolean) {
    const next = begin('features')
    if (!next) return
    const updated = {
      ...next,
      features: { ...next.features, [id]: enabled },
      touched: [...new Set([...(next.touched || []), id])],
      preview: false,
    }
    setDraft(changesFor(updated).length ? updated : null)
    setMessage('')
  }
  function updateQuota(update: (q: Entitlements) => void) {
    const next = begin('quota')
    if (!next?.quota) return
    const value = copyData(next.quota)
    update(value)
    const updated = { ...next, quota: value, preview: false }
    setDraft(changesFor(updated).length ? updated : null)
    setMessage('')
  }
  function discard() {
    setDraft(null)
    setConflict(false)
    setMessage('')
  }
  function choose(name: string) {
    if (draft && name !== draft.role) {
      if (dirty && !window.confirm('切换角色会丢弃当前修改，是否继续？')) return
      discard()
    }
    selectRole(name)
  }
  async function saveDraft() {
    if (!draft || !dirty || staleDraft || !draft.revision || !writable) return
    setBusy(true)
    try {
      const result = await write<{ affected?: string[]; stale?: string[] }>(
        rolePath(draft.role) + (draft.kind === 'features' ? '/features' : ''),
        'PUT',
        draft.revision,
        draft.kind === 'features'
          ? { features: featurePayload(draft) }
          : draft.quota
      )
      setDraft(null)
      setConflict(false)
      setMessage(
        '修改已保存。' +
          (result.affected?.length ? ' 受影响的在线成员可能需要重启后端。' : '')
      )
      await refresh()
    } catch (error) {
      setMessage(errorText(error))
      if (isConflict(error)) {
        setConflict(true)
        await refresh()
      }
    } finally {
      setBusy(false)
    }
  }

  function rebase() {
    if (!draft || !roles || !revision) return
    const oldRole = draft.data.roles.find((item) => item.name === draft.role)
    const freshRole = roles.roles.find((item) => item.name === draft.role)
    if (!oldRole || !freshRole) {
      setMessage('角色已不存在，请撤销草稿。')
      return
    }
    let next: Draft = {
      ...draft,
      data: copyData(roles),
      revision,
      preview: true,
    }
    if (draft.kind === 'features') {
      const values = Object.fromEntries(
        roles.features.map((feature) => [
          feature.id,
          featureValue(freshRole, feature.id),
        ])
      )
      const touched: string[] = []
      for (const feature of draft.data.features) {
        const desired = draft.features?.[feature.id]
        if (
          draft.touched?.includes(feature.id) &&
          desired !== undefined &&
          (desired !== featureValue(oldRole, feature.id) ||
            oldRole.featureStates[feature.id]?.partial) &&
          feature.id in values
        ) {
          values[feature.id] = desired
          touched.push(feature.id)
        }
      }
      next = { ...next, features: values, touched }
    } else if (draft.quota) {
      const old = quotaFromRole(oldRole)
      const fresh = quotaFromRole(freshRole)
      const keys = new Set([
        ...roles.catalog.keys.map((entry) => entry.key),
        ...Object.keys(old.allow),
        ...Object.keys(draft.quota.allow),
        ...Object.keys(old.dailyLimits),
        ...Object.keys(draft.quota.dailyLimits),
      ])
      for (const key of keys) {
        if (
          JSON.stringify(old.allow[key]) !==
          JSON.stringify(draft.quota.allow[key])
        ) {
          if (draft.quota.allow[key] === undefined) delete fresh.allow[key]
          else fresh.allow[key] = [...draft.quota.allow[key]!]
        }
        const values = new Set([
          ...Object.keys(old.dailyLimits[key] || {}),
          ...Object.keys(draft.quota.dailyLimits[key] || {}),
        ])
        for (const value of values) {
          const oldLimit = old.dailyLimits[key]?.[value]
          const desired = draft.quota.dailyLimits[key]?.[value]
          if (oldLimit === desired) continue
          if (desired === undefined) {
            if (fresh.dailyLimits[key]) delete fresh.dailyLimits[key][value]
          } else (fresh.dailyLimits[key] ||= {})[value] = desired
        }
        if (
          fresh.dailyLimits[key] &&
          !Object.keys(fresh.dailyLimits[key]).length
        )
          delete fresh.dailyLimits[key]
      }
      if (old.resetTimezone !== draft.quota.resetTimezone)
        fresh.resetTimezone = draft.quota.resetTimezone
      next = { ...next, quota: fresh }
    }
    setDraft(next)
    setConflict(false)
    setMessage('已与最新配置比较，请重新核对新旧值。')
  }
  function openCreate() {
    setNewName('')
    setCopyFrom(role?.name || roles?.defaultRole || '')
    setCreateOpen(true)
  }
  async function executeAction() {
    if (!action || !writable || action.revision !== revision) return
    setBusy(true)
    try {
      if (action.kind === 'create') {
        await write('/api/baoluo/roles', 'POST', action.revision, {
          name: action.role,
          copyFrom: action.base,
        })
        selectRole(action.role)
      } else if (action.kind === 'delete') {
        await write(rolePath(action.role), 'DELETE', action.revision)
        selectRole('')
      } else {
        await write(
          rolePath(action.role) + '/capability-review',
          'POST',
          action.revision
        )
      }
      setMessage(
        action.kind === 'create'
          ? '角色已创建。'
          : action.kind === 'delete'
            ? '角色已删除。'
            : '审阅记录已确认。'
      )
      setAction(null)
      await refresh()
    } catch (error) {
      setMessage(errorText(error))
      if (isConflict(error)) {
        setAction(null)
        await refresh()
      }
    } finally {
      setBusy(false)
    }
  }
  function stageCreate() {
    const name = newName.trim()
    if (!name || !copyFrom || roles?.roles.some((item) => item.name === name)) {
      setMessage('请输入未使用的角色名并选择来源角色。')
      return
    }
    setCreateOpen(false)
    setAction({ kind: 'create', role: name, base: copyFrom, revision })
  }

  const previewMembers = draft
    ? affectedMembers(
        draft.data,
        draft.role,
        draft.kind === 'features'
          ? draft.data.features
              .filter((feature) =>
                changes.some((change) => change.label === feature.name)
              )
              .map((feature) => feature.id)
          : undefined
      )
    : []
  const direct = previewMembers.filter((member) => !member.inherited)
  const inherited = previewMembers.filter((member) => member.inherited)
  const memberRow = (member: {
    name: string
    displayName?: string
    role: string
    running: boolean
    stale: boolean
  }) => (
    <button
      key={member.name}
      className='flex w-full items-center justify-between gap-2 rounded-md border p-2 text-left hover:bg-muted'
      onClick={() => openMember(member.name, 'permissions')}
    >
      <span>
        {member.displayName || member.name}{' '}
        <span className='text-xs text-muted-foreground'>
          {member.name} · {member.role}
        </span>
      </span>
      <span className='flex items-center gap-2 text-xs text-muted-foreground'>
        {member.running ? '需重启后生效' : '下次启动生效'}{' '}
        <ExternalLink className='size-3.5' />
      </span>
    </button>
  )

  return (
    <div className='space-y-6'>
      <PageHeader
        title='角色与权限'
        actions={
          <Button disabled={!writable || dirty} onClick={openCreate}>
            <Plus /> 新建角色
          </Button>
        }
      />
      {(message || errors.roles) && (
        <div
          role='status'
          className='rounded-md border bg-muted/40 p-3 text-sm'
        >
          {message || errors.roles}
        </div>
      )}
      {!roles && (
        <p className='text-muted-foreground'>
          角色数据暂不可用。
          <Button variant='link' onClick={refresh}>
            刷新
          </Button>
        </p>
      )}
      {roles && (
        <>
          {!roles.writable && (
            <p className='rounded-md border p-3 text-sm'>
              当前配置只读。请在网关配置管理台生成目录。
            </p>
          )}
          <p className='text-sm text-muted-foreground'>
            默认角色和业务管理员角色由网关配置文件管理。
          </p>
          <div className='grid items-start gap-5 lg:grid-cols-[240px_minmax(0,1fr)]'>
            <Card>
              <CardHeader>
                <CardTitle>角色列表</CardTitle>
                <CardDescription>{roles.roles.length} 个角色</CardDescription>
              </CardHeader>
              <CardContent className='space-y-2'>
                {roles.roles.map((item) => (
                  <button
                    key={item.name}
                    ref={requestedRole === item.name ? highlightRef : undefined}
                    aria-pressed={role?.name === item.name}
                    className={
                      'w-full rounded-md border p-3 text-left ' +
                      (role?.name === item.name
                        ? 'border-primary bg-muted'
                        : 'hover:bg-muted/50') +
                      (requestedRole === item.name
                        ? ' ring-2 ring-primary/40'
                        : '')
                    }
                    onClick={() => choose(item.name)}
                  >
                    <div className='font-medium'>{item.name}</div>
                    <div className='text-xs text-muted-foreground'>
                      {item.holders} 位成员 ·{' '}
                      {item.isProtected ? '内置' : '继承 ' + (item.base || '—')}
                    </div>
                    <div className='mt-1 flex flex-wrap gap-1'>
                      {item.name === roles.defaultRole && (
                        <Badge variant='secondary'>默认</Badge>
                      )}
                      {item.isAdmin && (
                        <Badge variant='outline'>业务管理员</Badge>
                      )}
                    </div>
                  </button>
                ))}
              </CardContent>
            </Card>
            {role && (
              <div className='space-y-5'>
                <Card>
                  <CardHeader>
                    <div className='flex items-center justify-between'>
                      <CardTitle className='flex items-center gap-2'>
                        <Shield className='size-4' />
                        {role.name}
                      </CardTitle>
                      {!role.isProtected && (
                        <Button
                          variant='destructive'
                          size='sm'
                          disabled={!writable || dirty}
                          onClick={() =>
                            setAction({
                              kind: 'delete',
                              role: role.name,
                              revision,
                            })
                          }
                        >
                          <Trash2 /> 删除
                        </Button>
                      )}
                    </div>
                    <CardDescription>
                      {role.isProtected
                        ? '内置角色'
                        : '继承自 ' + (role.base || '—')}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className='space-y-2'>
                    <div className='text-sm font-medium'>
                      直接使用此角色的成员
                    </div>
                    {roles.users.filter((user) => user.role === role.name)
                      .length ? (
                      roles.users
                        .filter((user) => user.role === role.name)
                        .map(memberRow)
                    ) : (
                      <p className='text-sm text-muted-foreground'>
                        暂无直接成员
                      </p>
                    )}
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader>
                    <CardTitle>功能开关</CardTitle>
                    <CardDescription>
                      功能关闭后，对话框入口和后台工具均不可用。
                    </CardDescription>
                  </CardHeader>
                  <CardContent className='space-y-4'>
                    {roles.features.length === 0 && (
                      <p className='text-sm text-muted-foreground'>
                        暂无功能目录
                      </p>
                    )}
                    {roles.features.map((feature) => {
                      const state = role.featureStates[feature.id]
                      const enabled =
                        featureDraft?.[feature.id] ??
                        featureValue(role, feature.id)
                      return (
                        <div
                          key={feature.id}
                          className='flex items-center justify-between gap-4 border-b pb-3 last:border-0'
                        >
                          <div>
                            <div className='font-medium'>
                              {feature.name}{' '}
                              <Badge variant='outline'>
                                {feature.kind === 'chip'
                                  ? '对话框工具'
                                  : '后台工具'}
                              </Badge>
                            </div>
                            <p className='text-sm text-muted-foreground'>
                              {feature.description}
                            </p>
                            <p className='text-xs break-all text-muted-foreground'>
                              {sourceLabel(state?.source)}
                              {state?.partial ? ' · 部分开启' : ''}
                            </p>
                          </div>
                          <Switch
                            aria-label={feature.name}
                            checked={enabled}
                            disabled={
                              !writable ||
                              busy ||
                              (!!draft && draft.kind !== 'features')
                            }
                            onCheckedChange={(value) =>
                              updateFeature(feature.id, value)
                            }
                          />
                        </div>
                      )
                    })}
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader>
                    <CardTitle>配额</CardTitle>
                    <CardDescription>
                      设置可用范围和每日上限。空白上限表示不限。
                    </CardDescription>
                  </CardHeader>
                  <CardContent className='space-y-5'>
                    {!roles.catalogReady && (
                      <p className='text-sm text-muted-foreground'>
                        权益目录未配置，暂时不能编辑。
                      </p>
                    )}
                    {quota &&
                      roles.catalog.keys.map((entry) => {
                        const unrestricted =
                          quota.allow[entry.key] === undefined
                        const disabled =
                          !writable ||
                          !roles.catalogReady ||
                          busy ||
                          (!!draft && draft.kind !== 'quota')
                        return (
                          <div
                            key={entry.key}
                            className='space-y-2 rounded-md border p-3'
                          >
                            <div className='flex items-start justify-between gap-2'>
                              <div>
                                <div className='font-medium'>
                                  {entry.moduleNameZh} · {entry.axisNameZh}
                                </div>
                                <div className='text-xs break-all text-muted-foreground'>
                                  {entry.key} ·{' '}
                                  {sourceLabel(
                                    role.entitlementSources.allowSources[
                                      entry.key
                                    ] ||
                                      role.entitlementSources.dailyLimitSources[
                                        entry.key
                                      ]
                                  )}
                                </div>
                              </div>
                              <label className='flex items-center gap-2 text-sm'>
                                <Checkbox
                                  checked={unrestricted}
                                  disabled={disabled}
                                  onCheckedChange={(checked) =>
                                    updateQuota((q) => {
                                      if (checked === true)
                                        delete q.allow[entry.key]
                                      else
                                        q.allow[entry.key] =
                                          entry.values.map(String)
                                    })
                                  }
                                />
                                全部可用
                              </label>
                            </div>
                            {entry.values.map(String).map((value) => (
                              <div
                                key={value}
                                className='flex flex-wrap items-center justify-between gap-2'
                              >
                                <label className='flex items-center gap-2 text-sm'>
                                  <Checkbox
                                    checked={
                                      unrestricted ||
                                      !!quota.allow[entry.key]?.includes(value)
                                    }
                                    disabled={disabled || unrestricted}
                                    onCheckedChange={(checked) =>
                                      updateQuota((q) => {
                                        const values = q.allow[entry.key] || []
                                        q.allow[entry.key] =
                                          checked === true
                                            ? [...new Set([...values, value])]
                                            : values.filter((v) => v !== value)
                                      })
                                    }
                                  />
                                  {value}
                                </label>
                                <label className='flex items-center gap-2 text-xs text-muted-foreground'>
                                  每日上限
                                  <Input
                                    type='number'
                                    min={0}
                                    step={1}
                                    className='w-24'
                                    placeholder='不限'
                                    disabled={disabled}
                                    aria-label={
                                      entry.axisNameZh +
                                      ' ' +
                                      value +
                                      ' 每日上限'
                                    }
                                    value={
                                      quota.dailyLimits[entry.key]?.[value] ??
                                      ''
                                    }
                                    onChange={(event) => {
                                      const raw = event.target.value
                                      if (
                                        raw !== '' &&
                                        (!Number.isSafeInteger(Number(raw)) ||
                                          Number(raw) < 0)
                                      )
                                        return
                                      updateQuota((q) => {
                                        if (raw === '') {
                                          if (q.dailyLimits[entry.key]) {
                                            delete q.dailyLimits[entry.key][
                                              value
                                            ]
                                            if (
                                              !Object.keys(
                                                q.dailyLimits[entry.key]
                                              ).length
                                            )
                                              delete q.dailyLimits[entry.key]
                                          }
                                        } else
                                          (q.dailyLimits[entry.key] ||= {})[
                                            value
                                          ] = Number(raw)
                                      })
                                    }}
                                  />
                                </label>
                              </div>
                            ))}
                          </div>
                        )
                      })}
                    {quota &&
                      [
                        ...new Set([
                          ...Object.keys(quota.allow),
                          ...Object.keys(quota.dailyLimits),
                        ]),
                      ].flatMap((key) => {
                        const entry = roles.catalog.keys.find(
                          (item) => item.key === key
                        )
                        const existing = [
                          ...new Set([
                            ...(quota.allow[key] || []),
                            ...Object.keys(quota.dailyLimits[key] || {}),
                          ]),
                        ]
                        const retired = existing.filter(
                          (value) => !entry?.values.map(String).includes(value)
                        )
                        if (entry && !retired.length) return []
                        return [
                          <div
                            key={key}
                            className='space-y-2 rounded-md border p-3 text-sm'
                          >
                            <div className='font-medium'>
                              {key} ·{' '}
                              {entry
                                ? '目录中已停用的取值'
                                : '目录中已移除的维度'}
                            </div>
                            <p className='text-muted-foreground'>
                              现有配置会保留。移除后可在保存前预览影响。
                            </p>
                            <div className='text-muted-foreground'>
                              {retired.join('、')}
                            </div>
                            <Button
                              size='sm'
                              variant='outline'
                              disabled={
                                !writable ||
                                !roles.catalogReady ||
                                busy ||
                                (!!draft && draft.kind !== 'quota')
                              }
                              onClick={() =>
                                updateQuota((q) => {
                                  if (!entry) {
                                    delete q.allow[key]
                                    delete q.dailyLimits[key]
                                    return
                                  }
                                  if (q.allow[key])
                                    q.allow[key] = q.allow[key]!.filter(
                                      (value) => !retired.includes(value)
                                    )
                                  if (q.dailyLimits[key]) {
                                    for (const value of retired)
                                      delete q.dailyLimits[key][value]
                                    if (!Object.keys(q.dailyLimits[key]).length)
                                      delete q.dailyLimits[key]
                                  }
                                })
                              }
                            >
                              移除旧配置
                            </Button>
                          </div>,
                        ]
                      })}
                    {quota && (
                      <label className='grid gap-2 text-sm'>
                        每日配额重置时区
                        <Input
                          placeholder='Asia/Shanghai'
                          value={quota.resetTimezone || ''}
                          disabled={
                            !writable ||
                            !roles.catalogReady ||
                            busy ||
                            (!!draft && draft.kind !== 'quota')
                          }
                          onChange={(event) =>
                            updateQuota((q) => {
                              if (event.target.value.trim())
                                q.resetTimezone = event.target.value
                              else delete q.resetTimezone
                            })
                          }
                        />
                        <span className='text-xs text-muted-foreground'>
                          {sourceLabel(
                            role.entitlementSources.resetTimezoneSource
                          )}
                        </span>
                      </label>
                    )}
                  </CardContent>
                </Card>
              </div>
            )}
          </div>
          {reviews.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>新版本功能与权益审阅</CardTitle>
                <CardDescription>
                  确认仅记录审阅结果，不修改现有开关和配额。
                </CardDescription>
              </CardHeader>
              <CardContent className='space-y-3'>
                {reviews.map((review) => (
                  <div
                    key={review.name}
                    className='space-y-2 rounded-md border p-3'
                  >
                    <div className='font-medium'>
                      {review.name}{' '}
                      {review.isAdmin && (
                        <Badge variant='outline'>业务管理员</Badge>
                      )}
                    </div>
                    {review.changes.map((change, index) => (
                      <p key={index} className='text-sm text-muted-foreground'>
                        {change.label} {change.value ?? ''} ·{' '}
                        {change.kind === 'feature-added'
                          ? '新增功能，默认' +
                            (change.defaultOn ? '开启' : '关闭')
                          : change.kind === 'feature-removed' ||
                              change.kind === 'value-removed'
                            ? '已从目录移除'
                            : change.kind === 'feature-changed'
                              ? '功能定义已变更'
                              : change.unrestricted
                                ? '新增取值，全部可用'
                                : '新增取值，默认' +
                                  (change.defaultOn ? '开启' : '关闭')}
                      </p>
                    ))}
                    <Button
                      size='sm'
                      variant='outline'
                      disabled={!writable || dirty}
                      onClick={() =>
                        setAction({
                          kind: 'review',
                          role: review.name,
                          revision,
                        })
                      }
                    >
                      <Check />
                      确认已审阅
                    </Button>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}
          {draft && dirty && (
            <div className='sticky bottom-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-background p-3 shadow-md'>
              <span className='text-sm'>
                {draft.role} · {changes.length} 处修改未保存
              </span>
              <div className='flex gap-2'>
                <Button variant='outline' disabled={busy} onClick={discard}>
                  撤销
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => setDraft({ ...draft, preview: true })}
                >
                  预览变更 <ArrowRight />
                </Button>
              </div>
            </div>
          )}
        </>
      )}
      <Dialog
        open={!!draft?.preview}
        onOpenChange={(open) => {
          if (!open && draft) setDraft({ ...draft, preview: false })
        }}
      >
        <DialogContent className='max-h-[85vh] overflow-y-auto sm:max-w-2xl'>
          <DialogHeader>
            <DialogTitle>预览 {draft?.role} 的变更</DialogTitle>
            <DialogDescription>
              核对配置及受影响成员后保存。成员档案可单独打开，返回时保留此预览。
            </DialogDescription>
          </DialogHeader>
          {staleDraft && (
            <div className='space-y-2 rounded-md border p-3 text-sm'>
              <p className='flex items-center gap-2'>
                <AlertCircle className='size-4' />
                配置版本已变化或写入冲突。请重新比较。
              </p>
              <Button
                size='sm'
                variant='outline'
                onClick={rebase}
                disabled={busy || !roles || !revision}
              >
                使用最新数据重新预览
              </Button>
            </div>
          )}
          {draft && (
            <>
              <div className='space-y-2'>
                {changes.length ? (
                  changes.map((change, index) => (
                    <div key={index} className='rounded-md border p-3 text-sm'>
                      <div className='font-medium'>{change.label}</div>
                      <div className='mt-1 flex flex-wrap items-center gap-2 text-muted-foreground'>
                        <span>{change.before}</span>
                        <ArrowRight className='size-3.5' />
                        <span className='text-foreground'>{change.after}</span>
                      </div>
                    </div>
                  ))
                ) : (
                  <p className='text-sm text-muted-foreground'>
                    当前没有有效变更。
                  </p>
                )}
              </div>
              {draftRole && (
                <div className='space-y-3'>
                  <div className='text-sm font-semibold'>
                    直接成员 · {direct.length}
                  </div>
                  {direct.length ? (
                    direct.map(memberRow)
                  ) : (
                    <p className='text-xs text-muted-foreground'>无</p>
                  )}
                  <div className='text-sm font-semibold'>
                    继承成员 · {inherited.length}
                  </div>
                  {inherited.length ? (
                    inherited.map(memberRow)
                  ) : (
                    <p className='text-xs text-muted-foreground'>无</p>
                  )}
                  <p className='text-xs text-muted-foreground'>
                    在线成员需重启后端后加载新配置。继承角色的独立覆盖可能影响实际生效范围。
                  </p>
                </div>
              )}
            </>
          )}
          {message && (
            <p role='status' className='text-sm'>
              {message}
            </p>
          )}
          <DialogFooter>
            <Button
              variant='outline'
              disabled={busy}
              onClick={() => draft && setDraft({ ...draft, preview: false })}
            >
              返回编辑
            </Button>
            <Button
              disabled={busy || staleDraft || !dirty || !writable}
              onClick={() => void saveDraft()}
            >
              {busy ? '保存中…' : '确认保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建角色</DialogTitle>
            <DialogDescription>从现有角色继承配置。</DialogDescription>
          </DialogHeader>
          <label className='grid gap-2 text-sm'>
            角色名
            <Input
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder='例如 designer'
            />
          </label>
          <label className='grid gap-2 text-sm'>
            复制自
            <select
              className='rounded-md border bg-background p-2'
              value={copyFrom}
              onChange={(event) => setCopyFrom(event.target.value)}
            >
              {roles?.roles.map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          {message && (
            <p role='status' className='text-sm'>
              {message}
            </p>
          )}
          <DialogFooter>
            <Button variant='outline' onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button
              disabled={!writable || !newName.trim()}
              onClick={stageCreate}
            >
              预览创建
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!action}
        onOpenChange={(open) => {
          if (!open && !busy) setAction(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {action?.kind === 'create'
                ? '确认创建角色'
                : action?.kind === 'delete'
                  ? '确认删除角色'
                  : '确认审阅'}
            </DialogTitle>
            <DialogDescription>
              {action?.kind === 'create'
                ? action.role + ' 将继承 ' + action.base + ' 的配置。'
                : action?.kind === 'delete'
                  ? '删除 ' +
                    action.role +
                    '。仍有成员或继承角色使用时，网关可能拒绝删除。'
                  : '记录 ' + action?.role + ' 的审阅结果，不修改当前配置。'}
            </DialogDescription>
          </DialogHeader>
          {action && action.revision !== revision && (
            <p className='text-sm text-destructive'>
              配置版本已变化，请关闭后重新检查。
            </p>
          )}
          {message && (
            <p role='status' className='text-sm'>
              {message}
            </p>
          )}
          <DialogFooter>
            <Button
              variant='outline'
              disabled={busy}
              onClick={() => setAction(null)}
            >
              取消
            </Button>
            <Button
              variant={action?.kind === 'delete' ? 'destructive' : 'default'}
              disabled={busy || !writable || action?.revision !== revision}
              onClick={() => void executeAction()}
            >
              确认
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
