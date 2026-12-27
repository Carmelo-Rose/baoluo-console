import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { api, setParams, useConsole, useParams } from '@/baoluo/core'
import {
  AlertCircle,
  ArrowRight,
  Check,
  ExternalLink,
  Plus,
  Trash2,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DataPagination } from '@/components/data-pagination'
import { StatusTag } from '@/components/status-tag'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useClientPagination } from '@/hooks/use-client-pagination'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { PageHeader } from '@/components/page-header'
import type {
  CapabilityReviewRole,
  Entitlements,
  Role,
  RolesData,
} from '../../../shared/baoluo/types'
import { displayRoleName } from './role-labels'
import { MemberDrawer, MemberStatusTag } from './members-drawer'
import { clearMemberDrawerQuery, memberDrawerQuery } from './member-drawer-nav'
import {
  confirmRolesLeave,
  rolesLeave,
  rolesPath,
} from './roles-leave'
import {
  affectedMembers,
  copyData,
  memberStatusOf,
  membersForRole,
  quotaChanges,
  quotaFromRole,
} from './roles-logic'
import { RolesPermissionPanels } from './roles-panels'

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
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [copyFrom, setCopyFrom] = useState('')
  const [reviewResult, setReviewResult] = useState<{
    revision: string
    roles: CapabilityReviewRole[]
  } | null>(null)
  const [detailTab, setDetailTab] = useState('permissions')
  const [memberQuery, setMemberQuery] = useState('')
  const [memberStatus, setMemberStatus] = useState('all')
  const [memberRelation, setMemberRelation] = useState('all')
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
  useEffect(() => {
    rolesLeave.dirty = dirty
  }, [dirty])
  useEffect(() => {
    rolesLeave.stay = '#/baoluo/roles'
    rolesLeave.prompt = () => setLeaveOpen(true)
    return () => {
      rolesLeave.prompt = null
      if (rolesPath(location.hash) !== '/baoluo/roles') {
        rolesLeave.dirty = false
        rolesLeave.allow = false
      }
    }
  }, [])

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
  function setFeatures(ids: string[], enabled: boolean) {
    const next = begin('features')
    if (!next) return
    const features = { ...next.features }
    const touched = new Set(next.touched || [])
    for (const id of ids) {
      features[id] = enabled
      touched.add(id)
    }
    const updated = {
      ...next,
      features,
      touched: [...touched],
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
    setDetailTab('permissions')
    setMemberQuery('')
    setMemberStatus('all')
    setMemberRelation('all')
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
      className='flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-left hover:bg-accent'
      onClick={() => setParams(memberDrawerQuery(member.name, 'permissions'))}
    >
      <span>
        {member.displayName || member.name}{' '}
        <span className='text-xs text-muted-foreground'>
          {member.name} · {displayRoleName(member.role)}
        </span>
      </span>
      <span className='flex items-center gap-2 text-xs text-muted-foreground'>
        {member.running ? '需重启后生效' : '下次启动生效'}{' '}
        <ExternalLink className='size-3.5' />
      </span>
    </button>
  )
  const roleMembers = useMemo(
    () => (roles && role ? membersForRole(roles, role.name) : []),
    [roles, role]
  )
  const directCount = roleMembers.filter((member) => !member.inherited).length
  const inheritedCount = roleMembers.filter((member) => member.inherited).length
  const filteredMembers = useMemo(() => {
    const term = memberQuery.trim().toLocaleLowerCase()
    return roleMembers.filter((member) => {
      const status = memberStatusOf(member)
      return (
        (!term ||
          [member.name, member.displayName || ''].some((text) =>
            text.toLocaleLowerCase().includes(term)
          )) &&
        (memberStatus === 'all' || status === memberStatus) &&
        (memberRelation === 'all' ||
          (memberRelation === 'direct' ? !member.inherited : member.inherited))
      )
    })
  }, [roleMembers, memberQuery, memberStatus, memberRelation])
  const memberPager = useClientPagination(filteredMembers, {
    resetKey: `${role?.name || ''}|${memberQuery.trim()}|${memberStatus}|${memberRelation}`,
  })

  return (
    <div className='space-y-6'>
      <PageHeader title='角色与权限' />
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
          <div className='grid items-start gap-5 lg:grid-cols-[240px_minmax(0,1fr)]'>
            <Card className='gap-3 py-4 lg:sticky lg:top-4'>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 px-4'>
                <CardTitle className='text-sm font-semibold'>角色</CardTitle>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={!writable || dirty}
                  onClick={openCreate}
                >
                  <Plus /> 新建
                </Button>
              </CardHeader>
              <CardContent className='space-y-0.5 px-2'>
                {roles.roles.map((item) => (
                  <button
                    key={item.name}
                    ref={requestedRole === item.name ? highlightRef : undefined}
                    aria-pressed={role?.name === item.name}
                    className={
                      'flex w-full flex-col gap-0.5 rounded-md px-3 py-2 text-left ' +
                      (role?.name === item.name
                        ? 'bg-selected font-medium text-foreground'
                        : 'hover:bg-accent') +
                      (requestedRole === item.name
                        ? ' ring-2 ring-primary/40'
                        : '')
                    }
                    onClick={() => choose(item.name)}
                  >
                    <div className='flex items-center gap-2'>
                      <span className='min-w-0 truncate'>
                        {displayRoleName(item.name)}
                      </span>
                      <span className='ms-auto text-xs text-muted-foreground tabular-nums'>
                        {item.holders}
                      </span>
                    </div>
                    <div className='flex items-center gap-2 text-xs text-muted-foreground'>
                      <span>
                        {item.isProtected
                          ? '内置'
                          : '继承 ' + (item.base || '—')}
                        {item.isAdmin ? ' · 业务管理员' : ''}
                      </span>
                      {item.name === roles.defaultRole && (
                        <StatusTag>默认</StatusTag>
                      )}
                    </div>
                  </button>
                ))}
              </CardContent>
            </Card>
            {role && (
              <Card className='gap-0 overflow-hidden py-0'>
                <div className='flex items-start justify-between gap-4 border-b border-border px-6 py-4'>
                  <div className='min-w-0'>
                    <div className='text-lg font-semibold'>
                      {displayRoleName(role.name)}
                    </div>
                    <p className='mt-1 text-xs text-muted-foreground'>
                      {role.isProtected
                        ? '内置角色'
                        : '继承自 ' + (role.base || '—')}
                      {' · 直接成员 '}
                      {directCount}
                      {' · 继承成员 '}
                      {inheritedCount}
                    </p>
                  </div>
                  <div className='flex shrink-0 flex-wrap items-center gap-2'>
                    {!role.isProtected && (
                      <Button
                        variant='destructiveOutline'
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
                    <Button
                      variant='outline'
                      size='sm'
                      disabled={busy || !dirty}
                      onClick={discard}
                    >
                      重置
                    </Button>
                    <Button
                      size='sm'
                      disabled={busy || !dirty || staleDraft || !writable}
                      onClick={() =>
                        draft && setDraft({ ...draft, preview: true })
                      }
                    >
                      保存
                    </Button>
                  </div>
                </div>
                {draft && dirty && (
                  <div className='flex items-center gap-2 border-b border-border bg-surface-sunken px-6 py-2 text-sm'>
                    <span
                      aria-hidden
                      className='size-1.5 shrink-0 rounded-full bg-warning'
                    />
                    {changes.length} 处修改未保存
                  </div>
                )}
                <Tabs
                  value={detailTab}
                  onValueChange={setDetailTab}
                  className='gap-0'
                >
                  <div className='border-b border-border px-6'>
                    <TabsList className='h-10 w-full justify-start rounded-none bg-transparent p-0'>
                      <TabsTrigger
                        value='permissions'
                        className='rounded-none border-0 border-b-2 border-transparent bg-transparent px-3 shadow-none data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none'
                      >
                        权限配置
                      </TabsTrigger>
                      <TabsTrigger
                        value='members'
                        className='rounded-none border-0 border-b-2 border-transparent bg-transparent px-3 shadow-none data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none'
                      >
                        成员名单（{roleMembers.length}）
                      </TabsTrigger>
                    </TabsList>
                  </div>
                  <TabsContent value='permissions' className='px-6 py-4'>
                    <RolesPermissionPanels
                      roles={roles}
                      role={role}
                      quota={quota}
                      featureDraft={featureDraft}
                      writable={writable}
                      busy={busy}
                      draftKind={showingDraft ? draft?.kind : undefined}
                      onFeatureChange={updateFeature}
                      onFeaturesChange={setFeatures}
                      onQuotaChange={updateQuota}
                    />
                  </TabsContent>
                  <TabsContent value='members' className='gap-0'>
                    <div className='flex flex-wrap items-center gap-2 border-b border-border px-4 py-3'>
                      <Input
                        className='max-w-xs'
                        aria-label='搜索成员'
                        placeholder='搜索姓名或登录名'
                        value={memberQuery}
                        onChange={(event) => setMemberQuery(event.target.value)}
                      />
                      <Select
                        value={memberStatus}
                        onValueChange={setMemberStatus}
                      >
                        <SelectTrigger className='w-32' aria-label='按状态筛选'>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value='all'>全部状态</SelectItem>
                          <SelectItem value='online'>在线</SelectItem>
                          <SelectItem value='stale'>待重启</SelectItem>
                          <SelectItem value='offline'>离线</SelectItem>
                        </SelectContent>
                      </Select>
                      <Select
                        value={memberRelation}
                        onValueChange={setMemberRelation}
                      >
                        <SelectTrigger className='w-32' aria-label='按关系筛选'>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value='all'>全部关系</SelectItem>
                          <SelectItem value='direct'>直接成员</SelectItem>
                          <SelectItem value='inherited'>继承成员</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>成员</TableHead>
                          <TableHead>关系</TableHead>
                          <TableHead>角色</TableHead>
                          <TableHead>状态</TableHead>
                          <TableHead>生效说明</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {memberPager.pageRows.map((member) => (
                          <TableRow
                            key={member.name}
                            className='cursor-pointer'
                            onClick={() =>
                              setParams(
                                memberDrawerQuery(member.name, 'permissions')
                              )
                            }
                          >
                            <TableCell>
                              <div className='font-medium'>
                                {member.displayName || member.name}
                              </div>
                              <div className='text-xs text-muted-foreground'>
                                {member.name}
                              </div>
                            </TableCell>
                            <TableCell className='text-sm text-muted-foreground'>
                              {member.inherited ? '继承' : '直接'}
                            </TableCell>
                            <TableCell>
                              {displayRoleName(member.role)}
                            </TableCell>
                            <TableCell>
                              <MemberStatusTag member={member} />
                            </TableCell>
                            <TableCell className='text-xs text-muted-foreground'>
                              {member.running
                                ? '需重启后生效'
                                : '下次启动生效'}
                            </TableCell>
                          </TableRow>
                        ))}
                        {!filteredMembers.length && (
                          <TableRow>
                            <TableCell
                              colSpan={5}
                              className='h-24 text-center text-muted-foreground'
                            >
                              没有符合条件的成员
                            </TableCell>
                          </TableRow>
                        )}
                      </TableBody>
                    </Table>
                    <div className='px-4 py-3'>
                      <DataPagination
                        total={memberPager.total}
                        page={memberPager.page}
                        pageSize={memberPager.pageSize}
                        onPageChange={memberPager.setPage}
                        onPageSizeChange={memberPager.setPageSize}
                      />
                    </div>
                  </TabsContent>
                </Tabs>
              </Card>
            )}
          </div>
          {reviews.length > 0 && (
            <details className='rounded-xl border bg-card text-card-foreground shadow-sm'>
              <summary className='cursor-pointer px-5 py-4 text-sm font-semibold'>
                新版本功能与权益审阅
                <span className='ml-2 font-normal text-muted-foreground'>
                  {reviews.length} 个角色待审阅
                </span>
              </summary>
              <div className='space-y-2 px-5 pb-4'>
                <p className='text-xs text-muted-foreground'>
                  确认仅记录审阅状态，不改配置
                </p>
                {reviews.map((review) => (
                  <details
                    key={review.name}
                    className='space-y-2 rounded-md border p-3'
                  >
                    <summary className='cursor-pointer text-sm font-medium'>
                      {displayRoleName(review.name)}{' '}
                      {review.isAdmin && <StatusTag>业务管理员</StatusTag>}
                      <span className='ml-2 text-xs font-normal text-muted-foreground'>
                        {review.changes.length} 项变更
                      </span>
                    </summary>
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
                  </details>
                ))}
              </div>
            </details>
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
            <DialogTitle>
              预览 {draft ? displayRoleName(draft.role) : ''} 的变更
            </DialogTitle>
            <DialogDescription>
              核对后保存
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
            <DialogDescription className='sr-only'>新建角色</DialogDescription>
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
              className='rounded-md border border-input bg-input-bg p-2'
              value={copyFrom}
              onChange={(event) => setCopyFrom(event.target.value)}
            >
              {roles?.roles.map((item) => (
                <option key={item.name} value={item.name}>
                  {displayRoleName(item.name)}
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
      <Dialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>权限修改尚未保存</DialogTitle>
            <DialogDescription>
              离开后会丢弃当前功能权限或配额修改。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setLeaveOpen(false)}>
              继续编辑
            </Button>
            <Button
              onClick={() => {
                setLeaveOpen(false)
                discard()
                confirmRolesLeave()
              }}
            >
              丢弃并离开
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {params.get('member') ? (
        <MemberDrawer
          key={params.get('member')}
          user={params.get('member') || ''}
          tab={params.get('tab') || 'permissions'}
          allowFullProfile
          onTabChange={(tab) => setParams({ tab })}
          onClose={() => setParams(clearMemberDrawerQuery())}
        />
      ) : null}
    </div>
  )
}
