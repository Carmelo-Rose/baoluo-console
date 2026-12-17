import { useEffect, useMemo, useState } from 'react'
import {
  openMember,
  send,
  setParams,
  useConsole,
  useParams,
} from '@/baoluo/core'
import { ArrowUpDown, RefreshCw, Search } from 'lucide-react'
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  formatMs,
  formatYuan,
  imageModelUsage,
  IMAGE_CALL_PRICE_MILLI,
  presetDays,
  rangeLastActiveText,
  rankFeatures,
  rankUiActions,
  tenantRows,
  trend,
  type TenantRow,
} from '../../../frontend/src/usage'

type View = 'activity' | 'output' | 'images'
type Sort =
  | 'name'
  | 'messages'
  | 'days'
  | 'last'
  | 'calls'
  | 'images'
  | 'products'
  | 'failed'
  | 'cuts'
  | 'jobs'
  | 'imageFailed'
  | 'amount'
const ranges = [1, -1, 7, 14, 30, 90]
const rangeLabels: Record<number, string> = {
  1: '今日',
  '-1': '昨天',
  7: '7 天',
  14: '14 天',
  30: '30 天',
  90: '90 天',
}
const views: View[] = ['activity', 'output', 'images']
const fmt = (n: number) => n.toLocaleString('zh-CN')

function estimate(row: TenantRow): number | null {
  const models = imageModelUsage(row)
  if (!models.length) return row.image2Jobs || row.image2Images ? null : 0
  if (models.reduce((sum, model) => sum + model.jobs, 0) !== row.image2Jobs)
    return null
  if (models.some((model) => model.amount === null)) return null
  return models.reduce((total, model) => total + (model.amount ?? 0), 0)
}

function money(amount: number | null) {
  return amount === null ? '未知' : formatYuan(amount)
}

function readRange(params: URLSearchParams) {
  const value = Number(params.get('usageRange') ?? 30)
  return ranges.includes(value) ? value : 30
}

