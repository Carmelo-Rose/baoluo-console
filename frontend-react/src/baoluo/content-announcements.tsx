import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Download, Plus, RefreshCw } from 'lucide-react'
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
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { StatusTag } from '@/components/status-tag'
import { DataPagination } from '@/components/data-pagination'
import { useClientPagination } from '@/hooks/use-client-pagination'
import {
  ANNOUNCEMENT_BASE,
  MEDIA_ACCEPT,
  TAB_LABELS,
  actions,
  approvedCount,
  batchName,
  blankFeature,
  canApprove,
  canExportEdition,
  clone,
  detectMediaKind,
  exportFilename,
  exportHref,
  featureDirty,
  isConflictStatus,
  isForbiddenStatus,
  isStudio,
  isVideoAsset,
  labels,
  mediaUrl,
  modes,
  normalizeFeatureDraft,
  parseAnnouncementTab,
  payload,
  progressLabel,
  readyClips,
  selectedCount,
  slotAccepts,
  stateOf,
  statusTone,
  studioDate,
  tabQueryValue,
  uniquePickIds,
  validateDecision,
  validateFeatureDraft,
  validateMediaFile,
  writeErrorMessage,
  type AnnouncementReport,
  type AnnouncementTab,
  type Asset,
  type Change,
  type Edition,
  type Feature,
  type Receipt,
  type Slot,
  type Verdict,
} from './announcement-logic'
import { AnnouncementPreview } from './announcement-preview'
import { dateTime } from './content-data'
import { ContentHead, Empty, Notice } from './content-ui'
import { ApiError, api, send, setParams, useParams } from './core'

const selectClass =
  'h-9 rounded-md border border-input bg-input-bg px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50'

function errorStatus(cause: unknown) {
  return cause instanceof ApiError ? cause.status : 0
}

function errorDetail(cause: unknown) {
  return cause instanceof Error ? cause.message : '操作失败，请重试'
}

