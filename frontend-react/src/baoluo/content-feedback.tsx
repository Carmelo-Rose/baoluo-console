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
import type { FeedbackItem, FeedbackReport } from '../../../frontend/src/types'
import { dateTime, useRead } from './content-data'
import {
  ContentHead,
  DetailBlock,
  Empty,
  GridTable,
  Metrics,
  Notice,
} from './content-ui'

const categories: Record<string, string> = {
  'task-result': '任务结果',
  'instruction-following': '指令理解与遵循',
  'product-interaction': '产品功能与交互',
  'service-stability': '稳定性和速度',
  'resource-cost': '资源使用与费用',
  'security-privacy-permission': '安全隐私与权限',
  other: '其他',
}
const statuses: Record<string, string> = {
  new: '待处理',
  confirmed: '已确认',
  planned: '已排期',
  resolved: '已解决',
  ignored: '忽略',
}
const category = (key?: string) => (key ? categories[key] || key : '未分类')
const verdict = (item: FeedbackItem) =>
  item.kind === 'session'
    ? '会话反馈'
    : item.rating === 'positive'
      ? '好评'
      : '差评'
function FeedbackDetail({ id }: { id: string }) {
  const {
    data: item,
    error,
    loading,
  } = useRead<FeedbackItem>(
    '/api/baoluo/feedback/item?key=' + encodeURIComponent(id)
  )
  return (
    <>
      {error && <Notice error>详情读取失败 · {error}</Notice>}
      {loading && <Empty>正在读取详情…</Empty>}
      {item && (
        <>
          <GridTable
            headers={['项目', '内容']}
            rows={[
              ['评价', verdict(item)],
              ['分类', category(item.category)],
              [
                '租户',
                [item.tenantName, item.tenant].filter(Boolean).join(' · '),
              ],
              ['提交时间', dateTime(item.createdAt)],
              ['会话', item.sessionTitle || item.sessionId],
              [
                '模型',
                [item.provider, item.model].filter(Boolean).join(' / ') || '—',
              ],
              ['工具', item.tools?.join('、') || '—'],
              ['处理状态', statuses[item.triage.status] || item.triage.status],
              ['标签', item.triage.tags.join('、') || '—'],
            ]}
          />
          <DetailBlock title='用户备注'>{item.note || '未填写'}</DetailBlock>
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
          <DetailBlock title='处理说明'>
            {item.triage.remark || '暂无处理说明'}
          </DetailBlock>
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
                '评价',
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
          {selected && <FeedbackDetail id={selected} />}
        </DialogContent>
      </Dialog>
    </>
  )
}
