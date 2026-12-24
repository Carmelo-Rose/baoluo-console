import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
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
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { StatusTag } from '@/components/status-tag'
import type {
  FeedbackItem,
  FeedbackReport,
  FeedbackStatus,
  FeedbackTally,
} from '../../../frontend/src/types'
import {
  FEEDBACK_CATEGORIES as categories,
  FEEDBACK_STATUSES,
  categoryLabel as category,
  feedbackImageSource,
  verdictLabel as verdict,
} from '../../../frontend/src/feedback'
import { ApiError, api, send } from './core'
import { dateTime, useRead } from './content-data'
import {
  ContentHead,
  DetailBlock,
  Empty,
  GridTable,
  Notice,
} from './content-ui'
import {
  FEEDBACK_FILTER_DELAY_MS,
  FEEDBACK_PAGE_SIZES,
  buildFeedbackQuery,
  download,
  emptyFeedbackFilters,
  feedbackExportPayload,
  nextFeedbackKey,
  parseTags,
  pendingFilterActive,
  tallyRate,
  tallyTotal,
  togglePendingStatus,
  triageDirty,
  type FeedbackFilters,
} from './content-feedback-logic'

const statuses = Object.fromEntries(
  FEEDBACK_STATUSES.map(({ value, label }) => [value, label])
)
const selectClass = 'h-9 rounded-md border bg-background px-3 text-sm'

function statusTone(status: FeedbackStatus) {
  if (status === 'new') return 'warning' as const
  if (status === 'resolved') return 'success' as const
  if (status === 'ignored') return 'muted' as const
  return 'muted' as const
}

function TriageEditor({
  item,
  saving,
  error,
  status,
  tags,
  remark,
  onStatus,
  onTags,
  onRemark,
  onSave,
}: {
  item: FeedbackItem
  saving: boolean
  error: string
  status: FeedbackStatus
  tags: string
  remark: string
  onStatus: (value: FeedbackStatus) => void
  onTags: (value: string) => void
  onRemark: (value: string) => void
  onSave: (goNext: boolean) => void
}) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        onSave(false)
      }}
      className='mt-5 grid gap-3'
    >
      <h3 className='text-sm font-semibold'>处理反馈</h3>
      <label className='grid gap-1 text-sm'>
        处理状态
        <select
          value={status}
          onChange={(event) => onStatus(event.target.value as FeedbackStatus)}
          className={selectClass}
        >
          {FEEDBACK_STATUSES.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className='grid gap-1 text-sm'>
        标签（用逗号分隔，最多 10 个）
        <Input value={tags} onChange={(event) => onTags(event.target.value)} />
      </label>
      <label className='grid gap-1 text-sm'>
        处理说明
        <Textarea
          value={remark}
          maxLength={2000}
          onChange={(event) => onRemark(event.target.value)}
        />
      </label>
      {item.triage.updatedBy && (
        <p className='text-sm text-muted-foreground'>
          上次由 {item.triage.updatedBy} 于 {dateTime(item.triage.updatedAt)} 处理
        </p>
      )}
      {error && <Notice error>{error}</Notice>}
      <div className='flex flex-wrap gap-2'>
        <Button type='submit' disabled={saving}>
          {saving ? '保存中' : '保存处理'}
        </Button>
        <Button
          type='button'
          variant='outline'
          disabled={saving}
          onClick={() => onSave(true)}
        >
          保存并下一条
        </Button>
      </div>
    </form>
  )
}