function PeriodPicker({ value }: { value: number }) {
  return (
    <Select
      value={String(value)}
      onValueChange={(v) => setParams({ usageRange: v })}
    >
      <SelectTrigger aria-label='统计周期'>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {ranges.map((n) => (
          <SelectItem key={n} value={String(n)}>
            {rangeLabels[n]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function Metric({
  title,
  value,
  note,
}: {
  title: string
  value: string
  note: string
}) {
  return (
    <Card className='gap-2 py-4'>
      <CardHeader>
        <CardDescription>{title}</CardDescription>
        <CardTitle className='text-2xl tabular-nums'>{value}</CardTitle>
      </CardHeader>
      <CardContent className='text-xs text-muted-foreground'>
        {note}
      </CardContent>
    </Card>
  )
}

function sortValue(row: TenantRow, key: Sort): string | number | null {
  switch (key) {
    case 'name':
      return row.name
    case 'messages':
      return row.userMessages
    case 'days':
      return row.activeDays
    case 'last':
      return row.rangeLastActive
    case 'calls':
      return row.toolCalls
    case 'images':
      return row.image2Images
    case 'products':
      return row.productOk
    case 'failed':
      return row.productFailed
    case 'cuts':
      return row.scriptCutTasks
    case 'jobs':
      return row.image2Jobs
    case 'imageFailed':
      return row.image2Failed
    case 'amount':
      return estimate(row)
  }
}

const columns: Record<View, { key: Sort; label: string }[]> = {
  activity: [
    { key: 'messages', label: '用户消息' },
    { key: 'days', label: '活跃天数' },
    { key: 'calls', label: '工具调用' },
    { key: 'last', label: '最后活跃' },
  ],
  output: [
    { key: 'images', label: '成功出图' },
    { key: 'imageFailed', label: '生图失败' },
    { key: 'products', label: '套图成功' },
    { key: 'failed', label: '套图失败' },
    { key: 'cuts', label: '剪辑任务' },
  ],
  images: [
    { key: 'jobs', label: '任务数' },
    { key: 'images', label: '成功张数' },
    { key: 'amount', label: '生图估算' },
  ],
}

function cell(row: TenantRow, key: Sort) {
  if (key === 'last')
    return rangeLastActiveText(row.rangeLastActive, row.hasData, Date.now())
  const value = sortValue(row, key)
  if (key === 'amount') return money(typeof value === 'number' ? value : null)
  return typeof value === 'number' ? fmt(value) : (value ?? '—')
}

export function UsagePage() {
  const { usage, roles, errors, refresh, preview, can } = useConsole()
  const [scanError, setScanError] = useState('')
  const [starting, setStarting] = useState(false)
  useEffect(() => {
    if (!usage?.status.running) return
    const timer = window.setInterval(() => void refresh(), 2000)
    return () => window.clearInterval(timer)
  }, [usage?.status.running, refresh])
  async function rescan() {
    setStarting(true)
    try {
      await send('POST', '/api/usage/refresh')
      setScanError('')
      await refresh()
    } catch (cause) {
      setScanError(cause instanceof Error ? cause.message : '扫描失败')
    } finally {
      setStarting(false)
    }
  }
  const params = useParams()
  const span = readRange(params)
  const rawView = params.get('usageView') as View | null
  const view: View = rawView && views.includes(rawView) ? rawView : 'activity'
  const search = params.get('usageSearch') ?? ''
  const rawSort = params.get('usageSort') as Sort | null
  const validKeys: Sort[] = ['name', ...columns[view].map((c) => c.key)]
  const sort: Sort =
    rawSort && validKeys.includes(rawSort) ? rawSort : columns[view][0].key
  const direction = params.get('usageDir') === 'asc' ? 'asc' : 'desc'
  const report = usage?.report
  const rows = useMemo(
    () =>
      report
        ? tenantRows(
            report,
            new Set(presetDays(report.generatedAt, span).map((d) => d.date)),
            roles?.users ?? []
          )
        : [],
    [report, span, roles?.users]
  )
  const visible = useMemo(() => {
    const term = search.trim().toLocaleLowerCase()
    return rows
      .filter(
        (row) =>
          !term ||
          [row.name, row.user, row.role].some((v) =>
            v.toLocaleLowerCase().includes(term)
          )
      )
      .sort((a, b) => {
        const x = sortValue(a, sort),
          y = sortValue(b, sort)
        if (x === null || y === null)
          return x === y ? a.user.localeCompare(b.user) : x === null ? 1 : -1
        const diff =
          typeof x === 'number' && typeof y === 'number'
            ? x - y
            : String(x).localeCompare(String(y), 'zh-CN')
        return (
          (direction === 'asc' ? diff : -diff) || a.user.localeCompare(b.user)
        )
      })
  }, [rows, search, sort, direction])
  const active = rows.filter((row) => row.activeDays > 0).length
  const messages = rows.reduce((sum, row) => sum + row.userMessages, 0)
  const images = rows.reduce((sum, row) => sum + row.image2Images, 0)
  const amounts = rows.map(estimate)
  const amount = amounts.some((n) => n === null)
    ? null
    : amounts.reduce<number>((sum, n) => sum + (n ?? 0), 0)
  function sortBy(key: Sort) {
    setParams({
      usageSort: key,
      usageDir: sort === key && direction === 'desc' ? 'asc' : 'desc',
    })
  }
  return (
    <div className='space-y-6'>
      <div className='flex flex-wrap items-center justify-between gap-3'>
        <div>
          <h1 className='text-2xl font-semibold tracking-tight'>使用分析</h1>
          <p className='text-sm text-muted-foreground'>
            按上海时间汇总成员使用记录
          </p>
        </div>
        <div className='flex items-center gap-2'>
          <PeriodPicker value={span} />
          <Button
            variant='outline'
            disabled={
              preview ||
              !usage?.status.configured ||
              usage.status.running ||
              starting
            }
            onClick={() => void rescan()}
          >
            <RefreshCw />
            {usage?.status.running ? '扫描中' : '重新扫描'}
          </Button>
        </div>
      </div>
      {errors.usage && (
        <p role='alert' className='text-sm text-destructive'>
          {errors.usage}
        </p>
      )}
      {(scanError || usage?.status.error) && (
        <p role='alert' className='text-sm text-destructive'>
          {scanError || usage?.status.error}
        </p>
      )}
      {!report ? (
        <Card>
          <CardContent className='text-sm text-muted-foreground'>
            {usage?.status.error ||
              (usage?.status.configured === false
                ? '尚未配置租户目录'
                : '暂无使用报告')}
          </CardContent>
        </Card>
      ) : (
        <>
          <div className='grid gap-3 sm:grid-cols-2 xl:grid-cols-4'>
            <Metric
              title='活跃成员'
              value={fmt(active)}
              note={`共 ${fmt(rows.filter((r) => r.hasData).length)} 个租户有记录`}
            />
            <Metric
              title='用户消息'
              value={fmt(messages)}
              note='所选周期内的用户消息'
            />
            <Metric
              title='成功出图'
              value={fmt(images)}
              note='Image2 成功生成的张数'
            />
            <Metric
              title='生图费用估算'
              value={money(amount)}
              note='成功张数 × 模型单价，特殊任务按次'
            />
          </div>
          <Card>
            <CardHeader>
              <CardTitle>成员使用明细</CardTitle>
              <CardDescription>
                选择视图查看不同指标，点击表头排序。
              </CardDescription>
            </CardHeader>
            <CardContent className='space-y-4'>
              <div className='flex flex-wrap items-center justify-between gap-3'>
                <Tabs
                  value={view}
                  onValueChange={(v) =>
                    setParams({ usageView: v, usageSort: '', usageDir: 'desc' })
                  }
                >
                  <TabsList>
                    <TabsTrigger value='activity'>活跃</TabsTrigger>
                    <TabsTrigger value='output'>产出</TabsTrigger>
                    <TabsTrigger value='images'>生图估算</TabsTrigger>
                  </TabsList>
                </Tabs>
                <div className='relative'>
                  <Search className='absolute top-2.5 left-3 size-4 text-muted-foreground' />
                  <Input
                    className='pl-9'
                    placeholder='搜索成员、账号或角色'
                    value={search}
                    onChange={(e) => setParams({ usageSearch: e.target.value })}
                  />
                </div>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>
                      <Button
                        variant='ghost'
                        size='sm'
                        onClick={() => sortBy('name')}
                      >
                        成员
                        <ArrowUpDown />
                      </Button>
                    </TableHead>
                    <TableHead>角色</TableHead>
                    {columns[view].map((c) => (
                      <TableHead key={c.key}>
                        <Button
                          variant='ghost'
                          size='sm'
                          onClick={() => sortBy(c.key)}
                        >
                          {c.label}
                          <ArrowUpDown
                            className={
                              sort === c.key
                                ? 'text-foreground'
                                : 'text-muted-foreground'
                            }
                          />
                        </Button>
                      </TableHead>
                    ))}
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.map((row) => (
                    <TableRow key={row.user}>
                      <TableCell>
                        {can('/baoluo/users') ? (
                          <Button
                            variant='link'
                            className='h-auto p-0 font-medium'
                            onClick={() => openMember(row.user, 'usage')}
                          >
                            {row.name}
                          </Button>
                        ) : (
                          row.name
                        )}
                        <div className='text-xs text-muted-foreground'>
                          {row.user}
                        </div>
                      </TableCell>
                      <TableCell>{row.role}</TableCell>
                      {columns[view].map((c) => (
                        <TableCell key={c.key} className='tabular-nums'>
                          {cell(row, c.key)}
                        </TableCell>
                      ))}
                      <TableCell>
                        {can('/baoluo/users') && (
                          <Button
                            variant='outline'
                            size='sm'
                            onClick={() => openMember(row.user, 'usage')}
                          >
                            详情
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {!visible.length && (
                <p className='py-6 text-center text-sm text-muted-foreground'>
                  没有匹配的成员
                </p>
              )}
            </CardContent>
          </Card>
          <p className='text-xs text-muted-foreground'>
            报告生成于 {formatMs(report.generatedAt)}
            。费用为参考估算，单价或张数缺失时显示未知。
          </p>
        </>
      )}
    </div>
  )
}

export function MemberUsage({ user }: { user: string }) {
  const { usage, roles, errors } = useConsole()
  const params = useParams()
  const span = readRange(params)
  const report = usage?.report
  const days = useMemo(
    () => (report ? presetDays(report.generatedAt, span) : []),
    [report, span]
  )
  const row = useMemo(
    () =>
      report
        ? tenantRows(
            report,
            new Set(days.map((d) => d.date)),
            roles?.users ?? []
          ).find((r) => r.user === user)
        : undefined,
    [report, days, roles?.users, user]
  )
  const section = params.get('usageView') || 'activity'
  const points = report ? trend(report, days, 'userMessages', user) : []
  const max = Math.max(1, ...points.map((p) => p.value))
  const models = row ? imageModelUsage(row) : []
  const features = row ? rankFeatures([row], 'all', 12) : []
  const actions = row ? rankUiActions([row], 12) : []
  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <h2 className='text-lg font-semibold'>个人使用明细</h2>
        <PeriodPicker value={span} />
      </div>
      {errors.usage && (
        <p role='alert' className='text-sm text-destructive'>
          {errors.usage}
        </p>
      )}
      {!row ? (
        <p className='text-sm text-muted-foreground'>暂无该成员的使用记录</p>
      ) : (
        <>
          <div className='grid gap-3 sm:grid-cols-3'>
            <Metric
              title='用户消息'
              value={fmt(row.userMessages)}
              note={`${fmt(row.activeDays)} 个活跃日`}
            />
            <Metric
              title='成功出图'
              value={fmt(row.image2Images)}
              note={`${fmt(row.image2Jobs)} 个生图任务`}
            />
            <Metric
              title='生图费用估算'
              value={money(estimate(row))}
              note='按成功张数和模型单价计算'
            />
          </div>
          <Tabs
            value={section}
            onValueChange={(value) => setParams({ usageView: value })}
          >
            <TabsList>
              <TabsTrigger value='activity'>活跃</TabsTrigger>
              <TabsTrigger value='output'>产出</TabsTrigger>
              <TabsTrigger value='images'>生图估算</TabsTrigger>
            </TabsList>
          </Tabs>
          {section === 'output' && (
            <div className='grid gap-3 sm:grid-cols-3'>
              <Metric
                title='生图失败'
                value={fmt(row.image2Failed)}
                note='按失败张数统计'
              />
              <Metric
                title='商品套图'
                value={fmt(row.productOk)}
                note={'成功任务 · 失败 ' + fmt(row.productFailed) + ' 个'}
              />
              <Metric
                title='剪辑任务'
                value={fmt(row.scriptCutTasks)}
                note='所选周期内'
              />
            </div>
          )}
          {section !== 'activity' && (
            <Card>
              <CardHeader>
                <CardTitle>图片生成模型</CardTitle>
                <CardDescription>
                  普通生图按成功张数计价，图层拆分按任务计价。缺少单价或张数时显示未知。
                </CardDescription>
              </CardHeader>
              <CardContent>
                {!row.imageCountsVerified && models.length > 0 && (
                  <p className='mb-3 text-sm text-muted-foreground'>
                    旧报告无法确认成功张数，请重新扫描。
                  </p>
                )}
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>模型</TableHead>
                      <TableHead>任务</TableHead>
                      <TableHead>成功张数</TableHead>
                      <TableHead>单价</TableHead>
                      <TableHead>估算</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {models.map((m) => (
                      <TableRow key={m.model}>
                        <TableCell>{m.model}</TableCell>
                        <TableCell>{fmt(m.jobs)}</TableCell>
                        <TableCell>
                          {m.images === null ? '未知' : fmt(m.images)}
                        </TableCell>
                        <TableCell>
                          {IMAGE_CALL_PRICE_MILLI[m.model] === undefined
                            ? '未知'
                            : formatYuan(IMAGE_CALL_PRICE_MILLI[m.model]) +
                              (m.model.startsWith('nano-banana-3 图层拆分 · ')
                                ? ' / 任务'
                                : ' / 张')}
                        </TableCell>
                        <TableCell>{money(m.amount)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {!models.length && (
                  <p className='text-sm text-muted-foreground'>
                    所选周期内没有图片生成任务记录
                  </p>
                )}
              </CardContent>
            </Card>
          )}
          {section === 'activity' && (
            <>
              <Card>
                <CardHeader>
                  <CardTitle>消息趋势</CardTitle>
                  <CardDescription>每日用户消息数</CardDescription>
                </CardHeader>
                <CardContent>
                  <div
                    className='flex h-28 items-end gap-1'
                    role='img'
                    aria-label='每日用户消息数趋势'
                  >
                    {points.map((p) => (
                      <div
                        key={p.date}
                        title={`${p.date}：${p.value} 条`}
                        className='min-w-0 flex-1 rounded-t bg-primary/70'
                        style={{
                          height: `${Math.max(1, (p.value / max) * 100)}%`,
                        }}
                      />
                    ))}
                  </div>
                </CardContent>
              </Card>
              <Card>
                <CardHeader>
                  <CardTitle>功能使用</CardTitle>
                  <CardDescription>工具及技能调用次数</CardDescription>
                </CardHeader>
                <CardContent className='space-y-2'>
                  {features.length ? (
                    features.map((f) => (
                      <div key={f.id} className='flex justify-between text-sm'>
                        <span>{f.label}</span>
                        <span>{fmt(f.count)} 次</span>
                      </div>
                    ))
                  ) : (
                    <p className='text-sm text-muted-foreground'>
                      暂无功能调用
                    </p>
                  )}
                </CardContent>
              </Card>
              <Card>
                <CardHeader>
                  <CardTitle>界面操作</CardTitle>
                  <CardDescription>仅统计按钮点击</CardDescription>
                </CardHeader>
                <CardContent className='space-y-2'>
                  {actions.length ? (
                    actions.map((a) => (
                      <div key={a.id} className='flex justify-between text-sm'>
                        <span>{a.label}</span>
                        <span>{fmt(a.count)} 次</span>
                      </div>
                    ))
                  ) : (
                    <p className='text-sm text-muted-foreground'>
                      暂无界面操作
                    </p>
                  )}
                </CardContent>
              </Card>
            </>
          )}
        </>
      )}
    </div>
  )
}

export { ConsumptionPage } from './usage-consumption'