function HistoryPanel({ date }: { date: string }) {
  const [rows, setRows] = useState<Change[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    api<Change[]>(
      ANNOUNCEMENT_BASE + '/' + encodeURIComponent(date) + '/history',
      { signal: controller.signal }
    )
      .then((data) => {
        if (!controller.signal.aborted) {
          setRows(data)
          setError('')
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(writeErrorMessage(errorStatus(cause), errorDetail(cause)))
      })
    return () => controller.abort()
  }, [date])
  if (error) return <Notice error>审核记录读取失败 · {error}</Notice>
  if (!rows) return <Empty>正在读取审核记录…</Empty>
  if (!rows.length) return <Empty>暂无审核记录</Empty>
  return (
    <div className='overflow-x-auto rounded-lg border'>
      <table className='w-full text-left text-sm'>
        <thead>
          <tr className='border-b border-table-head-border bg-surface-sunken text-muted-foreground'>
            {['修订', '时间', '操作人', '功能', '操作', '说明'].map(
              (header) => (
                <th
                  key={header}
                  className='px-3 py-3 font-medium whitespace-nowrap'
                >
                  {header}
                </th>
              )
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.revision} className='border-b last:border-0'>
              <td className='px-3 py-3'>{row.revision}</td>
              <td className='px-3 py-3'>{dateTime(row.at)}</td>
              <td className='px-3 py-3'>{row.actor}</td>
              <td className='px-3 py-3'>{row.feature || '—'}</td>
              <td className='px-3 py-3'>{row.action}</td>
              <td className='px-3 py-3'>{row.comment || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function AnnouncementContent() {
  const params = useParams()
  const tab = parseAnnouncementTab(params.get('tab'))
  const [versions, setVersions] = useState<Edition[]>([])
  const [library, setLibrary] = useState<Asset[]>([])
  const [receipts, setReceipts] = useState<Receipt[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [day, setDay] = useState('')
  const [focus, setFocus] = useState('')
  const [note, setNote] = useState('')
  const [preview, setPreview] = useState(false)
  const [history, setHistory] = useState(false)
  const [target, setTarget] = useState('')
  const [picks, setPicks] = useState<string[]>([])
  const [showPublished, setShowPublished] = useState(false)
  const [query, setQuery] = useState('')
  const [assetFilter, setAssetFilter] = useState<'全部' | '视频' | '图片'>(
    '全部'
  )
  const [dialog, setDialog] = useState('')
  const [newDate, setNewDate] = useState('')
  const [candidate, setCandidate] = useState('')
  const [editing, setEditing] = useState<Feature>(blankFeature())
  const [originalId, setOriginalId] = useState('')
  const [steps, setSteps] = useState('')
  const [paramsText, setParamsText] = useState('{}')
  const [seed, setSeed] = useState('')
  const [pickSlot, setPickSlot] = useState<Slot | null>(null)
  const [uploadSlot, setUploadSlot] = useState<Slot | null>(null)
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [confirm, setConfirm] = useState<{
    title: string
    description: string
    action: () => void
    danger?: boolean
  } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const slotFileRef = useRef<HTMLInputElement>(null)

  const doc = versions.find((item) => item.date === day) || null
  const active = doc?.items.find((item) => item.id === focus) || null
  const releases = versions
    .filter((item) => !isStudio(item))
    .slice()
    .sort((a, b) => b.date.localeCompare(a.date))
  const studios = versions.filter(isStudio)
  const ready = useMemo(
    () => readyClips(versions, receipts),
    [versions, receipts]
  )
  const destination =
    releases.find((item) => item.date === target && !item.archived) || null
  const readonly = !!doc?.archived
  const pendingReview =
    doc?.items.filter(
      (item) => item.selected && !item.decision && item.video && item.poster
    ).length || 0

  const applyReport = useCallback(
    (data: AnnouncementReport, keepDay = true) => {
      setVersions(data.versions)
      setLibrary(data.media)
      setReceipts(data.shipped || [])
      setPicks([])
      const nextReleases = data.versions.filter((item) => !isStudio(item))
      setTarget((current) =>
        nextReleases.some((item) => item.date === current && !item.archived)
          ? current
          : nextReleases.find((item) => !item.archived)?.date || ''
      )
      setDay((current) => {
        const preferred =
          keepDay && data.versions.some((item) => item.date === current)
            ? current
            : data.versions[0]?.date || ''
        const selected = data.versions.find((item) => item.date === preferred)
        setFocus((focusId) =>
          selected?.items.some((item) => item.id === focusId)
            ? focusId
            : selected?.items.find((item) => item.selected && !item.decision)
                ?.id ||
              selected?.items[0]?.id ||
              ''
        )
        return preferred
      })
    },
    []
  )

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const data = await api<AnnouncementReport>(ANNOUNCEMENT_BASE)
      applyReport(data)
      setError('')
      setConflict(false)
    } catch (cause) {
      setError(writeErrorMessage(errorStatus(cause), errorDetail(cause)))
    } finally {
      setLoading(false)
    }
  }, [applyReport])

  useEffect(() => {
    const timer = setTimeout(() => void load(), 0)
    return () => clearTimeout(timer)
  }, [load])

  useEffect(() => {
    const dirty =
      dialog === '编辑演示' || dialog === '新增选题'
        ? featureDirty(editing, JSON.parse(seed || 'null') || blankFeature(), {
            steps,
            originalSteps:
              (JSON.parse(seed || 'null') as Feature | null)?.steps.join(
                '\n'
              ) || '',
            params: paramsText,
            originalParams: JSON.stringify(
              (JSON.parse(seed || 'null') as Feature | null)?.parameters || {},
              null,
              2
            ),
          })
        : false
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dialog, editing, seed, steps, paramsText])

  function changeTab(next: AnnouncementTab) {
    setParams({ tab: tabQueryValue(next) })
    setPreview(false)
    setHistory(false)
  }

  function selectDoc(next: Edition) {
    setDay(next.date)
    setFocus(
      next.items.find((item) => item.selected && !item.decision)?.id ||
        next.items[0]?.id ||
        ''
    )
    setNote('')
    setPreview(false)
    setHistory(false)
  }

  function replace(next: Edition) {
    setVersions((current) =>
      [next, ...current.filter((item) => item.date !== next.date)].sort(
        (a, b) => b.date.localeCompare(a.date)
      )
    )
    setDay(next.date)
    setNote('')
    setFocus((current) =>
      next.items.some((item) => item.id === current)
        ? current
        : next.items[0]?.id || ''
    )
  }

  async function run(task: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await task()
    } catch (cause) {
      const status = errorStatus(cause)
      const message = writeErrorMessage(status, errorDetail(cause))
      setError(message)
      setConflict(isConflictStatus(status))
      toast.error(message)
      if (isForbiddenStatus(status) || isConflictStatus(status)) return
    } finally {
      setBusy(false)
    }
  }

  async function saveEdition(next: Edition) {
    const saved = await send<Edition>(
      'PUT',
      ANNOUNCEMENT_BASE + '/' + encodeURIComponent(next.date),
      payload(next)
    )
    replace(saved)
    return saved
  }

  function updateDoc(change: (draft: Edition) => void) {
    if (!doc) return
    if (doc.archived) {
      toast.warning('已发布版本只读')
      return
    }
    const draft = clone(doc)
    change(draft)
    return run(async () => {
      await saveEdition(draft)
      toast.success('版本已保存')
    })
  }

  function openCreate(kind: '新建版本' | '新建制作批次' | '编辑版本') {
    setCandidate(kind === '编辑版本' ? doc?.candidate || '' : '')
    setNewDate(
      kind === '编辑版本' ? day : new Date().toLocaleDateString('sv-SE')
    )
    setDialog(kind)
  }

  function openEditor(item?: Feature) {
    const next = clone(item || blankFeature())
    setOriginalId(item?.id || '')
    setEditing(next)
    setSteps(next.steps.join('\n'))
    setParamsText(JSON.stringify(next.parameters, null, 2))
    setSeed(JSON.stringify(next))
    setDialog(item ? '编辑演示' : '新增选题')
  }

  function editorDirty() {
    const original =
      (JSON.parse(seed || 'null') as Feature | null) || blankFeature()
    return featureDirty(editing, original, {
      steps,
      originalSteps: original.steps.join('\n'),
      params: paramsText,
      originalParams: JSON.stringify(original.parameters, null, 2),
    })
  }

  function requestCloseEditor() {
    if (busy || uploading) return
    if (editorDirty()) {
      setLeaveOpen(true)
      return
    }
    setDialog('')
  }

  async function uploadFile(file: File) {
    const invalid = validateMediaFile(file)
    if (invalid) throw new Error(invalid)
    return api<Asset>(
      ANNOUNCEMENT_BASE + '/media?name=' + encodeURIComponent(file.name),
      {
        method: 'POST',
        body: file,
        headers: { 'content-type': 'application/octet-stream' },
      }
    )
  }

  async function handleUpload(files: File[], slot?: Slot) {
    if (!files.length || uploading) return
    setUploading(true)
    setError('')
    try {
      for (const file of files) {
        const asset = await uploadFile(file)
        setLibrary((current) => [
          asset,
          ...current.filter((item) => item.hash !== asset.hash),
        ])
        if (slot) {
          const kind = detectMediaKind(file) || asset.ext
          if (!slotAccepts(slot, kind)) throw new Error('请选择正确类型的文件')
          setEditing((current) => ({ ...current, [slot]: asset.hash }))
        }
      }
      toast.success('上传完成')
    } catch (cause) {
      const message = writeErrorMessage(errorStatus(cause), errorDetail(cause))
      setError(message)
      toast.error(message)
    } finally {
      setUploading(false)
    }
  }

  function saveFeature() {
    if (!doc || readonly) return
    const invalid = validateFeatureDraft(editing, {
      originalId,
      existingIds: doc.items.map((item) => item.id),
      paramsText,
    })
    if (invalid) {
      toast.warning(invalid)
      return
    }
    const item = normalizeFeatureDraft(editing, steps, paramsText)
    const draft = clone(doc)
    if (originalId)
      draft.items[draft.items.findIndex((row) => row.id === originalId)] = item
    else draft.items.push(item)
    void run(async () => {
      await saveEdition(draft)
      setFocus(item.id)
      setDialog('')
      toast.success('已保存演示')
    })
  }

  function decide(verdict: Verdict) {
    if (!doc || !active || readonly) return
    const invalid = validateDecision(verdict, note, active)
    if (invalid) {
      toast.warning(invalid)
      return
    }
    if (!active.digest) {
      toast.warning('选题摘要缺失，请刷新后重试')
      return
    }
    const submit = () =>
      run(async () => {
        const saved = await send<Edition>(
          'POST',
          ANNOUNCEMENT_BASE +
            '/' +
            encodeURIComponent(doc.date) +
            '/decisions/' +
            encodeURIComponent(active.id),
          {
            revision: doc.revision,
            digest: active.digest,
            verdict,
            comment: note,
          }
        )
        replace(saved)
        toast.success(labels[verdict] + ' · ' + active.title)
      })
    if (verdict === 'approve') {
      setConfirm({
        title: '采用「' + active.title + '」？',
        description:
          '本次结论仅适用于当前素材、文案和体验入口，不会发布到 DSH。审核通过后仍需单独发布。',
        action: () => void submit(),
      })
      return
    }
    void submit()
  }

  function bindReady() {
    if (!destination || !picks.length) return
    const rows = picks.map((digest) =>
      ready.find((row) => row.digest === digest)
    )
    if (rows.some((row) => !row)) {
      toast.warning('成片状态已更新，请刷新后重选')
      return
    }
    const chosen = rows.filter((row): row is NonNullable<typeof row> => !!row)
    if (!uniquePickIds(chosen.map((row) => row.item.id))) {
      toast.warning('同一功能只能选择一条演示')
      return
    }
    void run(async () => {
      const saved = await send<Edition>(
        'POST',
        ANNOUNCEMENT_BASE +
          '/' +
          encodeURIComponent(destination.date) +
          '/select',
        {
          revision: destination.revision,
          picks: chosen.map((row) => ({
            origin: row.doc.date,
            id: row.item.id,
            digest: row.digest,
          })),
        }
      )
      replace(saved)
      selectDoc(saved)
      setPicks([])
      changeTab('review')
      toast.success('已加入版本，可调整顺序和展示方式')
    })
  }

  function createOrEditVersion() {
    if (dialog === '新建制作批次') {
      if (!candidate.trim()) {
        toast.warning('请填写批次名称或录制提交')
        return
      }
      void run(async () => {
        const saved = await saveEdition({
          date: studioDate(crypto.getRandomValues(new Uint8Array(12))),
          candidate: candidate.trim(),
          revision: 0,
          base: '',
          layout: 'card',
          items: [],
        })
        selectDoc(saved)
        changeTab('review')
        setDialog('')
      })
      return
    }
    if (!newDate || !candidate.trim()) {
      toast.warning('请填写版本日期和候选标识')
      return
    }
    void run(async () => {
      if (dialog === '编辑版本' && doc) {
        await saveEdition({ ...doc, candidate: candidate.trim() })
      } else {
        if (versions.some((item) => item.date === newDate))
          throw new Error('该日期已有公告')
        const saved = await saveEdition({
          date: newDate,
          candidate: candidate.trim(),
          revision: 0,
          base: '',
          layout: 'card',
          items: [],
        })
        selectDoc(saved)
        if (tab === 'ready') setTarget(newDate)
        else changeTab('review')
      }
      setDialog('')
    })
  }

  const assets = library.filter((asset) => {
    const matched = asset.name.toLowerCase().includes(query.toLowerCase())
    if (!matched) return false
    if (assetFilter === '视频') return isVideoAsset(asset)
    if (assetFilter === '图片') return !isVideoAsset(asset)
    return true
  })
  const readyRows = ready.filter((row) => showPublished || !row.dates.length)
  const readyPager = useClientPagination(readyRows, {
    resetKey: String(showPublished),
  })
  const releasePager = useClientPagination(releases, { resetKey: 'versions' })
  const assetPager = useClientPagination(assets, {
    resetKey: `${query}|${assetFilter}`,
  })

  return (
    <>
      <ContentHead
        title='版本公告'
        refresh={() => void load()}
        loading={loading || busy}
      />
      <div className='mb-4 flex flex-wrap items-center justify-between gap-3'>
        <div className='flex flex-wrap gap-1 border-b'>
          {(Object.keys(TAB_LABELS) as AnnouncementTab[]).map((key) => (
            <button
              key={key}
              type='button'
              className={
                'border-b-2 px-3 py-2 text-sm ' +
                (tab === key
                  ? 'border-primary font-semibold text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground')
              }
              onClick={() => changeTab(key)}
            >
              {TAB_LABELS[key]}
            </button>
          ))}
        </div>
        <div className='flex flex-wrap gap-2'>
          {tab === 'studio' ? (
            <Button onClick={() => openCreate('新建制作批次')}>
              <Plus /> 新建制作批次
            </Button>
          ) : (
            <Button onClick={() => openCreate('新建版本')}>
              <Plus /> 新建版本
            </Button>
          )}
        </div>
      </div>
      {error && (
        <Notice error>
          {error}
          {conflict && (
            <Button
              className='ms-3'
              size='sm'
              variant='outline'
              onClick={() => void load()}
            >
              <RefreshCw /> 刷新后重试
            </Button>
          )}
        </Notice>
      )}
      {loading && <Empty>正在读取版本公告…</Empty>}
      {!loading && tab === 'studio' && (
        <section className='rounded-xl border bg-card p-5'>
          <div className='mb-3 flex flex-wrap items-center justify-between gap-3'>
            <h2 className='text-base font-semibold'>提前制作</h2>
            <Button variant='outline' onClick={() => changeTab('ready')}>
              待发布 · {ready.filter((row) => !row.dates.length).length}
            </Button>
          </div>
          {studios.length ? (
            <div className='overflow-x-auto'>
              <table className='w-full text-left text-sm'>
                <thead>
                  <tr className='border-b border-table-head-border bg-surface-sunken text-muted-foreground'>
                    {[
                      '制作批次 / 录制提交',
                      '进度',
                      '已选',
                      '已就绪',
                      '更新时间',
                      '操作',
                    ].map((header) => (
                      <th key={header} className='px-3 py-3 font-medium'>
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {studios.map((item) => (
                    <tr key={item.date} className='border-b last:border-0'>
                      <td className='px-3 py-3' title={item.candidate}>
                        {item.candidate.slice(0, 24)}
                      </td>
                      <td className='px-3 py-3'>{progressLabel(item)}</td>
                      <td className='px-3 py-3'>{selectedCount(item)}</td>
                      <td className='px-3 py-3'>{approvedCount(item)}</td>
                      <td className='px-3 py-3'>{dateTime(item.updated)}</td>
                      <td className='px-3 py-3'>
                        <Button
                          size='sm'
                          variant='ghost'
                          onClick={() => {
                            selectDoc(item)
                            changeTab('review')
                          }}
                        >
                          选题与审核
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>从新建制作批次开始，或让 Agent 提交选题</Empty>
          )}
        </section>
      )}
      {!loading && tab === 'ready' && (
        <section className='rounded-xl border bg-card p-5'>
          <div className='mb-3 flex flex-wrap items-center justify-between gap-3'>
            <h2 className='text-base font-semibold'>已审核演示</h2>
            <label className='flex items-center gap-2 text-sm'>
              <Checkbox
                checked={showPublished}
                onCheckedChange={(value) => {
                  setShowPublished(value === true)
                  setPicks([])
                }}
              />
              包含已发布
            </label>
          </div>
          <p className='mb-4 text-sm text-muted-foreground'>
            加入版本后仍需单独发布
          </p>
          <div className='mb-4 flex flex-wrap gap-2'>
            <select
              className={selectClass}
              value={target}
              onChange={(event) => {
                setTarget(event.target.value)
                setPicks([])
              }}
            >
              <option value=''>选择发布版本</option>
              {releases
                .filter((item) => !item.archived)
                .map((item) => (
                  <option key={item.date} value={item.date}>
                    {item.date}
                  </option>
                ))}
            </select>
            <Button variant='outline' onClick={() => openCreate('新建版本')}>
              新建版本
            </Button>
            <Button
              disabled={!destination || !picks.length || busy}
              onClick={bindReady}
            >
              加入版本（{picks.length}）
            </Button>
          </div>
          <div className='grid gap-3 sm:grid-cols-2 xl:grid-cols-3'>
            {readyPager.pageRows.map((row) => {
                const blocked = !!destination?.items.some(
                  (item) => item.id === row.item.id
                )
                return (
                  <article key={row.digest} className='rounded-xl bg-surface-sunken p-3'>
                    {row.item.poster && (
                      <img
                        src={mediaUrl(row.item.poster)}
                        alt='演示封面'
                        className='mb-3 h-36 w-full rounded-md bg-muted object-contain'
                      />
                    )}
                    <label className='flex items-center gap-2 text-sm font-medium'>
                      <Checkbox
                        checked={picks.includes(row.digest)}
                        disabled={blocked}
                        onCheckedChange={(value) =>
                          setPicks((current) =>
                            value === true
                              ? [...current, row.digest]
                              : current.filter(
                                  (digest) => digest !== row.digest
                                )
                          )
                        }
                      />
                      {row.item.title}
                    </label>
                    <p className='mt-2 text-xs text-muted-foreground'>
                      {row.dates.length
                        ? '已发布 · ' + row.dates.join('、')
                        : '已就绪'}{' '}
                      · {batchName(row.doc)}
                    </p>
                    <Button
                      className='mt-2'
                      size='sm'
                      variant='outline'
                      onClick={() => {
                        selectDoc(row.doc)
                        setFocus(row.item.id)
                        changeTab('review')
                      }}
                    >
                      查看成片
                    </Button>
                  </article>
                )
              })}
          </div>
          {!readyRows.length && <Empty>暂无待发布的演示</Empty>}
          <div className='mt-4'>
            <DataPagination
              total={readyPager.total}
              page={readyPager.page}
              pageSize={readyPager.pageSize}
              onPageChange={readyPager.setPage}
              onPageSizeChange={readyPager.setPageSize}
            />
          </div>
        </section>
      )}
      {!loading && tab === 'versions' && (
        <section className='rounded-xl border bg-card p-5'>
          <div className='mb-3 flex items-center justify-between'>
            <h2 className='text-base font-semibold'>公告版本</h2>
            <span className='text-sm text-muted-foreground'>
              共 {releases.length} 个版本
            </span>
          </div>
          {releases.length ? (
            <div className='overflow-x-auto'>
              <table className='w-full text-left text-sm'>
                <thead>
                  <tr className='border-b border-table-head-border bg-surface-sunken text-muted-foreground'>
                    {[
                      '版本日期',
                      '候选版本',
                      '展示方式',
                      '已选演示',
                      '采用进度',
                      '状态',
                      '最近更新',
                      '操作',
                    ].map((header) => (
                      <th key={header} className='px-3 py-3 font-medium'>
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {releasePager.pageRows.map((item) => (
                    <tr key={item.date} className='border-b last:border-0'>
                      <td className='px-3 py-3 font-semibold'>{item.date}</td>
                      <td className='px-3 py-3' title={item.candidate}>
                        {item.candidate.slice(0, 18)}
                      </td>
                      <td className='px-3 py-3'>
                        {item.layout === 'card' ? '左下角卡片' : '居中弹窗'}
                      </td>
                      <td className='px-3 py-3'>
                        {selectedCount(item)} / {item.items.length}
                      </td>
                      <td className='px-3 py-3'>
                        {approvedCount(item)} / {selectedCount(item)}
                      </td>
                      <td className='px-3 py-3'>
                        <StatusTag
                          tone={
                            item.archived
                              ? 'muted'
                              : progressLabel(item) === '已审核'
                                ? 'success'
                                : progressLabel(item) === '待返工'
                                  ? 'warning'
                                  : 'muted'
                          }
                        >
                          {item.archived ? '已发布' : progressLabel(item)}
                        </StatusTag>
                      </td>
                      <td className='px-3 py-3'>{dateTime(item.updated)}</td>
                      <td className='px-3 py-3'>
                        <div className='flex flex-wrap gap-1'>
                          {!item.archived && (
                            <Button
                              size='sm'
                              variant='ghost'
                              onClick={() => {
                                setTarget(item.date)
                                setPicks([])
                                changeTab('ready')
                              }}
                            >
                              选成片
                            </Button>
                          )}
                          <Button
                            size='sm'
                            variant='ghost'
                            onClick={() => {
                              selectDoc(item)
                              changeTab('review')
                            }}
                          >
                            {item.archived ? '已发布 · 查看' : '进入审核'}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>需要随版本发布演示时再新建版本</Empty>
          )}
          {releases.length ? (
            <div className='mt-4'>
              <DataPagination
                total={releasePager.total}
                page={releasePager.page}
                pageSize={releasePager.pageSize}
                onPageChange={releasePager.setPage}
                onPageSizeChange={releasePager.setPageSize}
              />
            </div>
          ) : null}
        </section>
      )}
      {!loading && tab === 'review' && (
        <>
          {!doc ? (
            <Empty>请先新建版本</Empty>
          ) : (
            <>
              <div className='mb-4 flex flex-wrap items-center justify-between gap-3'>
                <div className='flex flex-wrap items-center gap-2'>
                  <select
                    className={selectClass}
                    value={day}
                    onChange={(event) => {
                      const next = versions.find(
                        (item) => item.date === event.target.value
                      )
                      if (next) selectDoc(next)
                    }}
                  >
                    {versions.map((item) => (
                      <option key={item.date} value={item.date}>
                        {batchName(item)}
                      </option>
                    ))}
                  </select>
                  {!isStudio(doc) && (
                    <>
                      <Button
                        variant='outline'
                        disabled={readonly || busy}
                        onClick={() => openCreate('编辑版本')}
                      >
                        {doc.candidate.split(' · ')[0].slice(0, 14)}
                      </Button>
                      <select
                        className={selectClass}
                        disabled={readonly || busy}
                        value={doc.layout}
                        onChange={(event) =>
                          updateDoc((draft) => {
                            draft.layout =
                              event.target.value === 'dialog'
                                ? 'dialog'
                                : 'card'
                          })
                        }
                      >
                        <option value='card'>左下角卡片</option>
                        <option value='dialog'>居中弹窗</option>
                      </select>
                    </>
                  )}
                </div>
                <div className='flex flex-wrap gap-2'>
                  <Button
                    variant='outline'
                    onClick={() => setHistory((value) => !value)}
                  >
                    审核记录 #{doc.revision}
                  </Button>
                  <Button
                    variant='outline'
                    onClick={() => {
                      setPreview((value) => !value)
                      setHistory(false)
                    }}
                  >
                    {preview ? '返回审核' : '三栏预览'}
                  </Button>
                  {canExportEdition(doc) ? (
                    <Button asChild>
                      <a
                        href={exportHref(doc.date, doc.revision)}
                        download={exportFilename(doc.date, doc.revision)}
                      >
                        <Download /> 导出已采用 ({approvedCount(doc)})
                      </a>
                    </Button>
                  ) : (
                    <Button
                      variant='outline'
                      onClick={() => changeTab('ready')}
                    >
                      查看待发布
                    </Button>
                  )}
                </div>
              </div>
              {isStudio(doc) ? (
                <p className='mb-3 text-sm text-muted-foreground'>
                  制作批次 · {doc.candidate}
                </p>
              ) : readonly ? (
                <Notice>已发布 · 只读归档</Notice>
              ) : active?.decision?.reviewedOn &&
                active.decision.reviewedOn !== doc.candidate ? (
                <Notice>
                  录制基准与本版不同。发版前 Agent
                  会核对相关代码，必要时请在本版重新确认采用。
                </Notice>
              ) : null}
              {history ? (
                <HistoryPanel date={doc.date} />
              ) : preview ? (
                <section className='rounded-xl border bg-card p-5'>
                  <AnnouncementPreview doc={doc} library={library} />
                </section>
              ) : (
                <div className='grid items-start gap-4 lg:grid-cols-[minmax(260px,320px)_minmax(0,1fr)]'>
                  <aside className='rounded-xl border bg-card p-4'>
                    <div className='mb-3 flex items-center justify-between gap-2'>
                      <h2 className='text-sm font-semibold'>选题与顺序</h2>
                      {!readonly && (
                        <Button
                          size='sm'
                          variant='ghost'
                          onClick={() => openEditor()}
                        >
                          <Plus /> 新增
                        </Button>
                      )}
                    </div>
                    {!isStudio(doc) && !readonly && (
                      <Button
                        className='mb-3 w-full'
                        variant='outline'
                        onClick={() => {
                          setTarget(doc.date)
                          setPicks([])
                          changeTab('ready')
                        }}
                      >
                        从待发布列表选择
                      </Button>
                    )}
                    <div className='mb-2 flex items-center justify-between text-xs text-muted-foreground'>
                      <span>
                        已选 {selectedCount(doc)} 项 · 待审 {pendingReview} 项
                      </span>
                      {!readonly && (
                        <Button
                          size='sm'
                          variant='ghost'
                          disabled={busy}
                          onClick={() =>
                            updateDoc((draft) => {
                              const all = draft.items.every(
                                (item) => item.selected
                              )
                              draft.items.forEach((item) => {
                                item.selected = !all
                              })
                            })
                          }
                        >
                          {selectedCount(doc) === doc.items.length
                            ? '取消全选'
                            : '全选'}
                        </Button>
                      )}
                    </div>
                    <div className='space-y-1'>
                      {doc.items.map((item, index) => (
                        <div
                          key={item.id}
                          className={
                            'flex items-start gap-2 rounded-lg border px-2 py-2 ' +
                            (item.id === focus
                              ? 'border-primary bg-primary/5'
                              : 'border-transparent hover:bg-muted/50')
                          }
                        >
                          <Checkbox
                            className='mt-1'
                            disabled={readonly || busy}
                            checked={item.selected}
                            aria-label={'选中' + item.title}
                            onCheckedChange={(value) =>
                              updateDoc((draft) => {
                                draft.items[index].selected = value === true
                              })
                            }
                          />
                          <button
                            type='button'
                            className='min-w-0 flex-1 text-left'
                            onClick={() => {
                              setFocus(item.id)
                              setNote('')
                            }}
                          >
                            <b className='block truncate'>{item.title}</b>
                            <span className='mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground'>
                              <StatusTag tone={statusTone(item)}>
                                {stateOf(item)}
                              </StatusTag>
                              {modes[item.mode]}
                            </span>
                          </button>
                          <div className='flex flex-col'>
                            <button
                              type='button'
                              aria-label='上移'
                              disabled={readonly || busy || !index}
                              className='disabled:opacity-30'
                              onClick={() =>
                                updateDoc((draft) => {
                                  const [row] = draft.items.splice(index, 1)
                                  draft.items.splice(index - 1, 0, row)
                                })
                              }
                            >
                              <ChevronUp className='size-4' />
                            </button>
                            <button
                              type='button'
                              aria-label='下移'
                              disabled={
                                readonly ||
                                busy ||
                                index === doc.items.length - 1
                              }
                              className='disabled:opacity-30'
                              onClick={() =>
                                updateDoc((draft) => {
                                  const [row] = draft.items.splice(index, 1)
                                  draft.items.splice(index + 1, 0, row)
                                })
                              }
                            >
                              <ChevronDown className='size-4' />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                    {!doc.items.length && <Empty>等待添加演示选题</Empty>}
                  </aside>
                  <section className='rounded-xl border bg-card p-5'>
                    {active ? (
                      <>
                        <div className='mb-3 flex flex-wrap items-start justify-between gap-3'>
                          <div className='flex flex-wrap items-center gap-2'>
                            <h2 className='text-lg font-semibold'>
                              {active.title}
                            </h2>
                            <StatusTag tone={statusTone(active)}>
                              {stateOf(active)}
                            </StatusTag>
                          </div>
                          {!readonly && (
                            <div className='flex flex-wrap gap-2'>
                              {!isStudio(doc) && (
                                <Button
                                  variant='outline'
                                  disabled={busy}
                                  onClick={() =>
                                    setConfirm({
                                      title:
                                        '从本版移出「' + active.title + '」？',
                                      description:
                                        '制作批次、素材和审核历史会保留。',
                                      danger: true,
                                      action: () =>
                                        void run(async () => {
                                          const saved = await saveEdition({
                                            ...doc,
                                            items: doc.items.filter(
                                              (item) => item.id !== active.id
                                            ),
                                          })
                                          selectDoc(saved)
                                        }),
                                    })
                                  }
                                >
                                  移出本版
                                </Button>
                              )}
                              <Button
                                variant='outline'
                                onClick={() => openEditor(active)}
                              >
                                编辑演示
                              </Button>
                            </div>
                          )}
                        </div>
                        <p className='text-sm text-muted-foreground'>
                          {active.summary || active.reason || '暂无说明'}
                        </p>
                        <div className='mt-4 grid gap-4 md:grid-cols-[minmax(0,1fr)_180px]'>
                          <div className='grid aspect-video place-items-center overflow-hidden rounded-lg border bg-muted'>
                            {active.video ? (
                              library.some(
                                (asset) =>
                                  asset.hash === active.video &&
                                  asset.ext === 'gif'
                              ) ? (
                                <img
                                  src={mediaUrl(active.video)}
                                  alt='演示动图'
                                  className='max-h-full max-w-full object-contain'
                                />
                              ) : (
                                <video
                                  key={active.video}
                                  className='h-full w-full object-contain'
                                  src={mediaUrl(active.video)}
                                  poster={
                                    active.poster
                                      ? mediaUrl(active.poster)
                                      : undefined
                                  }
                                  controls
                                  muted
                                  loop
                                  playsInline
                                />
                              )
                            ) : (
                              <Empty>待制作 · 可通过编辑演示上传成片</Empty>
                            )}
                          </div>
                          <div className='space-y-3 text-sm'>
                            <div>
                              <div className='mb-1 text-xs text-muted-foreground'>
                                公告封面
                              </div>
                              {active.poster ? (
                                <img
                                  src={mediaUrl(active.poster)}
                                  alt='公告封面'
                                  className='aspect-video w-full rounded-md border object-contain'
                                />
                              ) : (
                                <div className='grid aspect-video place-items-center rounded-md border bg-muted text-xs text-muted-foreground'>
                                  尚未选择封面
                                </div>
                              )}
                            </div>
                            <div>
                              <div className='text-xs text-muted-foreground'>
                                体验入口
                              </div>
                              <b>{actions[active.action]}</b>
                              {active.templateId && (
                                <p className='text-xs'>{active.templateId}</p>
                              )}
                            </div>
                            <div>
                              <div className='text-xs text-muted-foreground'>
                                制作方式
                              </div>
                              <b>{modes[active.mode]}</b>
                              {active.estimate && (
                                <p className='text-xs text-muted-foreground'>
                                  {active.estimate}
                                </p>
                              )}
                            </div>
                          </div>
                        </div>
                        <details className='mt-4 border-t pt-3 text-sm'>
                          <summary className='cursor-pointer font-medium'>
                            推荐理由与演示步骤
                          </summary>
                          <p className='mt-2'>{active.reason || '—'}</p>
                          {active.access && (
                            <p className='text-muted-foreground'>
                              适用范围 · {active.access}
                            </p>
                          )}
                          <ol className='mt-2 list-decimal ps-5'>
                            {active.steps.map((step) => (
                              <li key={step}>{step}</li>
                            ))}
                          </ol>
                        </details>
                        {active.decision && (
                          <p className='mt-4 rounded-md bg-muted/60 px-3 py-2 text-sm'>
                            {labels[active.decision.verdict]} ·{' '}
                            {active.decision.actor} ·{' '}
                            {dateTime(active.decision.at)}
                            {active.decision.comment
                              ? ' · ' + active.decision.comment
                              : ''}
                          </p>
                        )}
                        {readonly ? (
                          <p className='mt-4 text-sm text-muted-foreground'>
                            已归档
                          </p>
                        ) : active.selected ? (
                          <div className='mt-4 space-y-3'>
                            <Textarea
                              value={note}
                              maxLength={2000}
                              placeholder='审核意见，返工时必填。Agent 将读取这里的修改要求。'
                              onChange={(event) => setNote(event.target.value)}
                            />
                            <div className='flex flex-wrap items-center justify-between gap-3'>
                              <span className='text-sm text-muted-foreground'>
                                审核通过后仍需单独发布
                              </span>
                              <div className='flex flex-wrap gap-2'>
                                <Button
                                  variant='outline'
                                  disabled={busy}
                                  onClick={() => decide('skip')}
                                >
                                  跳过
                                </Button>
                                <Button
                                  variant='outline'
                                  disabled={busy}
                                  onClick={() => decide('rework')}
                                >
                                  返工
                                </Button>
                                <Button
                                  disabled={busy || !canApprove(active)}
                                  onClick={() => decide('approve')}
                                >
                                  采用
                                </Button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <Button
                            className='mt-4'
                            disabled={busy}
                            onClick={() =>
                              updateDoc((draft) => {
                                const index = draft.items.findIndex(
                                  (item) => item.id === active.id
                                )
                                if (index >= 0)
                                  draft.items[index].selected = true
                              })
                            }
                          >
                            {isStudio(doc) ? '选入制作队列' : '选入本版'}
                          </Button>
                        )}
                      </>
                    ) : (
                      <Empty>请添加或选择演示</Empty>
                    )}
                  </section>
                </div>
              )}
            </>
          )}
        </>
      )}
      {!loading && tab === 'media' && (
        <section className='rounded-xl border bg-card p-5'>
          <div className='mb-3 flex flex-wrap items-center justify-between gap-3'>
            <div className='flex flex-wrap gap-2'>
              <Input
                className='w-56'
                value={query}
                placeholder='搜索文件名'
                onChange={(event) => setQuery(event.target.value)}
              />
              <select
                className={selectClass}
                value={assetFilter}
                onChange={(event) =>
                  setAssetFilter(event.target.value as typeof assetFilter)
                }
              >
                {(['全部', '视频', '图片'] as const).map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </div>
            <Button
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
            >
              {uploading ? '正在上传…' : '上传素材'}
            </Button>
            <input
              ref={fileRef}
              hidden
              multiple
              type='file'
              accept={MEDIA_ACCEPT}
              disabled={uploading}
              onChange={(event) => {
                const files = Array.from(event.target.files || [])
                event.target.value = ''
                void handleUpload(files)
              }}
            />
          </div>
          <p className='mb-4 text-sm text-muted-foreground'>
            MP4/WebM/GIF/JPEG/PNG/WebP · 视频 ≤100 MB · 图片 ≤12 MB
          </p>
          <div className='grid gap-3 sm:grid-cols-2 xl:grid-cols-4'>
            {assetPager.pageRows.map((asset) => (
              <article key={asset.hash} className='rounded-xl bg-surface-sunken p-3'>
                {isVideoAsset(asset) && asset.ext !== 'gif' ? (
                  <video
                    className='mb-2 h-36 w-full rounded-md bg-muted object-contain'
                    src={mediaUrl(asset.hash) + '#t=0.1'}
                    muted
                    preload='metadata'
                  />
                ) : (
                  <img
                    className='mb-2 h-36 w-full rounded-md bg-muted object-contain'
                    src={mediaUrl(asset.hash)}
                    alt={asset.name}
                  />
                )}
                <b className='block truncate text-sm'>{asset.name}</b>
                <p className='text-xs text-muted-foreground'>
                  {asset.ext.toUpperCase()} ·{' '}
                  {(asset.size / 1048576).toFixed(2)} MB
                </p>
              </article>
            ))}
          </div>
          {!assets.length && <Empty>没有匹配的素材</Empty>}
          <div className='mt-4'>
            <DataPagination
              total={assetPager.total}
              page={assetPager.page}
              pageSize={assetPager.pageSize}
              onPageChange={assetPager.setPage}
              onPageSizeChange={assetPager.setPageSize}
            />
          </div>
        </section>
      )}

      <Dialog
        open={dialog === '新建制作批次'}
        onOpenChange={(open) => !open && !busy && setDialog('')}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建制作批次</DialogTitle>
            <DialogDescription>填提交 SHA 或批次名称</DialogDescription>
          </DialogHeader>
          <Input
            value={candidate}
            maxLength={120}
            placeholder='例如 商品套图 · 冬季模板'
            onChange={(event) => setCandidate(event.target.value)}
          />
          <DialogFooter>
            <Button
              variant='outline'
              disabled={busy}
              onClick={() => setDialog('')}
            >
              取消
            </Button>
            <Button disabled={busy} onClick={createOrEditVersion}>
              {busy ? '保存中' : '开始选题'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={dialog === '新建版本' || dialog === '编辑版本'}
        onOpenChange={(open) => !open && !busy && setDialog('')}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{dialog}</DialogTitle>
            <DialogDescription>用完整提交 SHA</DialogDescription>
          </DialogHeader>
          <div className='grid gap-3'>
            <Label>
              版本日期
              <Input
                type='date'
                value={newDate}
                disabled={dialog === '编辑版本'}
                onChange={(event) => setNewDate(event.target.value)}
              />
            </Label>
            <Label>
              候选版本
              <Input
                value={candidate}
                placeholder='发布候选提交 SHA 或版本标识'
                onChange={(event) => setCandidate(event.target.value)}
              />
            </Label>
          </div>
          <DialogFooter>
            <Button
              variant='outline'
              disabled={busy}
              onClick={() => setDialog('')}
            >
              取消
            </Button>
            <Button disabled={busy} onClick={createOrEditVersion}>
              {busy ? '保存中' : '保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={dialog === '编辑演示' || dialog === '新增选题'}
        onOpenChange={(open) => {
          if (!open) requestCloseEditor()
        }}
      >
        <DialogContent className='max-h-[85vh] overflow-y-auto sm:max-w-3xl'>
          <DialogHeader>
            <DialogTitle>{dialog}</DialogTitle>
            <DialogDescription>改动后需重新审核</DialogDescription>
          </DialogHeader>
          <div className='grid gap-3 sm:grid-cols-2'>
            <Label>
              功能 ID
              <Input
                value={editing.id}
                disabled={!!originalId}
                placeholder='小写英文、数字和连字符'
                onChange={(event) =>
                  setEditing((current) => ({
                    ...current,
                    id: event.target.value,
                  }))
                }
              />
            </Label>
            <Label>
              标题
              <Input
                value={editing.title}
                maxLength={120}
                onChange={(event) =>
                  setEditing((current) => ({
                    ...current,
                    title: event.target.value,
                  }))
                }
              />
            </Label>
            <Label className='sm:col-span-2'>
              公告简介
              <Textarea
                value={editing.summary}
                maxLength={500}
                onChange={(event) =>
                  setEditing((current) => ({
                    ...current,
                    summary: event.target.value,
                  }))
                }
              />
            </Label>
            <Label>
              制作方式
              <select
                className={selectClass + ' w-full'}
                value={editing.mode}
                onChange={(event) =>
                  setEditing((current) => ({
                    ...current,
                    mode: event.target.value as Feature['mode'],
                  }))
                }
              >
                {Object.entries(modes).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </Label>
            <Label>
              体验入口
              <select
                className={selectClass + ' w-full'}
                value={editing.action}
                onChange={(event) =>
                  setEditing((current) => ({
                    ...current,
                    action: event.target.value as Feature['action'],
                  }))
                }
              >
                {Object.entries(actions).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </Label>
            {['template', 'example'].includes(editing.action) && (
              <Label>
                模板 ID
                <Input
                  value={editing.templateId}
                  onChange={(event) =>
                    setEditing((current) => ({
                      ...current,
                      templateId: event.target.value,
                    }))
                  }
                />
              </Label>
            )}
            {editing.action === 'example' && (
              <Label className='sm:col-span-2'>
                示例参数（JSON）
                <Textarea
                  value={paramsText}
                  onChange={(event) => setParamsText(event.target.value)}
                />
              </Label>
            )}
            {(editing.action === 'example'
              ? (['video', 'poster', 'sample'] as Slot[])
              : (['video', 'poster'] as Slot[])
            ).map((slot) => (
              <div key={slot} className='rounded-lg border p-3'>
                <b className='text-sm'>
                  {slot === 'video'
                    ? '演示视频'
                    : slot === 'poster'
                      ? '封面'
                      : '示例图'}
                </b>
                {editing[slot] && (
                  <div className='mt-2'>
                    {slot === 'video' &&
                    !library.some(
                      (asset) =>
                        asset.hash === editing[slot] && asset.ext === 'gif'
                    ) ? (
                      <video
                        className='h-24 w-full object-contain'
                        src={mediaUrl(editing[slot])}
                        controls
                        muted
                      />
                    ) : (
                      <img
                        className='h-24 w-full object-contain'
                        src={mediaUrl(editing[slot])}
                        alt={slot}
                      />
                    )}
                  </div>
                )}
                <div className='mt-2 flex flex-wrap gap-2'>
                  <Button
                    size='sm'
                    variant='outline'
                    disabled={uploading}
                    onClick={() => {
                      setUploadSlot(slot)
                      slotFileRef.current?.click()
                    }}
                  >
                    {uploading ? '上传中…' : '上传'}
                  </Button>
                  <Button
                    size='sm'
                    variant='outline'
                    onClick={() => setPickSlot(slot)}
                  >
                    素材库
                  </Button>
                  {editing[slot] && (
                    <Button
                      size='sm'
                      variant='ghost'
                      onClick={() =>
                        setEditing((current) => ({ ...current, [slot]: null }))
                      }
                    >
                      移除
                    </Button>
                  )}
                </div>
              </div>
            ))}
            <input
              ref={slotFileRef}
              hidden
              type='file'
              accept={
                uploadSlot === 'video'
                  ? 'video/mp4,video/webm,image/gif'
                  : 'image/jpeg,image/png,image/webp'
              }
              disabled={uploading}
              onChange={(event) => {
                const files = Array.from(event.target.files || [])
                event.target.value = ''
                if (uploadSlot) void handleUpload(files, uploadSlot)
              }}
            />
            <details className='sm:col-span-2'>
              <summary className='cursor-pointer text-sm font-medium'>
                推荐信息、操作步骤及英文文案
              </summary>
              <div className='mt-3 grid gap-3 sm:grid-cols-2'>
                <Label>
                  推荐理由
                  <Textarea
                    value={editing.reason}
                    onChange={(event) =>
                      setEditing((current) => ({
                        ...current,
                        reason: event.target.value,
                      }))
                    }
                  />
                </Label>
                <Label>
                  演示步骤（每行一步）
                  <Textarea
                    value={steps}
                    onChange={(event) => setSteps(event.target.value)}
                  />
                </Label>
                <Label>
                  开放范围及依据
                  <Input
                    value={editing.access}
                    onChange={(event) =>
                      setEditing((current) => ({
                        ...current,
                        access: event.target.value,
                      }))
                    }
                  />
                </Label>
                <Label>
                  预计用时
                  <Input
                    value={editing.estimate}
                    onChange={(event) =>
                      setEditing((current) => ({
                        ...current,
                        estimate: event.target.value,
                      }))
                    }
                  />
                </Label>
                <Label>
                  英文标题
                  <Input
                    value={editing.titleEn}
                    onChange={(event) =>
                      setEditing((current) => ({
                        ...current,
                        titleEn: event.target.value,
                      }))
                    }
                  />
                </Label>
                <Label>
                  英文简介
                  <Textarea
                    value={editing.summaryEn}
                    onChange={(event) =>
                      setEditing((current) => ({
                        ...current,
                        summaryEn: event.target.value,
                      }))
                    }
                  />
                </Label>
              </div>
            </details>
          </div>
          <label className='flex items-center gap-2 text-sm'>
            <Checkbox
              checked={editing.selected}
              onCheckedChange={(value) =>
                setEditing((current) => ({
                  ...current,
                  selected: value === true,
                }))
              }
            />
            选入本版
          </label>
          <DialogFooter>
            <Button variant='outline' onClick={requestCloseEditor}>
              取消
            </Button>
            <Button disabled={busy || uploading} onClick={saveFeature}>
              {busy ? '保存中' : '保存演示'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!pickSlot && dialog !== ''}
        onOpenChange={(open) => !open && setPickSlot(null)}
      >
        <DialogContent className='max-h-[85vh] overflow-y-auto sm:max-w-3xl'>
          <DialogHeader>
            <DialogTitle>从素材库选择</DialogTitle>
            <DialogDescription className='sr-only'>
              从素材库选择
            </DialogDescription>
          </DialogHeader>
          <div className='grid gap-3 sm:grid-cols-3'>
            {library
              .filter((asset) =>
                pickSlot === 'video'
                  ? isVideoAsset(asset)
                  : !isVideoAsset(asset)
              )
              .map((asset) => (
                <button
                  key={asset.hash}
                  type='button'
                  className='rounded-lg border p-2 text-left'
                  onClick={() => {
                    if (!pickSlot) return
                    setEditing((current) => ({
                      ...current,
                      [pickSlot]: asset.hash,
                    }))
                    setPickSlot(null)
                  }}
                >
                  {isVideoAsset(asset) && asset.ext !== 'gif' ? (
                    <video
                      className='h-24 w-full object-contain'
                      src={mediaUrl(asset.hash) + '#t=0.1'}
                      muted
                    />
                  ) : (
                    <img
                      className='h-24 w-full object-contain'
                      src={mediaUrl(asset.hash)}
                      alt={asset.name}
                    />
                  )}
                  <b className='mt-2 block truncate text-sm'>{asset.name}</b>
                </button>
              ))}
          </div>
          {!library.some((asset) =>
            pickSlot === 'video' ? isVideoAsset(asset) : !isVideoAsset(asset)
          ) && <Empty>没有可用素材，请先上传</Empty>}
        </DialogContent>
      </Dialog>

      <Dialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>离开未保存的修改？</DialogTitle>
            <DialogDescription>
              当前演示尚未保存。离开后这些修改会丢失。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setLeaveOpen(false)}>
              继续编辑
            </Button>
            <Button
              onClick={() => {
                setLeaveOpen(false)
                setDialog('')
              }}
            >
              放弃修改
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!confirm}
        onOpenChange={(open) => !open && setConfirm(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirm?.title}</DialogTitle>
            <DialogDescription>{confirm?.description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setConfirm(null)}>
              取消
            </Button>
            <Button
              variant={confirm?.danger ? 'destructive' : 'default'}
              disabled={busy}
              onClick={() => {
                const action = confirm?.action
                setConfirm(null)
                action?.()
              }}
            >
              确认
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