function FeedbackDetail({
  id,
  notice,
  items,
  onChanged,
  onDirty,
  onNotice,
  onSelect,
}: {
  id: string
  notice: string
  items: FeedbackItem[]
  onChanged: () => void
  onDirty: (dirty: boolean) => void
  onNotice: (notice: string) => void
  onSelect: (key: string) => void
}) {
  const {
    data: item,
    error,
    loading,
    refresh,
  } = useRead<FeedbackItem>(
    '/api/baoluo/feedback/item?key=' + encodeURIComponent(id)
  )
  const [status, setStatus] = useState<FeedbackStatus>('new')
  const [tags, setTags] = useState('')
  const [remark, setRemark] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [formSeed, setFormSeed] = useState('')
  const seed = item ? `${item.key}:${item.triage.revision}` : ''
  if (item && seed !== formSeed) {
    setFormSeed(seed)
    setStatus(item.triage.status)
    setTags(item.triage.tags.join('，'))
    setRemark(item.triage.remark)
    setSaveError('')
  }

  function markDirty(
    nextStatus: FeedbackStatus,
    nextTags: string,
    nextRemark: string
  ) {
    onDirty(!!(item && triageDirty(item, nextStatus, nextTags, nextRemark)))
  }

  async function save(goNext: boolean) {
    if (!item) return
    const values = parseTags(tags)
    if (values.length > 10) {
      setSaveError('最多填写 10 个标签')
      return
    }
    setSaving(true)
    setSaveError('')
    try {
      await send('PUT', '/api/baoluo/feedback/triage', {
        key: item.key,
        status,
        tags: values,
        remark,
        expected: item.triage.revision,
      })
      onNotice('处理状态已保存')
      onDirty(false)
      refresh()
      onChanged()
      if (goNext) {
        const next = nextFeedbackKey(items, item.key)
        if (!next) toast.info('已经是本页最后一条')
        else {
          onSelect(next)
          onNotice('')
        }
      }
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : '保存失败')
      if (
        cause instanceof ApiError &&
        (cause.status === 409 || cause.status === 428)
      ) {
        onNotice('反馈已被其他管理员更新，请查看最新状态')
        refresh()
        onChanged()
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      {error && <Notice error>详情读取失败 · {error}</Notice>}
      {loading && <Empty>正在读取详情…</Empty>}
      {item && (
        <>
          <GridTable
            headers={['项目', '内容']}
            rows={[
              ['类型 / 评价', verdict(item)],
              ['分类', category(item.category)],
              [
                '租户',
                [item.tenantName, item.tenant].filter(Boolean).join(' · '),
              ],
              ['提交时间', dateTime(item.createdAt)],
              ...(item.kind === 'product'
                ? []
                : [
                    ['会话', item.sessionTitle || item.sessionId || '—'],
                    [
                      '模型',
                      [item.provider, item.model].filter(Boolean).join(' / ') ||
                        '—',
                    ],
                    ['工具', item.tools?.join('、') || '—'],
                  ]),
              ['处理状态', statuses[item.triage.status] || item.triage.status],
              ['标签', item.triage.tags.join('、') || '—'],
            ]}
          />
          <DetailBlock title='用户备注'>{item.note || '未填写'}</DetailBlock>
          {item.kind === 'product' ? (
            feedbackImageSource(item.screenshot) && (
              <section className='mt-4'>
                <h3 className='mb-2 text-sm font-semibold'>附带截图</h3>
                <img
                  src={feedbackImageSource(item.screenshot)}
                  alt='产品反馈截图'
                  className='max-h-96 max-w-full object-contain'
                />
              </section>
            )
          ) : (
            <>
              <DetailBlock
                title={'提问' + (item.promptTruncated ? '（已截断）' : '')}
              >
                {item.prompt || '台账中没有这轮提问'}
              </DetailBlock>
              <DetailBlock
                title={'回答' + (item.responseTruncated ? '（已截断）' : '')}
              >
                {item.response || '台账中没有这轮回答'}
              </DetailBlock>
            </>
          )}
          {notice && <Notice>{notice}</Notice>}
          <TriageEditor
            key={item.key + ':' + item.triage.revision}
            item={item}
            saving={saving}
            error={saveError}
            status={status}
            tags={tags}
            remark={remark}
            onStatus={(value) => {
              setStatus(value)
              markDirty(value, tags, remark)
            }}
            onTags={(value) => {
              setTags(value)
              markDirty(status, value, remark)
            }}
            onRemark={(value) => {
              setRemark(value)
              markDirty(status, tags, value)
            }}
            onSave={(goNext) => void save(goNext)}
          />
        </>
      )}
    </>
  )
}

function TallyTable({
  headers,
  rows,
}: {
  headers: string[]
  rows: { label: string; tally: FeedbackTally; modelOnly?: boolean }[]
}) {
  return (
    <GridTable
      headers={headers}
      rows={rows.map((row) =>
        row.modelOnly
          ? [row.label, row.tally.positive, row.tally.negative, tallyRate(row.tally)]
          : [
              row.label,
              row.tally.positive,
              row.tally.negative,
              row.tally.session,
              row.tally.product || 0,
              tallyRate(row.tally),
            ]
      )}
    />
  )
}

export function FeedbackContent() {
  const [draft, setDraft] = useState<FeedbackFilters>(emptyFeedbackFilters)
  const [filters, setFilters] = useState<FeedbackFilters>(emptyFeedbackFilters)
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState<(typeof FEEDBACK_PAGE_SIZES)[number]>(20)
  const [selected, setSelected] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const [leaveOpen, setLeaveOpen] = useState(false)
  const firstFilter = useRef(true)
  const params = useMemo(
    () => buildFeedbackQuery(filters, page, pageSize),
    [filters, page, pageSize]
  )
  const { data, error, loading, refresh } = useRead<FeedbackReport>(
    '/api/baoluo/feedback?' + params.toString()
  )
  const [notice, setNotice] = useState('')
  const [dirty, setDirty] = useState(false)
  const stats = data?.stats

  useEffect(() => {
    if (firstFilter.current) {
      firstFilter.current = false
      return
    }
    const timer = setTimeout(() => {
      setPage(0)
      setFilters({ ...draft })
    }, FEEDBACK_FILTER_DELAY_MS)
    return () => clearTimeout(timer)
  }, [draft])

  function requestClose() {
    if (dirty) {
      setLeaveOpen(true)
      return
    }
    setSelected(null)
    setNotice('')
    setDirty(false)
  }

  async function exportAs(format: 'jsonl' | 'csv') {
    setExporting(true)
    setExportError('')
    try {
      const query = buildFeedbackQuery(draft, 0, pageSize, false)
      const result = await api<{ items: FeedbackItem[] }>(
        '/api/baoluo/feedback/export?' + query.toString()
      )
      const file = feedbackExportPayload(result.items, format)
      download(file.name, file.content, file.type)
      toast.success(`已导出 ${result.items.length} 条`)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '导出失败'
      setExportError(message)
      toast.error(message)
    } finally {
      setExporting(false)
    }
  }

  const pendingActive = pendingFilterActive(draft.status)
  const dailyMax = Math.max(1, ...(stats?.daily || []).map(tallyTotal))

  return (
    <>
      <ContentHead
        title='反馈与评价'
        description='浏览成员反馈、评价统计及处理记录。'
        refresh={refresh}
        loading={loading}
      />
      <div className='mb-4 flex flex-wrap gap-2'>
        <Button
          variant='outline'
          disabled={exporting}
          onClick={() => void exportAs('jsonl')}
        >
          导出 JSONL
        </Button>
        <Button
          variant='outline'
          disabled={exporting}
          onClick={() => void exportAs('csv')}
        >
          导出 CSV
        </Button>
      </div>
      {error && <Notice error>反馈数据读取失败 · {error}</Notice>}
      {exportError && <Notice error>导出失败 · {exportError}</Notice>}
      {loading && <Empty>正在读取反馈台账…</Empty>}
      {stats && (
        <div className='mb-5 grid grid-cols-2 gap-3 lg:grid-cols-3'>
          {(
            [
              ['反馈总数', stats.total, false],
              ['好评 / 差评', `${stats.positive} / ${stats.negative}`, false],
              [
                '好评率',
                stats.positiveRate == null
                  ? '—'
                  : `${Math.round(stats.positiveRate * 100)}%`,
                false,
              ],
              ['会话反馈', stats.session, false],
              ['产品反馈', stats.product || 0, false],
              ['待处理', stats.byStatus.new, true],
            ] as [string, string | number, boolean][]
          ).map(([label, value, clickable]) => (
            <Card
              key={label}
              className={
                clickable
                  ? `cursor-pointer py-0 ${pendingActive ? 'border-primary ring-2 ring-primary/30' : ''}`
                  : 'py-0'
              }
              onClick={
                clickable
                  ? () =>
                      setDraft((prev) => ({
                        ...prev,
                        status: togglePendingStatus(prev.status),
                      }))
                  : undefined
              }
            >
              <CardContent className='p-4'>
                <div className='text-sm text-muted-foreground'>{label}</div>
                <div className='mt-1 text-2xl font-semibold tabular-nums'>
                  {value}
                </div>
                {clickable && (
                  <div className='mt-1 text-xs text-muted-foreground'>
                    {pendingActive ? '再次点击取消筛选' : '点击筛选待处理'}
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      {stats && (
        <section className='mb-5 rounded-lg border p-4'>
          <h2 className='mb-3 font-semibold'>统计视图</h2>
          <p className='mb-3 text-sm text-muted-foreground'>
            按当前筛选全量计算，不受分页影响。
          </p>
          <Tabs defaultValue='category'>
            <TabsList>
              <TabsTrigger value='category'>按分类</TabsTrigger>
              <TabsTrigger value='tenant'>按租户</TabsTrigger>
              <TabsTrigger value='model'>按模型</TabsTrigger>
              <TabsTrigger value='daily'>每日趋势</TabsTrigger>
            </TabsList>
            <TabsContent value='category'>
              <TallyTable
                headers={['分类', '好评', '差评', '会话反馈', '产品反馈', '好评率']}
                rows={stats.byCategory.map((row) => ({
                  label: category(row.category),
                  tally: row,
                }))}
              />
            </TabsContent>
            <TabsContent value='tenant'>
              <TallyTable
                headers={['租户', '好评', '差评', '会话反馈', '产品反馈', '好评率']}
                rows={stats.byTenant.map((row) => ({
                  label: row.displayName
                    ? `${row.displayName} · ${row.user}`
                    : row.user,
                  tally: row,
                }))}
              />
            </TabsContent>
            <TabsContent value='model'>
              <TallyTable
                headers={['模型', '好评', '差评', '好评率']}
                rows={stats.byModel.map((row) => ({
                  label: row.model,
                  tally: row,
                  modelOnly: true,
                }))}
              />
            </TabsContent>
            <TabsContent value='daily'>
              {stats.daily.length ? (
                <div className='grid gap-2'>
                  {stats.daily.map((day) => (
                    <div
                      key={day.date}
                      className='grid items-center gap-3 md:grid-cols-[96px_1fr_auto]'
                    >
                      <span className='text-sm text-muted-foreground'>
                        {day.date}
                      </span>
                      <div className='flex h-2.5 overflow-hidden rounded-full bg-muted'>
                        <span
                          className='bg-primary'
                          style={{ width: `${(day.positive / dailyMax) * 100}%` }}
                        />
                        <span
                          className='bg-destructive/70'
                          style={{ width: `${(day.negative / dailyMax) * 100}%` }}
                        />
                        <span
                          className='bg-primary/40'
                          style={{ width: `${(day.session / dailyMax) * 100}%` }}
                        />
                        <span
                          className='bg-warning'
                          style={{
                            width: `${((day.product || 0) / dailyMax) * 100}%`,
                          }}
                        />
                      </div>
                      <span className='text-sm'>
                        {tallyTotal(day)}（好 {day.positive} / 差 {day.negative} /
                        会话 {day.session} / 产品 {day.product || 0}）
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <Empty>暂无每日趋势</Empty>
              )}
            </TabsContent>
          </Tabs>
        </section>
      )}
      {data?.tenants
        .filter((tenant) => tenant.error || tenant.invalidLines > 0)
        .map((tenant) => (
          <Notice key={tenant.user} error>
            {tenant.displayName || tenant.user} ·{' '}
            {tenant.error || `${tenant.invalidLines} 行无法解析，已跳过`}
          </Notice>
        ))}
      <div className='rounded-lg border p-4'>
        <div className='mb-4 flex flex-wrap gap-2'>
          <Input
            className='min-w-48 flex-1'
            placeholder='搜索备注、提问或回答'
            value={draft.q}
            onChange={(event) => setDraft({ ...draft, q: event.target.value })}
          />
          <select
            aria-label='租户'
            className={selectClass}
            value={draft.tenant}
            onChange={(event) =>
              setDraft({ ...draft, tenant: event.target.value })
            }
          >
            <option value=''>全部租户</option>
            {data?.tenants.map((tenant) => (
              <option key={tenant.user} value={tenant.user}>
                {tenant.displayName || tenant.user}
              </option>
            ))}
          </select>
          <select
            aria-label='类型'
            className={selectClass}
            value={draft.kind}
            onChange={(event) => setDraft({ ...draft, kind: event.target.value })}
          >
            <option value=''>全部类型</option>
            <option value='message'>消息评价</option>
            <option value='session'>会话反馈</option>
            <option value='product'>产品反馈</option>
          </select>
          <select
            aria-label='评价'
            className={selectClass}
            value={draft.rating}
            onChange={(event) =>
              setDraft({ ...draft, rating: event.target.value })
            }
          >
            <option value=''>全部评价</option>
            <option value='positive'>好评</option>
            <option value='negative'>差评</option>
          </select>
          <select
            aria-label='处理状态'
            className={selectClass}
            value={draft.status}
            onChange={(event) =>
              setDraft({ ...draft, status: event.target.value })
            }
          >
            <option value=''>全部状态</option>
            {Object.entries(statuses).map(([key, value]) => (
              <option key={key} value={key}>
                {value}
              </option>
            ))}
          </select>
          <select
            aria-label='分类'
            className={selectClass}
            value={draft.category}
            onChange={(event) =>
              setDraft({ ...draft, category: event.target.value })
            }
          >
            <option value=''>全部分类</option>
            <option value='none'>未分类</option>
            {Object.entries(categories).map(([key, value]) => (
              <option key={key} value={key}>
                {value}
              </option>
            ))}
          </select>
          <select
            aria-label='标签'
            className={selectClass}
            value={draft.tag}
            onChange={(event) => setDraft({ ...draft, tag: event.target.value })}
          >
            <option value=''>全部标签</option>
            {(data?.tags || []).map((tag) => (
              <option key={tag} value={tag}>
                {tag}
              </option>
            ))}
          </select>
          <select
            aria-label='模型'
            className={selectClass}
            value={draft.model}
            onChange={(event) =>
              setDraft({ ...draft, model: event.target.value })
            }
          >
            <option value=''>全部模型</option>
            {(data?.models || []).map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
          <Input
            type='date'
            aria-label='开始日期'
            className='w-40'
            value={draft.from}
            onChange={(event) => setDraft({ ...draft, from: event.target.value })}
          />
          <Input
            type='date'
            aria-label='结束日期'
            className='w-40'
            value={draft.to}
            onChange={(event) => setDraft({ ...draft, to: event.target.value })}
          />
          <select
            aria-label='每页条数'
            className={selectClass}
            value={pageSize}
            onChange={(event) => {
              setPageSize(
                Number(event.target.value) as (typeof FEEDBACK_PAGE_SIZES)[number]
              )
              setPage(0)
            }}
          >
            {FEEDBACK_PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                每页 {size} 条
              </option>
            ))}
          </select>
        </div>
        {data && (
          <>
            <GridTable
              compact
              headers={[
                '时间',
                '租户',
                '类型 / 评价',
                '分类',
                '内容',
                '处理状态',
                '详情',
              ]}
              rows={data.items.map((row) => [
                dateTime(row.updatedAt),
                row.tenantName || row.tenant,
                <StatusTag>{verdict(row)}</StatusTag>,
                category(row.category),
                <div className='max-w-[14rem] truncate'>
                  {row.note || row.prompt || row.sessionTitle || '—'}
                  {row.kind === 'product' && row.hasScreenshot && (
                    <span className='ml-2 text-muted-foreground'>附截图</span>
                  )}
                </div>,
                <StatusTag tone={statusTone(row.triage.status)}>
                  {statuses[row.triage.status] || row.triage.status}
                </StatusTag>,
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() => {
                    setSelected(row.key)
                    setNotice('')
                  }}
                >
                  查看
                </Button>,
              ])}
            />
            <div className='mt-3 flex items-center justify-end gap-2 text-sm text-muted-foreground'>
              <span>
                共 {data.total} 条 · 第 {page + 1} 页
              </span>
              <Button
                size='sm'
                variant='outline'
                disabled={!page || loading}
                onClick={() => setPage(page - 1)}
              >
                上一页
              </Button>
              <Button
                size='sm'
                variant='outline'
                disabled={(page + 1) * pageSize >= data.total || loading}
                onClick={() => setPage(page + 1)}
              >
                下一页
              </Button>
            </div>
          </>
        )}
      </div>

      <Sheet
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) requestClose()
        }}
      >
        <SheetContent className='flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-3xl'>
          <SheetHeader className='border-b'>
            <SheetTitle>反馈详情</SheetTitle>
            <SheetDescription>查看原始反馈与处理记录</SheetDescription>
          </SheetHeader>
          <div className='min-h-0 flex-1 overflow-y-auto p-4'>
            {selected && (
              <FeedbackDetail
                key={selected}
                id={selected}
                notice={notice}
                items={data?.items || []}
                onChanged={refresh}
                onDirty={setDirty}
                onNotice={setNotice}
                onSelect={setSelected}
              />
            )}
          </div>
          <SheetFooter className='border-t'>
            <Button variant='outline' onClick={requestClose}>
              关闭
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <Dialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>处理内容尚未保存</DialogTitle>
            <DialogDescription>
              关闭抽屉后会丢弃当前处理状态、标签和说明。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setLeaveOpen(false)}>
              继续编辑
            </Button>
            <Button
              onClick={() => {
                setLeaveOpen(false)
                setSelected(null)
                setNotice('')
                setDirty(false)
              }}
            >
              丢弃并关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
