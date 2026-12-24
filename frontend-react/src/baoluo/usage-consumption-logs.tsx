import { useEffect, useState } from 'react'
import { api, setParams, useParams } from '@/baoluo/core'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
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
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { StatusTag } from '@/components/status-tag'
import type { GrsaiLogRow, GrsaiLogsResponse } from '../../../frontend/src/types'
import { categoryLabel, formatCredits, formatYuanRef } from './grsai-logic'
import {
  LOG_PAGE_SIZES,
  LOG_RESULT_OPTIONS,
  buildLogsQuery,
  defaultLogRange,
  logDetailRows,
  nextLogSort,
  pageCount,
  readLogView,
  resultLabel,
  resultTone,
  visibleLogsLoad,
  type LogOrder,
  type LogSort,
} from './grsai-logs-logic'

type LoadResult = {
  key: string
  data: GrsaiLogsResponse | null
  error: string
}

export function ConsumptionLogs() {
  const params = useParams()
  const view = readLogView(params.get('logView'))
  const [[since, until], setRange] = useState(defaultLogRange)
  const [model, setModel] = useState('')
  const [resultType, setResultType] = useState('')
  const [keyword, setKeyword] = useState('')
  const [appliedKeyword, setAppliedKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<(typeof LOG_PAGE_SIZES)[number]>(20)
  const [sort, setSort] = useState<LogSort>('time')
  const [order, setOrder] = useState<LogOrder>('desc')
  const [reload, setReload] = useState(0)
  const [result, setResult] = useState<LoadResult | null>(null)
  const [selected, setSelected] = useState<GrsaiLogRow | null>(null)
  const requestKey = [
    since,
    until,
    model,
    resultType,
    appliedKeyword,
    page,
    pageSize,
    sort,
    order,
    reload,
  ].join('/')
  const { data, error, loading } = visibleLogsLoad(result, requestKey)
  const rate = data?.creditsPerYuan ?? 20000

  useEffect(() => {
    const controller = new AbortController()
    const query = buildLogsQuery({
      since,
      until,
      model,
      resultType,
      keyword: appliedKeyword,
      page,
      pageSize,
      sort,
      order,
    })
    void api<GrsaiLogsResponse>('/api/grsai/logs?' + query.toString(), {
      signal: controller.signal,
    })
      .then((payload) => {
        if (controller.signal.aborted) return
        if (!payload || !Array.isArray(payload.rows) || !payload.summary) {
          setResult((prev) => ({
            key: requestKey,
            data: prev?.data ?? null,
            error: '日志格式异常',
          }))
          return
        }
        setResult({ key: requestKey, data: payload, error: '' })
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setResult((prev) => ({
          key: requestKey,
          data: prev?.data ?? null,
          error: cause instanceof Error ? cause.message : '日志读取失败',
        }))
      })
    return () => controller.abort()
  }, [
    since,
    until,
    model,
    resultType,
    appliedKeyword,
    page,
    pageSize,
    sort,
    order,
    requestKey,
  ])

  function search() {
    setPage(1)
    setAppliedKeyword(keyword)
    setReload((n) => n + 1)
  }

  function reset() {
    setRange(defaultLogRange())
    setModel('')
    setResultType('')
    setKeyword('')
    setAppliedKeyword('')
    setPage(1)
    setSort('time')
    setOrder('desc')
  }

  function toggleSort(column: LogSort) {
    const next = nextLogSort(sort, order, column)
    setSort(next.sort)
    setOrder(next.order)
    setPage(1)
  }

  const pages = pageCount(data?.total ?? 0, pageSize)

  return (
    <div className='space-y-4'>
      <Card>
        <CardHeader>
          <CardTitle>日志明细</CardTitle>
          <CardDescription>
            明细来自每日采集的本地镜像 · 按 taskId 实时查询待实现
          </CardDescription>
        </CardHeader>
        <CardContent className='space-y-4'>
          <div className='flex flex-wrap items-center gap-2'>
            <Input
              type='date'
              aria-label='开始日期'
              className='w-40'
              value={since}
              onChange={(event) => {
                setRange([event.target.value, until])
                setPage(1)
              }}
            />
            <Input
              type='date'
              aria-label='结束日期'
              className='w-40'
              value={until}
              onChange={(event) => {
                setRange([since, event.target.value])
                setPage(1)
              }}
            />
            <Select
              value={model || '__all__'}
              onValueChange={(value) => {
                setModel(value === '__all__' ? '' : value)
                setPage(1)
              }}
            >
              <SelectTrigger aria-label='筛选模型' className='w-44'>
                <SelectValue placeholder='全部模型' />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='__all__'>全部模型</SelectItem>
                {(data?.models ?? []).map((item) => (
                  <SelectItem key={item} value={item}>
                    {item}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={resultType || '__all__'}
              onValueChange={(value) => {
                setResultType(value === '__all__' ? '' : value)
                setPage(1)
              }}
            >
              <SelectTrigger aria-label='筛选结果' className='w-32'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LOG_RESULT_OPTIONS.map((item) => (
                  <SelectItem
                    key={item.label}
                    value={item.value || '__all__'}
                  >
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              className='min-w-48 flex-1'
              placeholder='搜索 taskId / 备注'
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') search()
              }}
            />
            <Button onClick={search} disabled={loading}>
              查询
            </Button>
            <Button variant='outline' onClick={reset}>
              重置
            </Button>
          </div>
          {error && (
            <p role='alert' className='text-sm text-destructive'>
              {error}
            </p>
          )}
          <p className='text-sm text-muted-foreground' aria-live='polite'>
            共 <b className='text-foreground'>{data?.total ?? 0}</b> 条 · 消耗{' '}
            <b className='text-foreground'>
              {formatCredits(data?.summary.totals.consumedCredits ?? 0)}
            </b>{' '}
            积分 ·{' '}
            <b className='text-foreground'>
              {formatYuanRef(data?.summary.totals.consumedCredits ?? 0, rate)}
            </b>{' '}
            · <b className='text-foreground'>{data?.summary.totals.models ?? 0}</b>{' '}
            个模型
          </p>
          <Tabs
            value={view}
            onValueChange={(value) => setParams({ logView: value })}
          >
            <TabsList>
              <TabsTrigger value='detail'>明细</TabsTrigger>
              <TabsTrigger value='day'>按天</TabsTrigger>
              <TabsTrigger value='model'>按模型</TabsTrigger>
            </TabsList>
          </Tabs>
          {loading && (
            <p className='text-sm text-muted-foreground'>正在读取消费日志…</p>
          )}
          {view === 'detail' && (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>
                      <button type='button' onClick={() => toggleSort('time')}>
                        时间{sort === 'time' ? (order === 'desc' ? ' ↓' : ' ↑') : ''}
                      </button>
                    </TableHead>
                    <TableHead>taskId</TableHead>
                    <TableHead>
                      <button type='button' onClick={() => toggleSort('model')}>
                        模型
                        {sort === 'model' ? (order === 'desc' ? ' ↓' : ' ↑') : ''}
                      </button>
                    </TableHead>
                    <TableHead>service</TableHead>
                    <TableHead>
                      <button
                        type='button'
                        onClick={() => toggleSort('credits')}
                      >
                        积分
                        {sort === 'credits'
                          ? order === 'desc'
                            ? ' ↓'
                            : ' ↑'
                          : ''}
                      </button>
                    </TableHead>
                    <TableHead>耗时(s)</TableHead>
                    <TableHead>结果</TableHead>
                    <TableHead>备注</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(data?.rows ?? []).map((row) => (
                    <TableRow key={row.logKey}>
                      <TableCell>
                        <Button
                          size='sm'
                          variant='ghost'
                          className='font-mono'
                          onClick={() => setSelected(row)}
                        >
                          {row.createTime ?? '—'}
                        </Button>
                      </TableCell>
                      <TableCell className='font-mono text-xs text-muted-foreground'>
                        {row.taskId ?? '—'}
                      </TableCell>
                      <TableCell className='font-mono'>
                        {row.model ?? '—'}
                      </TableCell>
                      <TableCell>{row.service ?? '—'}</TableCell>
                      <TableCell
                        className={
                          (row.credits ?? 0) < 0
                            ? 'text-destructive'
                            : 'text-success'
                        }
                      >
                        {row.credits ?? 0}
                      </TableCell>
                      <TableCell>{row.useSecond ?? '—'}</TableCell>
                      <TableCell>
                        <StatusTag tone={resultTone(row.resultType)}>
                          {resultLabel(row.resultType)}
                        </StatusTag>
                      </TableCell>
                      <TableCell className='max-w-40 truncate'>
                        {row.remark || '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {!loading && !(data?.rows.length ?? 0) && (
                <p className='text-sm text-muted-foreground'>无匹配日志</p>
              )}
              <div className='flex flex-wrap items-center justify-end gap-2 text-sm'>
                <span className='text-muted-foreground'>
                  第 {page} / {pages} 页
                </span>
                <Select
                  value={String(pageSize)}
                  onValueChange={(value) => {
                    setPageSize(
                      Number(value) as (typeof LOG_PAGE_SIZES)[number]
                    )
                    setPage(1)
                  }}
                >
                  <SelectTrigger aria-label='每页条数' className='w-28'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {LOG_PAGE_SIZES.map((size) => (
                      <SelectItem key={size} value={String(size)}>
                        {size} 条/页
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={page <= 1}
                  onClick={() => setPage((n) => n - 1)}
                >
                  上一页
                </Button>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={page >= pages}
                  onClick={() => setPage((n) => n + 1)}
                >
                  下一页
                </Button>
              </div>
            </>
          )}
          {view === 'day' && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>日期</TableHead>
                  <TableHead>任务数</TableHead>
                  <TableHead>消耗积分</TableHead>
                  <TableHead>¥</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(data?.summary.byDay ?? []).map((row) => (
                  <TableRow key={row.date}>
                    <TableCell>{row.date}</TableCell>
                    <TableCell>{row.tasks}</TableCell>
                    <TableCell>{formatCredits(row.consumedCredits)}</TableCell>
                    <TableCell>
                      {formatYuanRef(row.consumedCredits, rate)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {view === 'model' && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>模型</TableHead>
                  <TableHead>任务数</TableHead>
                  <TableHead>消耗积分</TableHead>
                  <TableHead>占比</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(data?.summary.byModel ?? []).map((row) => (
                  <TableRow key={row.model}>
                    <TableCell>
                      <span className='font-mono'>{row.model}</span>{' '}
                      <StatusTag>{categoryLabel(row.category)}</StatusTag>
                    </TableCell>
                    <TableCell>{row.tasks}</TableCell>
                    <TableCell>{formatCredits(row.consumedCredits)}</TableCell>
                    <TableCell>
                      <div className='h-2 overflow-hidden rounded-full bg-muted'>
                        <div
                          className='h-full bg-primary'
                          style={{ width: `${row.sharePct}%` }}
                        />
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <Sheet
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
      >
        <SheetContent className='w-full overflow-y-auto sm:max-w-md'>
          <SheetHeader>
            <SheetTitle>日志详情</SheetTitle>
            <SheetDescription>
              {selected?.taskId || selected?.logKey || '单条消费日志'}
            </SheetDescription>
          </SheetHeader>
          <dl className='space-y-3 px-4 pb-6'>
            {selected &&
              logDetailRows(selected).map((item) => (
                <div key={item.label}>
                  <dt className='text-xs text-muted-foreground'>{item.label}</dt>
                  <dd className='break-all text-sm'>{item.value}</dd>
                </div>
              ))}
          </dl>
        </SheetContent>
      </Sheet>
    </div>
  )
}
