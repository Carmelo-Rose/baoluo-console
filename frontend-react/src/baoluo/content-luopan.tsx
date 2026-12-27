import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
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
import { StatusTag } from '@/components/status-tag'
import type { Lane, Recipient, Settings } from '../../../shared/baoluo/types'
import { ApiError, send, setParams, useParams, useRoute } from './core'
import { useRead } from './content-data'
import { Panel } from '@/components/panel'
import { ContentHead, Empty, GridTable, Notice } from './content-ui'
import { luopanStayHash, resolveNamedItem } from './content-split-logic'
import { paneItemClass, paneSticky, paneStickyNotice } from './split-layout'
import {
  BACKFILL_LOST_HINT,
  DEFAULT_WORKSPACE,
  UNSAVED_BACKFILL_HINT,
  anyLaneDirty,
  backfillBlockReason,
  cloneRecipients,
  eligibleSavedRecipients,
  fingerprintError,
  isPicksLane,
  laneDirty,
  recipientsSignature,
  restartNotice,
  summarizeBatchPreview,
  validateRecipients,
  type BackfillJob,
  type BackfillPreview,
  type BatchPreviewRow,
} from './content-luopan-logic'

const selectClass =
  'h-9 rounded-md border border-input bg-input-bg px-3 text-sm'

type BatchJobRow = {
  user: string
  preview?: BackfillPreview
  job?: BackfillJob
  error?: string
  lost?: boolean
}

function userLabel(
  users: Settings['users'] | undefined,
  name: string
): string {
  const user = users?.find((item) => item.name === name)
  return user?.displayName ? `${user.displayName} · ${name}` : name
}

const luopanLeave = {
  dirty: false,
  allow: false,
  stay: '#/baoluo/luopan',
  pending: '',
  prompt: null as null | (() => void),
}

