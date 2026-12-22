import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { FeedbackItem, FeedbackReport, FeedbackStatus } from '../../../frontend/src/types'
import {
  FEEDBACK_CATEGORIES as categories,
  FEEDBACK_STATUSES,
  categoryLabel as category,
  feedbackImageSource,
  verdictLabel as verdict,
} from '../../../frontend/src/feedback'
import { ApiError, send } from './core'
import { Textarea } from '@/components/ui/textarea'
import { dateTime, useRead } from './content-data'
import {
  ContentHead,
  DetailBlock,
  Empty,
  GridTable,
  Metrics,
  Notice,
} from './content-ui'

const statuses = Object.fromEntries(FEEDBACK_STATUSES.map(({ value, label }) => [value, label]))
const selectClass = 'rounded-md border bg-background px-3 py-2 text-sm'

function TriageEditor({ item, onSaved, onConflict }: {
  item: FeedbackItem; onSaved: () => void; onConflict: () => void
}) {
  const [status, setStatus] = useState<FeedbackStatus>(item.triage.status)
  const [tags, setTags] = useState(item.triage.tags.join('，'))
  const [remark, setRemark] = useState(item.triage.remark)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  async function save(e: React.FormEvent) {
    e.preventDefault()
    const values = [...new Set(tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))]
    if (values.length > 10) { setError('最多填写 10 个标签'); return }
    setSaving(true)
    setError('')
    try {
      await send('PUT', '/api/baoluo/feedback/triage', {
        key: item.key, status, tags: values, remark, expected: item.triage.revision,
      })
      onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败')
      if (cause instanceof ApiError && (cause.status === 409 || cause.status === 428)) onConflict()
    } finally { setSaving(false) }
  }
  return (
    <form onSubmit={save} className='mt-5 grid gap-3'>
      <h3 className='text-sm font-semibold'>处理反馈</h3>
      <label className='grid gap-1 text-sm'>处理状态
        <select value={status} onChange={e => setStatus(e.target.value as FeedbackStatus)} className={selectClass}>
          {FEEDBACK_STATUSES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className='grid gap-1 text-sm'>标签（用逗号分隔，最多 10 个）
        <Input value={tags} onChange={e => setTags(e.target.value)} />
      </label>
      <label className='grid gap-1 text-sm'>处理说明
        <Textarea value={remark} maxLength={2000} onChange={e => setRemark(e.target.value)} />
      </label>
      {item.triage.updatedBy && <p className='text-sm text-muted-foreground'>上次由 {item.triage.updatedBy} 于 {dateTime(item.triage.updatedAt)} 处理</p>}
      {error && <Notice error>{error}</Notice>}
      <Button type='submit' disabled={saving}>保存处理</Button>
    </form>
  )
}

function FeedbackDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const {
    data: item,
    error,
    loading, refresh,
  } = useRead<FeedbackItem>(
    '/api/baoluo/feedback/item?key=' + encodeURIComponent(id)
  )
  const [notice, setNotice] = useState('')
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
              ...(item.kind === 'product' ? [] : [
                ['会话', item.sessionTitle || item.sessionId || '—'],
                ['模型', [item.provider, item.model].filter(Boolean).join(' / ') || '—'],
                ['工具', item.tools?.join('、') || '—'],
              ]),
              ['处理状态', statuses[item.triage.status] || item.triage.status],
              ['标签', item.triage.tags.join('、') || '—'],
            ]}
          />
          <DetailBlock title='用户备注'>{item.note || '未填写'}</DetailBlock>
          {item.kind === 'product' ? feedbackImageSource(item.screenshot) && (
            <section className='mt-4'>
              <h3 className='mb-2 text-sm font-semibold'>附带截图</h3>
              <img src={feedbackImageSource(item.screenshot)} alt='产品反馈截图' className='max-h-96 max-w-full object-contain' />
            </section>
          ) : <><DetailBlock
            title={'提问' + (item.promptTruncated ? '（已截断）' : '')}
          >
            {item.prompt || '台账中没有这轮提问'}
          </DetailBlock>
          <DetailBlock
            title={'回答' + (item.responseTruncated ? '（已截断）' : '')}
          >
            {item.response || '台账中没有这轮回答'}
          </DetailBlock></>}
          {notice && <Notice>{notice}</Notice>}
          <TriageEditor key={item.key + ':' + item.triage.revision} item={item}
            onSaved={() => { setNotice('处理状态已保存'); refresh(); onChanged() }}
            onConflict={() => { setNotice('反馈已被其他管理员更新，请查看最新状态'); refresh(); onChanged() }} />
        </>
      )}
    </>
  )
}
export function FeedbackContent() {
  const [draft, setDraft] = useState({
    q: '',
    tenant: '',
    rating: '',
    kind: '',
    status: '',
    category: '',
  })
  const [filters, setFilters] = useState(draft)
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<string | null>(null)
  const params = new URLSearchParams({ offset: String(page * 20), limit: '20' })
  Object.entries(filters).forEach(([key, value]) => {
    if (value.trim()) params.set(key, value.trim())
  })
  const { data, error, loading, refresh } = useRead<FeedbackReport>(
    '/api/baoluo/feedback?' + params.toString()
  )
  const stats = data?.stats
  function apply(e: React.FormEvent) {
    e.preventDefault()
    setPage(0)
    setFilters({ ...draft })
  }
  return (
    <>
      <ContentHead
        title='反馈与评价'
        description='浏览成员反馈、评价统计及处理记录。'
        refresh={refresh}
        loading={loading}
      />
      {error && <Notice error>反馈数据读取失败 · {error}</Notice>}
      {loading && <Empty>正在读取反馈台账…</Empty>}
      {stats && (
        <Metrics
          items={[
            ['反馈总数', stats.total],
            ['好评 / 差评', `${stats.positive} / ${stats.negative}`],
            [
              '好评率',
              stats.positiveRate == null
                ? '—'
                : `${Math.round(stats.positiveRate * 100)}%`,
            ],
            ['待处理', stats.byStatus.new],
            ['产品反馈', stats.product || 0],
          ]}
        />
      )}
      {data?.tenants
        .filter((t) => t.error || t.invalidLines > 0)
        .map((t) => (
          <Notice key={t.user} error>
            {t.displayName || t.user} ·{' '}
            {t.error || `${t.invalidLines} 行无法解析，已跳过`}
          </Notice>
        ))}
      <div className='rounded-lg border p-4'>
        <form className='mb-4 flex flex-wrap gap-2' onSubmit={apply}>
          <Input
            className='min-w-48 flex-1'
            placeholder='搜索备注、提问或回答'
            value={draft.q}
            onChange={(e) => setDraft({ ...draft, q: e.target.value })}
          />
          <select
            aria-label='租户'
            className='rounded-md border bg-background px-3 text-sm'
            value={draft.tenant}
            onChange={(e) => setDraft({ ...draft, tenant: e.target.value })}
          >
            <option value=''>全部租户</option>
            {data?.tenants.map((t) => (
              <option key={t.user} value={t.user}>
                {t.displayName || t.user}
              </option>
            ))}
          </select>
          <select
            aria-label='类型'
            className={selectClass}
            value={draft.kind}
            onChange={(e) => setDraft({ ...draft, kind: e.target.value })}
          >
            <option value=''>全部类型</option>
            <option value='message'>消息评价</option>
            <option value='session'>会话反馈</option>
            <option value='product'>产品反馈</option>
          </select>
          <select
            aria-label='评价'
            className='rounded-md border bg-background px-3 text-sm'
            value={draft.rating}
            onChange={(e) => setDraft({ ...draft, rating: e.target.value })}
          >
            <option value=''>全部评价</option>
            <option value='positive'>好评</option>
            <option value='negative'>差评</option>
          </select>
          <select
            aria-label='处理状态'
            className='rounded-md border bg-background px-3 text-sm'
            value={draft.status}
            onChange={(e) => setDraft({ ...draft, status: e.target.value })}
          >
            <option value=''>全部状态</option>
            {Object.entries(statuses).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <select
            aria-label='分类'
            className='rounded-md border bg-background px-3 text-sm'
            value={draft.category}
            onChange={(e) => setDraft({ ...draft, category: e.target.value })}
          >
            <option value=''>全部分类</option>
            <option value='none'>未分类</option>
            {Object.entries(categories).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <Button type='submit'>筛选</Button>
        </form>
        {data && (
          <>
            <GridTable
              headers={[
                '时间',
                '租户',
                '类型 / 评价',
                '分类',
                '内容',
                '处理状态',
                '详情',
              ]}
              rows={data.items.map((item) => [
                dateTime(item.updatedAt),
                item.tenantName || item.tenant,
                <Badge variant='outline'>{verdict(item)}</Badge>,
                category(item.category),
                <div className='max-w-sm truncate'>
                  {item.note || item.prompt || item.sessionTitle || '—'}
                  {item.kind === 'product' && item.hasScreenshot && <span className='ml-2 text-muted-foreground'>附截图</span>}
                </div>,
                statuses[item.triage.status] || item.triage.status,
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() => setSelected(item.key)}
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
                disabled={(page + 1) * 20 >= data.total || loading}
                onClick={() => setPage(page + 1)}
              >
                下一页
              </Button>
            </div>
          </>
        )}
      </div>
      <Dialog
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
      >
        <DialogContent className='max-h-[85vh] overflow-y-auto sm:max-w-3xl'>
          <DialogHeader>
            <DialogTitle>反馈详情</DialogTitle>
            <DialogDescription>查看原始反馈与处理记录</DialogDescription>
          </DialogHeader>
          {selected && <FeedbackDetail key={selected} id={selected} onChanged={refresh} />}
        </DialogContent>
      </Dialog>
    </>
  )
}