function luopanPath(hash: string) {
  return (
    hash.replace(/^#/, '').split('?')[0].replace(/\/$/, '') || '/overview'
  )
}

function blockLuopanLeave(nextHash: string, event?: Event) {
  if (luopanLeave.allow || !luopanLeave.dirty) return false
  if (luopanPath(nextHash) === '/baoluo/luopan') return false
  luopanLeave.pending = nextHash.startsWith('#') ? nextHash : '#' + nextHash
  history.replaceState(history.state, '', luopanLeave.stay)
  event?.stopImmediatePropagation()
  luopanLeave.prompt?.()
  return true
}

if (typeof window !== 'undefined') {
  window.addEventListener(
    'hashchange',
    (event) => {
      blockLuopanLeave(location.hash, event)
    },
    true
  )
  window.addEventListener('popstate', (event) => {
    blockLuopanLeave(location.hash, event)
  })
  window.addEventListener('beforeunload', (event) => {
    if (!luopanLeave.dirty) return
    event.preventDefault()
    event.returnValue = ''
  })
  document.addEventListener(
    'click',
    (event) => {
      if (event.defaultPrevented || event.button !== 0) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = (event.target as Element | null)?.closest?.('a[href^="#"]')
      if (!(anchor instanceof HTMLAnchorElement)) return
      const href = anchor.getAttribute('href') || ''
      if (!blockLuopanLeave(href)) return
      event.preventDefault()
      event.stopPropagation()
    },
    true
  )
}

export function LuopanContent() {
  const route = useRoute()
  const params = useParams()
  const { data, error, loading, refresh } = useRead<Settings>(
    '/api/baoluo/settings'
  )
  const [drafts, setDrafts] = useState<Record<string, Recipient[]>>({})
  const [bases, setBases] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState<Record<string, boolean>>({})
  const [laneError, setLaneError] = useState<Record<string, string>>({})
  const [backfillUser, setBackfillUser] = useState<Record<string, string>>({})
  const [previewBusy, setPreviewBusy] = useState<Record<string, boolean>>({})
  const [previews, setPreviews] = useState<
    Record<string, BackfillPreview | undefined>
  >({})
  const [backfillBusy, setBackfillBusy] = useState<Record<string, boolean>>({})
  const [jobs, setJobs] = useState<Record<string, BackfillJob | undefined>>({})
  const [backfillError, setBackfillError] = useState<Record<string, string>>({})
  const [lost, setLost] = useState<Record<string, boolean>>({})
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [revertLane, setRevertLane] = useState<string | null>(null)
  const [batchLane, setBatchLane] = useState<string | null>(null)
  const [batchRows, setBatchRows] = useState<BatchPreviewRow[]>([])
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchConfirm, setBatchConfirm] = useState(false)
  const [batchJobs, setBatchJobs] = useState<BatchJobRow[]>([])
  const pollTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const mounted = useRef(true)

  const registered = useMemo(
    () => new Set((data?.users || []).map((user) => user.name)),
    [data]
  )
  const dirty = anyLaneDirty(drafts, bases)
  luopanLeave.dirty = dirty

  useEffect(() => {
    mounted.current = true
    const timers = pollTimers.current
    return () => {
      mounted.current = false
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [])

  useEffect(() => {
    if (!data?.luopan.enabled) return
    setDrafts((prev) => {
      const next = { ...prev }
      for (const lane of data.luopan.lanes) {
        if (prev[lane.name] && laneDirty(prev[lane.name], bases[lane.name]))
          continue
        next[lane.name] = cloneRecipients(lane.recipients)
      }
      return next
    })
    setBases((prev) => {
      const next = { ...prev }
      for (const lane of data.luopan.lanes) {
        if (
          drafts[lane.name] &&
          laneDirty(drafts[lane.name], prev[lane.name])
        )
          continue
        next[lane.name] = recipientsSignature(lane.recipients)
      }
      return next
    })
    // drafts/bases are compared inside; including them would retrigger after every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data])

  useEffect(() => {
    const syncStay = () => {
      luopanLeave.stay = luopanStayHash(location.hash)
    }
    syncStay()
    window.addEventListener('hashchange', syncStay)
    return () => window.removeEventListener('hashchange', syncStay)
  }, [route])

  useEffect(() => {
    luopanLeave.prompt = () => setLeaveOpen(true)
    return () => {
      luopanLeave.prompt = null
      if (luopanPath(location.hash) !== '/baoluo/luopan') {
        luopanLeave.dirty = false
        luopanLeave.allow = false
      }
    }
  }, [])

  function confirmLeave() {
    const next = luopanLeave.pending
    setLeaveOpen(false)
    luopanLeave.allow = true
    luopanLeave.dirty = false
    if (next) location.hash = next
    luopanLeave.allow = false
  }

  function updateDraft(lane: string, rows: Recipient[]) {
    setDrafts((prev) => ({ ...prev, [lane]: rows }))
    setLaneError((prev) => ({ ...prev, [lane]: '' }))
  }

  async function saveLane(lane: Lane, recipients: Recipient[] | null) {
    if (recipients) {
      const problem = validateRecipients(recipients)
      if (problem) {
        setLaneError((prev) => ({ ...prev, [lane.name]: problem }))
        return
      }
    }
    setSaving((prev) => ({ ...prev, [lane.name]: true }))
    setLaneError((prev) => ({ ...prev, [lane.name]: '' }))
    try {
      const result = await send<{ restart: string[] }>(
        'PUT',
        '/api/baoluo/settings/luopan/' + encodeURIComponent(lane.name),
        { recipients }
      )
      toast.success(
        recipients
          ? '收件人已保存，下一次投递起生效'
          : '已回退到配置文件中的收件人'
      )
      const notice = restartNotice(result.restart || [])
      if (notice) toast.info(notice)
      if (recipients) {
        setDrafts((prev) => ({ ...prev, [lane.name]: cloneRecipients(recipients) }))
        setBases((prev) => ({
          ...prev,
          [lane.name]: recipientsSignature(recipients),
        }))
      } else {
        setDrafts((prev) => {
          const next = { ...prev }
          delete next[lane.name]
          return next
        })
        setBases((prev) => {
          const next = { ...prev }
          delete next[lane.name]
          return next
        })
      }
      refresh()
    } catch (cause) {
      setLaneError((prev) => ({
        ...prev,
        [lane.name]: cause instanceof Error ? cause.message : '保存失败',
      }))
    } finally {
      setSaving((prev) => ({ ...prev, [lane.name]: false }))
    }
  }

  function schedulePoll(key: string, run: () => void) {
    const existing = pollTimers.current.get(key)
    if (existing) clearTimeout(existing)
    pollTimers.current.set(
      key,
      setTimeout(() => {
        pollTimers.current.delete(key)
        run()
      }, 2000)
    )
  }

  async function pollJob(
    key: string,
    jobId: string,
    apply: (job: BackfillJob) => void,
    fail: (message: string, lostJob: boolean) => void
  ) {
    try {
      const result = await send<{ job: BackfillJob }>(
        'GET',
        '/api/baoluo/settings/luopan/backfill/' + encodeURIComponent(jobId)
      )
      if (!mounted.current) return
      apply(result.job)
      if (result.job.status === 'running')
        schedulePoll(key, () => {
          void pollJob(key, jobId, apply, fail)
        })
    } catch (cause) {
      if (!mounted.current) return
      if (cause instanceof ApiError && cause.status === 404)
        fail(BACKFILL_LOST_HINT, true)
      else
        fail(
          '无法查询补发进度：' +
            (cause instanceof Error ? cause.message : '未知错误') +
            '。任务状态未知，请重新查询。',
          false
        )
    }
  }

  async function previewLane(lane: Lane) {
    const user = backfillUser[lane.name]
    const saved = lane.recipients
    const eligible = eligibleSavedRecipients(saved, registered)
    const blocked = backfillBlockReason({
      lane: lane.name,
      dirty: laneDirty(drafts[lane.name], bases[lane.name]),
      eligibleCount: eligible.length,
    })
    if (!user || blocked || !eligible.some((row) => row.user === user)) return
    setPreviewBusy((prev) => ({ ...prev, [lane.name]: true }))
    setPreviews((prev) => ({ ...prev, [lane.name]: undefined }))
    setJobs((prev) => ({ ...prev, [lane.name]: undefined }))
    setLost((prev) => ({ ...prev, [lane.name]: false }))
    setBackfillError((prev) => ({ ...prev, [lane.name]: '' }))
    try {
      const result = await send<BackfillPreview>(
        'GET',
        '/api/baoluo/settings/luopan/' +
          encodeURIComponent(lane.name) +
          '/backfill-preview?user=' +
          encodeURIComponent(user)
      )
      if (mounted.current && backfillUser[lane.name] === user)
        setPreviews((prev) => ({ ...prev, [lane.name]: result }))
    } catch (cause) {
      if (mounted.current)
        setBackfillError((prev) => ({
          ...prev,
          [lane.name]:
            '无法查询历史批次：' +
            (cause instanceof Error ? cause.message : '未知错误'),
        }))
    } finally {
      if (mounted.current)
        setPreviewBusy((prev) => ({ ...prev, [lane.name]: false }))
    }
  }

  async function startLaneBackfill(lane: Lane) {
    const user = backfillUser[lane.name]
    const preview = previews[lane.name]
    if (
      !user ||
      !preview ||
      preview.user !== user ||
      laneDirty(drafts[lane.name], bases[lane.name])
    )
      return
    setBackfillBusy((prev) => ({ ...prev, [lane.name]: true }))
    setJobs((prev) => ({ ...prev, [lane.name]: undefined }))
    setBackfillError((prev) => ({ ...prev, [lane.name]: '' }))
    setLost((prev) => ({ ...prev, [lane.name]: false }))
    setPreviews((prev) => ({ ...prev, [lane.name]: undefined }))
    try {
      const result = await send<{ job: BackfillJob }>(
        'POST',
        '/api/baoluo/settings/luopan/' + encodeURIComponent(lane.name) + '/backfill',
        { user, fingerprint: preview.fingerprint }
      )
      if (!mounted.current) return
      setJobs((prev) => ({ ...prev, [lane.name]: result.job }))
      if (result.job.status === 'running')
        schedulePoll(lane.name, () => {
          void pollJob(
            lane.name,
            result.job.id,
            (job) => {
              setJobs((prev) => ({ ...prev, [lane.name]: job }))
              if (job.status !== 'running')
                setBackfillBusy((prev) => ({ ...prev, [lane.name]: false }))
            },
            (message, lostJob) => {
              setBackfillError((prev) => ({ ...prev, [lane.name]: message }))
              setLost((prev) => ({ ...prev, [lane.name]: lostJob }))
              setBackfillBusy((prev) => ({ ...prev, [lane.name]: false }))
            }
          )
        })
      else setBackfillBusy((prev) => ({ ...prev, [lane.name]: false }))
    } catch (cause) {
      setBackfillBusy((prev) => ({ ...prev, [lane.name]: false }))
      const message = cause instanceof Error ? cause.message : '启动失败'
      setBackfillError((prev) => ({
        ...prev,
        [lane.name]:
          cause instanceof ApiError && cause.status >= 400 && cause.status < 500
            ? fingerprintError(message)
            : '启动请求失败，任务可能仍在运行。请稍后重试或核对用户报告：' +
              message,
      }))
    }
  }

  async function openBatch(lane: Lane) {
    const users = selected[lane.name] || []
    if (
      !users.length ||
      laneDirty(drafts[lane.name], bases[lane.name]) ||
      isPicksLane(lane.name)
    )
      return
    setBatchLane(lane.name)
    setBatchConfirm(false)
    setBatchJobs([])
    setBatchBusy(true)
    const rows: BatchPreviewRow[] = []
    for (const user of users) {
      try {
        const preview = await send<BackfillPreview>(
          'GET',
          '/api/baoluo/settings/luopan/' +
            encodeURIComponent(lane.name) +
            '/backfill-preview?user=' +
            encodeURIComponent(user)
        )
        rows.push({ user, preview })
      } catch (cause) {
        rows.push({
          user,
          error: cause instanceof Error ? cause.message : '预览失败',
        })
      }
    }
    if (!mounted.current) return
    setBatchRows(rows)
    setBatchBusy(false)
  }

  async function runBatch() {
    if (!batchLane) return
    setBatchConfirm(false)
    setBatchBusy(true)
    const nextJobs: BatchJobRow[] = batchRows.map((row) => ({
      user: row.user,
      preview: row.preview,
      error: row.error,
    }))
    setBatchJobs(nextJobs)
    for (const [index, row] of batchRows.entries()) {
      if (!row.preview || row.preview.total === 0) continue
      try {
        const result = await send<{ job: BackfillJob }>(
          'POST',
          '/api/baoluo/settings/luopan/' +
            encodeURIComponent(batchLane) +
            '/backfill',
          { user: row.user, fingerprint: row.preview.fingerprint }
        )
        nextJobs[index] = { ...nextJobs[index], job: result.job }
        setBatchJobs([...nextJobs])
        if (result.job.status === 'running') {
          const key = `batch:${batchLane}:${row.user}`
          const poll = () => {
            void pollJob(
              key,
              result.job.id,
              (job) => {
                nextJobs[index] = { ...nextJobs[index], job, error: '' }
                setBatchJobs([...nextJobs])
              },
              (message, lostJob) => {
                nextJobs[index] = {
                  ...nextJobs[index],
                  error: message,
                  lost: lostJob,
                }
                setBatchJobs([...nextJobs])
              }
            )
          }
          schedulePoll(key, poll)
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : '启动失败'
        nextJobs[index] = {
          ...nextJobs[index],
          error: fingerprintError(message),
        }
        setBatchJobs([...nextJobs])
      }
    }
    setBatchBusy(false)
  }

  const luopan = data?.luopan
  const selectedLane = resolveNamedItem(
    luopan?.lanes || [],
    params.get('lane') || '',
    (item) => item.name
  )
  const stickyClass = dirty ? paneStickyNotice : paneSticky
  return (
    <>
      <ContentHead
        title='罗盘报告'
        refresh={() => {
          setBackfillError({})
          setBackfillBusy((prev) => {
            const next = { ...prev }
            for (const name of Object.keys(next)) {
              if (jobs[name]?.status !== 'running') next[name] = false
            }
            return next
          })
          refresh()
        }}
        loading={loading}
      />
      {error && <Notice error>罗盘设置读取失败 · {error}</Notice>}
      {loading && <Empty>正在读取罗盘线路…</Empty>}
      {luopan && !luopan.enabled && <Notice>网关未启用罗盘报告。</Notice>}
      {dirty && (
        <Notice>有未保存的收件人修改。离开本页前请先保存或撤销。</Notice>
      )}
      {luopan?.enabled && (
        <div className='grid min-w-0 items-start gap-4 lg:grid-cols-[240px_minmax(0,1fr)]'>
          <Panel className={'min-w-0 p-2 ' + stickyClass}>
            <div className='mb-1 flex items-center justify-between px-3 py-2'>
              <h2 className='text-sm font-semibold'>线路</h2>
              <span className='text-xs text-muted-foreground tabular-nums'>
                {luopan.lanes.length}
              </span>
            </div>
            <div className='flex max-w-full min-w-0 gap-1 overflow-x-auto lg:block lg:space-y-0.5'>
              {luopan.lanes.map((lane) => {
                const draft =
                  drafts[lane.name] || cloneRecipients(lane.recipients)
                const dirtyLane = laneDirty(draft, bases[lane.name])
                const active = selectedLane?.name === lane.name
                return (
                  <button
                    key={lane.name}
                    type='button'
                    aria-pressed={active}
                    className={
                      paneItemClass(active) +
                      ' min-w-40 shrink-0 lg:min-w-0 lg:shrink'
                    }
                    onClick={() => setParams({ lane: lane.name })}
                  >
                    <span className='min-w-0 truncate'>{lane.name}</span>
                    <span className='ms-auto flex items-center gap-1.5'>
                      {dirtyLane && (
                        <span
                          aria-label='未保存'
                          className='size-1.5 rounded-full bg-warning'
                        />
                      )}
                      <span className='text-xs text-muted-foreground tabular-nums'>
                        {draft.length}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          </Panel>
          {!selectedLane ? (
            <Panel className='min-w-0 p-4'>
              <Empty>暂无报告线路</Empty>
            </Panel>
          ) : (
            (() => {
              const lane = selectedLane
              const draft = drafts[lane.name] || cloneRecipients(lane.recipients)
              const dirtyLane = laneDirty(draft, bases[lane.name])
              const eligible = eligibleSavedRecipients(
                lane.recipients,
                registered
              )
              const blocked = backfillBlockReason({
                lane: lane.name,
                dirty: dirtyLane,
                eligibleCount: eligible.length,
              })
              const chosen = selected[lane.name] || []
              const preview = previews[lane.name]
              const job = jobs[lane.name]
              const allChecked =
                eligible.length > 0 &&
                eligible.every((row) => chosen.includes(row.user))
              return (
                <Panel
                  className={
                    'min-w-0 overflow-hidden ' +
                    stickyClass +
                    ' lg:overflow-y-auto'
                  }
                >
                  <div className='flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3'>
                    <div className='flex min-w-0 flex-wrap items-center gap-2'>
                      <h2 className='text-base font-semibold'>{lane.name}</h2>
                      <StatusTag
                        tone={lane.source === 'console' ? 'success' : 'muted'}
                      >
                        {lane.source === 'console' ? '管理台设置' : '配置文件'}
                      </StatusTag>
                      {dirtyLane && (
                        <StatusTag tone='warning'>未保存</StatusTag>
                      )}
                    </div>
                    <div className='flex flex-wrap items-center gap-2'>
                      <Button
                        variant='outline'
                        disabled={!dirtyLane || saving[lane.name]}
                        onClick={() =>
                          updateDraft(
                            lane.name,
                            JSON.parse(bases[lane.name] || '[]') as Recipient[]
                          )
                        }
                      >
                        撤销
                      </Button>
                      <Button
                        variant='outline'
                        disabled={saving[lane.name]}
                        onClick={() => setRevertLane(lane.name)}
                      >
                        回退配置文件
                      </Button>
                      <Button
                        disabled={!dirtyLane || saving[lane.name]}
                        onClick={() => void saveLane(lane, draft)}
                      >
                        {saving[lane.name] ? '保存中' : '保存收件人'}
                      </Button>
                    </div>
                  </div>
                  <p className='px-4 pt-3 text-xs text-muted-foreground'>
                    报告范围 · {lane.scopePrefixes.join('、') || '全部'}
                  </p>
                  <div className='grid gap-4 p-4 xl:grid-cols-2'>
                    <div>
                      <h3 className='mb-2 text-sm font-semibold'>收件人</h3>
                      <div className='grid gap-2'>
                        {draft.map((recipient, index) => (
                          <div
                            key={index}
                            className='grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-2'
                          >
                            <select
                              aria-label={`${lane.name} 收件人 ${index + 1}`}
                              className={selectClass}
                              value={recipient.user}
                              onChange={(event) => {
                                const next = cloneRecipients(draft)
                                next[index] = {
                                  ...next[index],
                                  user: event.target.value,
                                }
                                updateDraft(lane.name, next)
                              }}
                            >
                              <option value=''>选择收件人</option>
                              {recipient.user &&
                                !registered.has(recipient.user) && (
                                  <option value={recipient.user}>
                                    {recipient.user}（未注册）
                                  </option>
                                )}
                              {(data?.users || []).map((user) => (
                                <option
                                  key={user.name}
                                  value={user.name}
                                  disabled={draft.some(
                                    (row, rowIndex) =>
                                      rowIndex !== index &&
                                      row.user === user.name
                                  )}
                                >
                                  {userLabel(data?.users, user.name)}
                                </option>
                              ))}
                            </select>
                            <Input
                              aria-label={`${lane.name} 工作区 ${index + 1}`}
                              placeholder='留空使用默认工作区'
                              value={recipient.workspaceName}
                              onChange={(event) => {
                                const next = cloneRecipients(draft)
                                next[index] = {
                                  ...next[index],
                                  workspaceName: event.target.value,
                                }
                                updateDraft(lane.name, next)
                              }}
                            />
                            <Button
                              variant='destructiveOutline'
                              onClick={() =>
                                updateDraft(
                                  lane.name,
                                  draft.filter(
                                    (_, rowIndex) => rowIndex !== index
                                  )
                                )
                              }
                            >
                              删除
                            </Button>
                          </div>
                        ))}
                        {!draft.length && (
                          <Empty>尚无收件人，这条线路的报告不会投递</Empty>
                        )}
                      </div>
                      {laneError[lane.name] && (
                        <Notice error>{laneError[lane.name]}</Notice>
                      )}
                      <div className='mt-3'>
                        <Button
                          variant='outline'
                          size='sm'
                          onClick={() =>
                            updateDraft(lane.name, [
                              ...draft,
                              { user: '', workspaceName: DEFAULT_WORKSPACE },
                            ])
                          }
                        >
                          添加收件人
                        </Button>
                      </div>
                    </div>
                    {!isPicksLane(lane.name) && (
                      <div>
                        <h3 className='mb-2 text-sm font-semibold'>
                          补发历史报告
                        </h3>
                        {blocked && <Notice>{blocked}</Notice>}
                        <div className='mb-3 flex flex-wrap items-center gap-2'>
                          <select
                            aria-label={`${lane.name} 补发收件人`}
                            className={selectClass}
                            disabled={
                              !!blocked ||
                              backfillBusy[lane.name] ||
                              previewBusy[lane.name]
                            }
                            value={backfillUser[lane.name] || ''}
                            onChange={(event) => {
                              setBackfillUser((prev) => ({
                                ...prev,
                                [lane.name]: event.target.value,
                              }))
                              setPreviews((prev) => ({
                                ...prev,
                                [lane.name]: undefined,
                              }))
                              setBackfillError((prev) => ({
                                ...prev,
                                [lane.name]: '',
                              }))
                              if (jobs[lane.name]?.status !== 'running')
                                setBackfillBusy((prev) => ({
                                  ...prev,
                                  [lane.name]: false,
                                }))
                            }}
                          >
                            <option value=''>选择收件人</option>
                            {eligible.map((recipient) => (
                              <option
                                key={recipient.user}
                                value={recipient.user}
                              >
                                {userLabel(data?.users, recipient.user)}
                              </option>
                            ))}
                          </select>
                          <Button
                            variant='outline'
                            disabled={
                              !!blocked ||
                              !backfillUser[lane.name] ||
                              backfillBusy[lane.name] ||
                              previewBusy[lane.name]
                            }
                            onClick={() => void previewLane(lane)}
                          >
                            {previewBusy[lane.name]
                              ? '查询中'
                              : '查询近两天报告'}
                          </Button>
                        </div>
                        {preview && (
                          <div className='mb-3 rounded-md bg-surface-sunken p-3 text-sm'>
                            <p>
                              {userLabel(data?.users, preview.user)} ·{' '}
                              {preview.startDate} 至 {preview.endDate}：找到{' '}
                              {preview.total}{' '}
                              个批次。如批次发生变化，请重新查询。
                            </p>
                            <Button
                              className='mt-2'
                              disabled={
                                !!blocked ||
                                backfillBusy[lane.name] ||
                                preview.total === 0
                              }
                              onClick={() => void startLaneBackfill(lane)}
                            >
                              {backfillBusy[lane.name] ? '补发中' : '确认补发'}
                            </Button>
                          </div>
                        )}
                        {backfillError[lane.name] && (
                          <Notice error>
                            {backfillError[lane.name]}
                            {job && !lost[lane.name] && (
                              <Button
                                className='ml-2'
                                size='sm'
                                variant='outline'
                                onClick={() => {
                                  setBackfillError((prev) => ({
                                    ...prev,
                                    [lane.name]: '',
                                  }))
                                  void pollJob(
                                    lane.name,
                                    job.id,
                                    (next) => {
                                      setJobs((prev) => ({
                                        ...prev,
                                        [lane.name]: next,
                                      }))
                                      if (next.status !== 'running')
                                        setBackfillBusy((prev) => ({
                                          ...prev,
                                          [lane.name]: false,
                                        }))
                                    },
                                    (message, lostJob) => {
                                      setBackfillError((prev) => ({
                                        ...prev,
                                        [lane.name]: message,
                                      }))
                                      setLost((prev) => ({
                                        ...prev,
                                        [lane.name]: lostJob,
                                      }))
                                    }
                                  )
                                }}
                              >
                                重新查询
                              </Button>
                            )}
                          </Notice>
                        )}
                        {job && (
                          <div className='mb-3 text-sm'>
                            <p>
                              {userLabel(data?.users, job.user)} ·{' '}
                              {job.startDate} 至 {job.endDate}：补发{' '}
                              {job.counts.delivered} 条，已有{' '}
                              {job.counts.duplicate} 条，失败 {job.counts.failed}{' '}
                              条。
                              {job.status === 'running' ? ' 正在补发…' : ''}
                            </p>
                            {job.results.length > 0 && (
                              <ul className='mt-2 list-disc pl-5 text-muted-foreground'>
                                {job.results.map((item) => (
                                  <li key={item.batchId}>
                                    {item.beijingTime} · {item.batchId}：
                                    {item.status === 'delivered'
                                      ? '补发成功'
                                      : item.status === 'duplicate'
                                        ? '已有'
                                        : '失败'}
                                    {item.error ? `（${item.error}）` : ''}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                        <div className='mt-4'>
                          <h3 className='mb-2 text-sm font-semibold'>
                            批量补发
                          </h3>
                          {eligible.length ? (
                            <div
                              className={
                                'mb-3 overflow-x-auto rounded-md border ' +
                                (eligible.length > 8
                                  ? 'max-h-72 overflow-y-auto'
                                  : '')
                              }
                            >
                              <table className='w-full text-left text-sm'>
                                <thead>
                                  <tr className='border-b border-table-head-border bg-surface-sunken text-muted-foreground'>
                                    <th className='w-10 px-3 py-2'>
                                      <Checkbox
                                        aria-label='全选可补发收件人'
                                        checked={allChecked}
                                        disabled={!!blocked}
                                        onCheckedChange={(value) => {
                                          setSelected((prev) => ({
                                            ...prev,
                                            [lane.name]: value
                                              ? eligible.map((row) => row.user)
                                              : [],
                                          }))
                                        }}
                                      />
                                    </th>
                                    <th className='px-3 py-2 font-medium'>
                                      收件人
                                    </th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {eligible.map((recipient) => {
                                    const checked = chosen.includes(
                                      recipient.user
                                    )
                                    return (
                                      <tr
                                        key={recipient.user}
                                        className='border-b last:border-0'
                                      >
                                        <td className='px-3 py-2'>
                                          <Checkbox
                                            checked={checked}
                                            disabled={!!blocked}
                                            onCheckedChange={(value) => {
                                              setSelected((prev) => {
                                                const current =
                                                  prev[lane.name] || []
                                                return {
                                                  ...prev,
                                                  [lane.name]: value
                                                    ? [
                                                        ...current,
                                                        recipient.user,
                                                      ]
                                                    : current.filter(
                                                        (name) =>
                                                          name !==
                                                          recipient.user
                                                      ),
                                                }
                                              })
                                            }}
                                          />
                                        </td>
                                        <td className='px-3 py-2'>
                                          {userLabel(
                                            data?.users,
                                            recipient.user
                                          )}
                                        </td>
                                      </tr>
                                    )
                                  })}
                                </tbody>
                              </table>
                            </div>
                          ) : (
                            <p className='mb-3 text-sm text-muted-foreground'>
                              没有可勾选的已保存收件人。
                            </p>
                          )}
                          <Button
                            variant='outline'
                            disabled={!!blocked || chosen.length === 0}
                            onClick={() => void openBatch(lane)}
                          >
                            批量补发
                          </Button>
                          {dirtyLane && (
                            <p className='mt-2 text-sm text-muted-foreground'>
                              {UNSAVED_BACKFILL_HINT}
                            </p>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </Panel>
              )
            })()
          )}
        </div>
      )}

      <Dialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>收件人修改尚未保存</DialogTitle>
            <DialogDescription>
              离开后会丢弃当前修改。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setLeaveOpen(false)}>
              继续编辑
            </Button>
            <Button onClick={confirmLeave}>丢弃并离开</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!revertLane}
        onOpenChange={(open) => {
          if (!open) setRevertLane(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>回退到配置文件？</DialogTitle>
            <DialogDescription>
              将清除「{revertLane}」在管理台保存的收件人，改回配置文件中的名单。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setRevertLane(null)}>
              取消
            </Button>
            <Button
              disabled={!!revertLane && saving[revertLane]}
              onClick={() => {
                const lane = luopan?.lanes.find((item) => item.name === revertLane)
                setRevertLane(null)
                if (lane) void saveLane(lane, null)
              }}
            >
              确认回退
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!batchLane}
        onOpenChange={(open) => {
          if (!open) {
            setBatchLane(null)
            setBatchConfirm(false)
          }
        }}
      >
        <DialogContent className='max-h-[85vh] overflow-y-auto sm:max-w-2xl'>
          <DialogHeader>
            <DialogTitle>批量补发 · {batchLane}</DialogTitle>
            <DialogDescription className='sr-only'>批量补发</DialogDescription>
          </DialogHeader>
          {batchBusy && !batchJobs.length && (
            <Empty>正在逐人查询补发预览…</Empty>
          )}
          {!!batchRows.length && !batchJobs.length && (
            <>
              <GridTable
                headers={['收件人', '日期', '条数', '状态']}
                rows={batchRows.map((row) => [
                  userLabel(data?.users, row.user),
                  row.preview
                    ? `${row.preview.startDate} 至 ${row.preview.endDate}`
                    : '—',
                  row.preview ? row.preview.total : '—',
                  row.error ||
                    (row.preview?.total === 0 ? '没有可补发批次' : '可补发'),
                ])}
              />
              <p className='text-sm text-muted-foreground'>
                可补发 {summarizeBatchPreview(batchRows).ready} 人，无批次{' '}
                {summarizeBatchPreview(batchRows).empty} 人，预览失败{' '}
                {summarizeBatchPreview(batchRows).failed} 人。
              </p>
            </>
          )}
          {!!batchJobs.length && (
            <GridTable
              headers={['收件人', '进度', '结果']}
              rows={batchJobs.map((row) => [
                userLabel(data?.users, row.user),
                row.job
                  ? row.job.status === 'running'
                    ? '补发中'
                    : '已完成'
                  : row.preview?.total === 0
                    ? '跳过'
                    : row.error
                      ? '失败'
                      : '等待中',
                row.error ||
                  (row.job
                    ? `补发 ${row.job.counts.delivered} · 已有 ${row.job.counts.duplicate} · 失败 ${row.job.counts.failed}`
                    : row.preview
                      ? `${row.preview.total} 个批次`
                      : '—'),
              ])}
            />
          )}
          <DialogFooter>
            <Button
              variant='outline'
              onClick={() => {
                setBatchLane(null)
                setBatchConfirm(false)
              }}
            >
              关闭
            </Button>
            {!batchJobs.length && (
              <Button
                disabled={
                  batchBusy || summarizeBatchPreview(batchRows).ready === 0
                }
                onClick={() => setBatchConfirm(true)}
              >
                确认批量补发
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={batchConfirm} onOpenChange={setBatchConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认开始批量补发？</DialogTitle>
            <DialogDescription>
              将按预览结果为 {summarizeBatchPreview(batchRows).ready}{' '}
              位收件人逐人发起补发。已有报告不会重复添加。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setBatchConfirm(false)}>
              取消
            </Button>
            <Button disabled={batchBusy} onClick={() => void runBatch()}>
              开始补发
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
