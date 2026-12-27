import { useEffect, useMemo, useState } from 'react'
import { api, send, setParams, useConsole, useParams } from '@/baoluo/core'
import {
  ArrowUpDown,
  ChevronDown,
  Download,
  RefreshCw,
  Search,
} from 'lucide-react'
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { toast } from 'sonner'
import { clampPage } from '@/lib/pagination'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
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
import { DataPagination } from '@/components/data-pagination'
import { PageHeader } from '@/components/page-header'
import { StatusTag } from '@/components/status-tag'
import type { UsageReportData } from '../../../shared/baoluo/types'
import {
  USAGE_MEMBERS_TABLE_SCROLL,
  USAGE_RANK_TABLE_SCROLL,
  readUsageSection,
  usageMembersTabLabel,
  usageSectionParam,
  type UsageSection,
} from './content-split-logic'
import { rolesRefreshHint } from './refresh-merge'
import { TenantActivityPanel } from './tenant-activity-panel'
import {
  analyticsRangeQuery,
  emptyImageGenFunnel,
  hasAnalyticsData,
  memberAnalytics,
  retentionStatusLabel,
  type AnalyticsMember,
  type UsageAnalyticsReport,
} from './usage-analytics-logic'
import {
  AdoptionSummaryCard,
  CostCompareCard,
  FunnelTabPanel,
  ImageFunnelCard,
  MemberAdoptionList,
  RetentionOverviewCard,
} from './usage-analytics-panels'
import {
  categoryShare,
  compareDelta,
  dailyTrend,
  dayOf,
  downloadCsv,
  filterMembers,
  formatCount,
  formatMs,
  formatRate,
  formatYuan,
  IMAGE_COST_CAPTION,
  imageCostSummary,
  imageModelUsage,
  modelShare,
  presetDays,
  presetLabel,
  previousAvailable,
  previousDays,
  rangeLastActiveText,
  rankByKind,
  readUsageRange,
  rowsCsv,
  siteTotals,
  sortMembers,
  tenantRows,
  topShareText,
  USAGE_RANGES,
  type MemberFocus,
  type MemberSort,
  type RankKind,
  type TenantRow,
  type TrendPoint,
} from './usage-logic'

const usageTabTriggerClass =
  'rounded-none border-0 border-b-2 border-transparent bg-transparent px-3 shadow-none data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none'

const rankTabs: { id: RankKind; label: string }[] = [
  { id: 'tool', label: '工具' },
  { id: 'skill', label: '技能' },
  { id: 'ui', label: '界面点击' },
  { id: 'model', label: '对话模型' },
  { id: 'image2Model', label: '生图模型' },
]

const sortColumns: { key: MemberSort; label: string }[] = [
  { key: 'activeDays', label: '活跃天数' },
  { key: 'last', label: '最近活跃' },
  { key: 'sessions', label: '会话数' },
  { key: 'turns', label: '对话轮次' },
  { key: 'toolCalls', label: '工具调用' },
  { key: 'toolRate', label: '出错率' },
  { key: 'image2Jobs', label: '生图任务' },
  { key: 'image2Images', label: '出图张数' },
  { key: 'imageRate', label: '生图失败率' },
  { key: 'product', label: '商品套图' },
  { key: 'cuts', label: '视频剪辑' },
]

function PeriodPicker({ value, param }: { value: number; param: string }) {
  return (
    <Select
      value={String(value)}
      onValueChange={(next) =>
        setParams({
          [param]: next,
          ...(param === 'usageRange' ? { usagePage: '' } : {}),
        })
      }
    >
      <SelectTrigger aria-label='统计周期' className='w-[6.5rem]'>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {USAGE_RANGES.map((span) => (
          <SelectItem key={span} value={String(span)}>
            {presetLabel(span)}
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
  delta,
}: {
  title: string
  value: string
  note: string
  delta?: string
}) {
  return (
    <Card className='min-w-0 gap-1 py-2.5'>
      <CardHeader className='px-4'>
        <CardDescription className='truncate'>{title}</CardDescription>
        <CardTitle className='truncate text-xl tabular-nums'>{value}</CardTitle>
      </CardHeader>
      <CardContent className='space-y-0.5 px-4 text-xs text-muted-foreground'>
        {note ? <div className='truncate'>{note}</div> : null}
        {delta ? <div className='truncate'>{delta}</div> : null}
      </CardContent>
    </Card>
  )
}

function ShareList({
  title,
  items,
  empty,
  framed = true,
  limit = 8,
}: {
  title: string
  items: { id: string; label: string; count: number; pct: number }[]
  empty: string
  framed?: boolean
  limit?: number
}) {
  const body = items.length ? (
    items.slice(0, limit).map((item) => (
      <div key={item.id} className='space-y-1'>
        <div className='flex justify-between gap-2 text-sm'>
          <span className='min-w-0 truncate' title={item.label}>
            {item.label}
          </span>
          <span className='shrink-0 text-muted-foreground tabular-nums'>
            {formatCount(item.count)} · {Math.round(item.pct)}%
          </span>
        </div>
        <div className='h-1.5 overflow-hidden rounded-full bg-muted'>
          <div
            className='h-full rounded-full bg-primary'
            style={{ width: `${Math.max(2, item.pct)}%` }}
          />
        </div>
      </div>
    ))
  ) : (
    <p className='text-sm text-muted-foreground'>{empty}</p>
  )
  if (!framed) {
    return (
      <div className='space-y-2'>
        <div className='text-sm font-medium'>{title}</div>
        {body}
      </div>
    )
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent className='space-y-2'>{body}</CardContent>
    </Card>
  )
}

function DailyTrendChart({
  data,
  compact = false,
}: {
  data: TrendPoint[]
  compact?: boolean
}) {
  return (
    <div
      className={
        compact
          ? 'h-36 w-full min-w-0 overflow-hidden'
          : 'h-40 w-full min-w-0 overflow-hidden lg:h-44'
      }
    >
      <ResponsiveContainer width='100%' height='100%'>
        <LineChart data={data}>
          <CartesianGrid stroke='var(--border)' strokeDasharray='3 3' />
          <XAxis dataKey='label' tick={{ fontSize: 11 }} minTickGap={16} />
          <YAxis tick={{ fontSize: 11 }} allowDecimals={false} width={28} />
          <Tooltip />
          {!compact && (
            <Line
              type='monotone'
              dataKey='active'
              name='活跃成员'
              stroke='var(--chart-1)'
              dot={false}
            />
          )}
          <Line
            type='monotone'
            dataKey='turns'
            name='对话轮次'
            stroke={compact ? 'var(--chart-1)' : 'var(--chart-2)'}
            dot={false}
          />
          <Line
            type='monotone'
            dataKey='image2Images'
            name='出图张数'
            stroke='var(--chart-3)'
            dot={false}
          />
          <Line
            type='monotone'
            dataKey='image2Failed'
            name='生图失败'
            stroke='var(--chart-5)'
            dot={false}
          />
          <Line
            type='monotone'
            dataKey='toolCalls'
            name='工具调用'
            stroke='var(--chart-4)'
            dot={false}
          />
          {!compact && (
            <Line
              type='monotone'
              dataKey='toolErrors'
              name='工具出错'
              stroke='var(--destructive)'
              dot={false}
            />
          )}
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}

function useUsageAnalytics(
  days: { date: string }[],
  enabled: boolean,
  nonce: number
) {
  const [result, setResult] = useState<{
    key: string
    analytics: UsageAnalyticsReport | null
    error: string
  }>({ key: '', analytics: null, error: '' })
  const query = analyticsRangeQuery(days)
  const active = enabled && !!query
  const requestKey = active ? `${query}#${nonce}` : ''
  useEffect(() => {
    if (!requestKey) return
    let cancelled = false
    void api<UsageAnalyticsReport>(`/api/usage/analytics?${query}`)
      .then((value) => {
        if (cancelled) return
        setResult({ key: requestKey, analytics: value, error: '' })
      })
      .catch((cause) => {
        if (cancelled) return
        setResult({
          key: requestKey,
          analytics: null,
          error: cause instanceof Error ? cause.message : '读取使用分析失败',
        })
      })
    return () => {
      cancelled = true
    }
  }, [query, requestKey])
  return {
    analytics: active ? result.analytics : null,
    error: active && result.key === requestKey ? result.error : '',
    loading: active && result.key !== requestKey,
  }
}

function MemberDetail({
  row,
  now,
  report,
  days,
  analyticsMember,
  analyticsReady,
  analyticsLoading,
}: {
  row: TenantRow
  now: number
  report: UsageReportData
  days: { date: string; label: string; weekend: boolean }[]
  analyticsMember?: AnalyticsMember | null
  analyticsReady?: boolean
  analyticsLoading?: boolean
}) {
  const models = imageModelUsage(row)
  const cost = imageCostSummary(models)
  const trend = dailyTrend(report, days, row.user)
  const ratios = categoryShare([row], 'image2Ratio')
  const templates = categoryShare([row], 'productTemplate')
  const ranges = categoryShare([row], 'productRange')
  const modes = categoryShare([row], 'scriptCutMode')
  const chats = modelShare([row])
  const memberFunnel = analyticsMember?.funnel ?? emptyImageGenFunnel()
  return (
    <div className='min-w-0 space-y-4 overflow-x-hidden'>
      <div className='flex flex-wrap gap-2'>
        <StatusTag tone={row.activeDays > 0 ? 'success' : 'muted'}>
          {row.activeDays > 0 ? '活跃' : '沉默'}
        </StatusTag>
        <StatusTag>
          留存 ·{' '}
          {analyticsMember
            ? analyticsMember.retentionStatusLabel ||
              retentionStatusLabel(analyticsMember.retentionStatus)
            : '未知'}
        </StatusTag>
        <StatusTag>
          最近活跃 {rangeLastActiveText(row.rangeLastActive, row.hasData, now)}
        </StatusTag>
      </div>
      <div className='grid gap-3 sm:grid-cols-2'>
        <div>
          <div className='text-xs text-muted-foreground'>首次活跃</div>
          <div className='text-sm font-medium'>{formatMs(row.firstActive)}</div>
        </div>
        <div>
          <div className='text-xs text-muted-foreground'>最近活跃</div>
          <div className='text-sm font-medium'>
            {rangeLastActiveText(row.rangeLastActive, row.hasData, now)}
          </div>
        </div>
      </div>
      <Card className='min-w-0 gap-2 py-3'>
        <CardHeader className='px-4'>
          <CardTitle>个人每日趋势</CardTitle>
          <CardDescription>当前统计周期 · 上海日期</CardDescription>
        </CardHeader>
        <CardContent className='px-4'>
          <DailyTrendChart data={trend} compact />
        </CardContent>
      </Card>
      {analyticsLoading ? (
        <Card className='min-w-0 gap-2 py-3'>
          <CardHeader className='px-4'>
            <CardTitle>个人功能采纳</CardTitle>
          </CardHeader>
          <CardContent className='px-4 text-sm text-muted-foreground'>
            正在读取个人功能采纳
          </CardContent>
        </Card>
      ) : analyticsReady === false ? (
        <Card className='min-w-0 gap-2 py-3'>
          <CardHeader className='px-4'>
            <CardTitle>个人功能采纳</CardTitle>
          </CardHeader>
          <CardContent className='px-4 text-sm text-muted-foreground'>
            埋点数据尚未产生
          </CardContent>
        </Card>
      ) : (
        <MemberAdoptionList features={analyticsMember?.adoption} />
      )}
      {analyticsLoading ? (
        <Card className='min-w-0 gap-2 py-3'>
          <CardHeader className='px-4'>
            <CardTitle>个人生图漏斗</CardTitle>
          </CardHeader>
          <CardContent className='px-4 text-sm text-muted-foreground'>
            正在读取个人生图漏斗
          </CardContent>
        </Card>
      ) : analyticsReady === false ? (
        <Card className='min-w-0 gap-2 py-3'>
          <CardHeader className='px-4'>
            <CardTitle>个人生图漏斗</CardTitle>
          </CardHeader>
          <CardContent className='px-4 text-sm text-muted-foreground'>
            埋点数据尚未产生
          </CardContent>
        </Card>
      ) : (
        <ImageFunnelCard funnel={memberFunnel} compact />
      )}
      <Card className='min-w-0 gap-2 py-3'>
        <CardHeader className='px-4'>
          <CardTitle>生图费用估算</CardTitle>
          <CardDescription>{IMAGE_COST_CAPTION}</CardDescription>
        </CardHeader>
        <CardContent className='space-y-1 px-4 text-sm'>
          <div className='text-xl font-medium tabular-nums'>
            {cost.total === null ? '—' : formatYuan(cost.total)}
          </div>
          {cost.unpriced > 0 ? (
            <p className='text-xs text-muted-foreground'>
              {cost.unpriced} 个模型单价或张数未知，未计入合计
            </p>
          ) : (
            <p className='text-xs text-muted-foreground'>
              {cost.total === 0 && !models.length
                ? '所选周期没有可计价的生图任务'
                : '已按成功出图张数计价；图层拆分按任务计价'}
            </p>
          )}
        </CardContent>
      </Card>
      <Collapsible className='rounded-lg border border-border'>
        <CollapsibleTrigger className='flex w-full items-center gap-2 px-4 py-3 text-start text-sm font-medium'>
          <ChevronDown className='size-4 shrink-0 text-muted-foreground transition-transform [[data-state=closed]_&]:-rotate-90' />
          更多分布
        </CollapsibleTrigger>
        <CollapsibleContent className='space-y-4 px-4 pb-4'>
          <ShareList
            title='对话模型占比'
            items={chats}
            empty='所选周期没有对话模型记录'
          />
          <ShareList
            title='生图画面比例'
            items={ratios}
            empty='所选周期没有画面比例记录'
          />
          <Card>
            <CardHeader>
              <CardTitle>生图模型分布</CardTitle>
              <CardDescription>{IMAGE_COST_CAPTION}</CardDescription>
            </CardHeader>
            <CardContent className='min-w-0 overflow-x-auto'>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>模型</TableHead>
                    <TableHead>任务</TableHead>
                    <TableHead>出图</TableHead>
                    <TableHead>估算费用</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {models.map((item) => (
                    <TableRow key={item.model}>
                      <TableCell
                        className='max-w-40 truncate'
                        title={item.model}
                      >
                        {item.model}
                      </TableCell>
                      <TableCell className='tabular-nums'>
                        {formatCount(item.jobs)}
                      </TableCell>
                      <TableCell className='tabular-nums'>
                        {item.images === null
                          ? '未知'
                          : formatCount(item.images)}
                      </TableCell>
                      <TableCell className='tabular-nums'>
                        {item.amount === null
                          ? '未计价'
                          : formatYuan(item.amount)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {!models.length && (
                <p className='text-sm text-muted-foreground'>
                  所选周期没有生图任务
                </p>
              )}
              {models.length > 0 && (
                <p className='mt-2 text-xs text-muted-foreground'>
                  {cost.unpriced ? '已知费用' : '合计'}{' '}
                  {cost.total === null ? '—' : formatYuan(cost.total)}
                  {cost.unpriced ? ` · ${cost.unpriced} 个模型未计价` : ''}
                </p>
              )}
            </CardContent>
          </Card>
          <ShareList
            title='套图模板'
            items={templates}
            empty='所选周期没有套图模板记录'
          />
          <ShareList
            title='套图范围'
            items={ranges}
            empty='所选周期没有套图范围记录'
          />
          <ShareList
            title='视频剪辑模式'
            items={modes}
            empty='所选周期没有剪辑模式记录'
          />
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

export function UsagePage() {
  const { usage, roles, errors, refresh } = useConsole()
  const [scanError, setScanError] = useState('')
  const [starting, setStarting] = useState(false)
  const [detailUser, setDetailUser] = useState<string | null>(null)
  const [rankKind, setRankKind] = useState<RankKind>('tool')
  const [usagePageSize, setUsagePageSize] = useState(20)
  const [analyticsNonce, setAnalyticsNonce] = useState(0)
  useEffect(() => {
    if (!usage?.status.running) return
    const timer = window.setInterval(() => void refresh(), 2000)
    return () => window.clearInterval(timer)
  }, [usage?.status.running, refresh])
  async function rescan() {
    setStarting(true)
    try {
      const result = await send<{ started: boolean }>(
        'POST',
        '/api/usage/refresh'
      )
      setScanError('')
      toast.success(result.started ? '已开始扫描' : '正在扫描中')
      setAnalyticsNonce((value) => value + 1)
      await refresh()
    } catch (cause) {
      setScanError(cause instanceof Error ? cause.message : '扫描失败')
    } finally {
      setStarting(false)
    }
  }
  const params = useParams()
  const section = readUsageSection(params.get('usageSection'))
  const span = readUsageRange(params.get('usageRange'))
  const search = params.get('usageSearch') ?? ''
  const focus = (params.get('usageFocus') as MemberFocus | null) ?? 'all'
  const safeFocus: MemberFocus =
    focus === 'silent' || focus === 'errors' ? focus : 'all'
  const rawSort = params.get('usageSort') as MemberSort | null
  const validSort: MemberSort[] = [
    'name',
    ...sortColumns.map((item) => item.key),
  ]
  const sort: MemberSort =
    rawSort && validSort.includes(rawSort) ? rawSort : 'turns'
  const direction = params.get('usageDir') === 'asc' ? 'asc' : 'desc'
  const report = usage?.report
  const now = report?.generatedAt ?? usage?.status.generatedAt ?? 0
  const days = useMemo(
    () => (report ? presetDays(now, span) : []),
    [report, now, span]
  )
  const {
    analytics,
    error: analyticsError,
    loading: analyticsLoading,
  } = useUsageAnalytics(days, !!report, analyticsNonce + now)
  const analyticsReady = hasAnalyticsData(analytics)
  const rows = useMemo(
    () =>
      report
        ? tenantRows(
            report,
            new Set(days.map((day) => day.date)),
            roles?.users ?? []
          )
        : [],
    [report, days, roles?.users]
  )
  const spanDays = span === -1 ? 1 : span
  const windowDays = usage?.status.days ?? 90
  const prevRows = useMemo(() => {
    if (!report || !previousAvailable(spanDays, windowDays)) return null
    const prev = previousDays(days)
    if (report.since && prev[0] && prev[0].date < dayOf(report.since))
      return null
    return tenantRows(
      report,
      new Set(prev.map((day) => day.date)),
      roles?.users ?? []
    )
  }, [report, spanDays, windowDays, days, roles?.users])
  const totals = siteTotals(rows)
  const prior = prevRows ? siteTotals(prevRows) : null
  const visible = useMemo(
    () => sortMembers(filterMembers(rows, search, safeFocus), sort, direction),
    [rows, search, safeFocus, sort, direction]
  )
  const trend = report ? dailyTrend(report, days) : []
  const ranks = rankByKind(rows, rankKind, Number.MAX_SAFE_INTEGER)
  const usagePage = clampPage(
    Number(params.get('usagePage')) || 1,
    visible.length,
    usagePageSize
  )
  const pagedMembers = visible.slice(
    (usagePage - 1) * usagePageSize,
    usagePage * usagePageSize
  )
  const imageModels = categoryShare(rows, 'image2Model')
  const imageRatios = categoryShare(rows, 'image2Ratio')
  const productTemplates = categoryShare(rows, 'productTemplate')
  const productRanges = categoryShare(rows, 'productRange')
  const cutModes = categoryShare(rows, 'scriptCutMode')
  const detail = rows.find((row) => row.user === detailUser) ?? null
  const detailAnalytics = detail
    ? memberAnalytics(analytics, detail.user)
    : null
  function sortBy(key: MemberSort) {
    setParams({
      usageSort: key,
      usageDir: sort === key && direction === 'desc' ? 'asc' : 'desc',
      usagePage: '',
    })
  }
  function exportCsv() {
    if (!report) return
    downloadCsv(
      `租户用量-${presetLabel(span)}-${formatMs(now).slice(0, 5).replace('-', '')}.csv`,
      rowsCsv(visible, now)
    )
  }
  return (
    <div className='max-w-full min-w-0 space-y-2 overflow-x-hidden'>
      <PageHeader title='使用分析' />
      <div className='flex max-w-full min-w-0 flex-wrap items-end justify-between gap-2 border-b border-border'>
        {report ? (
          <Tabs
            value={section}
            onValueChange={(value) =>
              setParams({
                usageSection: usageSectionParam(value as UsageSection),
              })
            }
            className='min-w-0 gap-0'
          >
            <TabsList className='h-auto min-h-10 w-full max-w-full flex-wrap justify-start rounded-none bg-transparent p-0'>
              <TabsTrigger value='overview' className={usageTabTriggerClass}>
                数据总览
              </TabsTrigger>
              <TabsTrigger value='funnel' className={usageTabTriggerClass}>
                功能与漏斗
              </TabsTrigger>
              <TabsTrigger value='members' className={usageTabTriggerClass}>
                {usageMembersTabLabel(rows.length)}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        ) : (
          <div />
        )}
        <div className='mb-1.5 flex max-w-full min-w-0 flex-wrap items-center gap-2'>
          <PeriodPicker value={span} param='usageRange' />
          <Button
            variant='outline'
            disabled={
              !usage?.status.configured || usage.status.running || starting
            }
            onClick={() => void rescan()}
          >
            <RefreshCw />
            {usage?.status.running || starting ? '刷新中' : '手动刷新'}
          </Button>
          <Button variant='outline' disabled={!report} onClick={exportCsv}>
            <Download />
            导出 CSV
          </Button>
        </div>
      </div>
      {errors.usage && (
        <p role='alert' className='text-sm text-destructive'>
          {errors.usage}
        </p>
      )}
      {analyticsError && (
        <p role='alert' className='text-sm text-destructive'>
          {analyticsError}
        </p>
      )}
      {errors.roles && (
        <p role='status' className='text-sm text-warning'>
          {rolesRefreshHint(errors.roles, !!roles)}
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
        <div className='max-w-full min-w-0 space-y-2'>
          {section === 'overview' && (
            <>
              <div className='grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5'>
                <Metric
                  title='活跃成员'
                  value={formatCount(totals.active)}
                  note={`已开通 ${formatCount(totals.opened)} 人`}
                  delta={
                    compareDelta(totals.active, prior ? prior.active : null)
                      .text
                  }
                />
                <Metric
                  title='会话 / 对话轮次'
                  value={`${formatCount(totals.sessions)} / ${formatCount(totals.turns)}`}
                  note=''
                  delta={
                    compareDelta(totals.turns, prior ? prior.turns : null).text
                  }
                />
                <Metric
                  title='工具调用 / 出错率'
                  value={`${formatCount(totals.toolCalls)} / ${formatRate(totals.toolErrors, totals.toolCalls)}`}
                  note={`出错 ${formatCount(totals.toolErrors)} 次`}
                  delta={
                    compareDelta(
                      totals.toolCalls,
                      prior ? prior.toolCalls : null
                    ).text
                  }
                />
                <Metric
                  title='生图任务 / 出图'
                  value={`${formatCount(totals.image2Jobs)} / ${formatCount(totals.image2Images)}`}
                  note={`失败率 ${formatRate(totals.image2Failed, totals.image2Jobs)}`}
                  delta={
                    compareDelta(
                      totals.image2Images,
                      prior ? prior.image2Images : null
                    ).text
                  }
                />
                <Metric
                  title='套图 / 视频剪辑'
                  value={`${formatCount(totals.productOk + totals.productFailed + totals.productOther)} / ${formatCount(totals.scriptCutTasks)}`}
                  note={`套图成功 ${formatCount(totals.productOk)} · 失败 ${formatCount(totals.productFailed)}`}
                  delta={
                    compareDelta(
                      totals.productOk + totals.scriptCutTasks,
                      prior ? prior.productOk + prior.scriptCutTasks : null
                    ).text
                  }
                />
              </div>
              <div className='grid min-w-0 items-stretch gap-2 lg:grid-cols-12'>
                <Card className='flex min-h-0 min-w-0 flex-col gap-2 py-3 lg:col-span-7'>
                  <CardHeader className='flex flex-row items-center justify-between px-4'>
                    <CardTitle>全站每日趋势</CardTitle>
                    <span className='text-xs text-muted-foreground'>
                      上海日期
                    </span>
                  </CardHeader>
                  <CardContent className='px-4'>
                    <DailyTrendChart data={trend} />
                  </CardContent>
                </Card>
                <Card className='flex min-h-0 min-w-0 flex-col gap-2 py-3 lg:col-span-5 lg:h-full'>
                  <CardHeader className='px-4'>
                    <CardTitle>成员排行</CardTitle>
                  </CardHeader>
                  <CardContent className='flex min-h-0 flex-1 flex-col gap-2 px-4'>
                    <Tabs
                      value={rankKind}
                      onValueChange={(value) => setRankKind(value as RankKind)}
                    >
                      <TabsList className='flex h-auto max-w-full flex-wrap'>
                        {rankTabs.map((tab) => (
                          <TabsTrigger key={tab.id} value={tab.id}>
                            {tab.label}
                          </TabsTrigger>
                        ))}
                      </TabsList>
                    </Tabs>
                    <div
                      className={
                        USAGE_RANK_TABLE_SCROLL + ' max-h-44 lg:max-h-none'
                      }
                    >
                      <Table>
                        <TableHeader className='sticky top-0 z-10'>
                          <TableRow>
                            <TableHead>名称</TableHead>
                            <TableHead>调用次数</TableHead>
                            <TableHead>使用人数</TableHead>
                            <TableHead>出错率</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {ranks.map((item) => (
                            <TableRow key={item.id}>
                              <TableCell>{item.label}</TableCell>
                              <TableCell className='tabular-nums'>
                                {formatCount(item.count)}
                              </TableCell>
                              <TableCell className='tabular-nums'>
                                {formatCount(item.tenants)}
                              </TableCell>
                              <TableCell className='tabular-nums'>
                                {formatRate(item.errors, item.count)}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                    {!ranks.length && (
                      <p className='text-sm text-muted-foreground'>
                        所选周期没有该类调用记录
                      </p>
                    )}
                  </CardContent>
                </Card>
              </div>
              <div className='grid min-w-0 gap-2 md:grid-cols-2 lg:grid-cols-3'>
                <Card className='min-w-0 gap-2 py-3'>
                  <CardHeader className='px-4'>
                    <CardTitle>生图专题</CardTitle>
                    <CardDescription>
                      任务 {formatCount(totals.image2Jobs)} · 出图{' '}
                      {formatCount(totals.image2Images)} · 失败率{' '}
                      {formatRate(totals.image2Failed, totals.image2Jobs)}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className='grid gap-2 px-4'>
                    <ShareList
                      framed={false}
                      title='画面比例'
                      items={imageRatios}
                      empty='暂无画面比例'
                      limit={3}
                    />
                    <ShareList
                      framed={false}
                      title='模型分布'
                      items={imageModels}
                      empty='暂无生图模型'
                      limit={3}
                    />
                  </CardContent>
                </Card>
                <Card className='min-w-0 gap-2 py-3'>
                  <CardHeader className='px-4'>
                    <CardTitle>商品套图</CardTitle>
                    <CardDescription>
                      成功 {formatCount(totals.productOk)} · 失败{' '}
                      {formatCount(totals.productFailed)} · 其他{' '}
                      {formatCount(totals.productOther)}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className='grid gap-2 px-4'>
                    <ShareList
                      framed={false}
                      title='按模板'
                      items={productTemplates}
                      empty='暂无套图模板'
                      limit={3}
                    />
                    <ShareList
                      framed={false}
                      title='按范围'
                      items={productRanges}
                      empty='暂无套图范围'
                      limit={3}
                    />
                  </CardContent>
                </Card>
                <Card className='min-w-0 gap-2 py-3 md:col-span-2 lg:col-span-1'>
                  <CardHeader className='px-4'>
                    <CardTitle>视频剪辑</CardTitle>
                  </CardHeader>
                  <CardContent className='px-4'>
                    <ShareList
                      framed={false}
                      title='按模式'
                      items={cutModes}
                      empty='所选周期没有视频剪辑记录'
                      limit={3}
                    />
                  </CardContent>
                </Card>
              </div>
              <div className='grid min-w-0 gap-2 lg:grid-cols-2'>
                <RetentionOverviewCard
                  analytics={analytics}
                  loading={analyticsLoading}
                />
                <AdoptionSummaryCard
                  analytics={analytics}
                  loading={analyticsLoading}
                />
              </div>
              <CostCompareCard
                analytics={analytics}
                loading={analyticsLoading}
              />
            </>
          )}
          {section === 'funnel' && (
            <FunnelTabPanel
              analytics={analytics}
              loading={analyticsLoading}
              error={analyticsError}
            />
          )}
          {section === 'members' && (
            <Card className='max-w-full min-w-0 gap-3 py-4'>
              <CardHeader className='px-4'>
                <CardTitle>成员核心总表</CardTitle>
              </CardHeader>
              <CardContent className='max-w-full min-w-0 space-y-0 px-0'>
                <div className='flex max-w-full min-w-0 flex-wrap items-center gap-2 border-b border-border px-4 py-3'>
                  <Button
                    size='sm'
                    variant={safeFocus === 'all' ? 'default' : 'outline'}
                    onClick={() => setParams({ usageFocus: '', usagePage: '' })}
                  >
                    全部成员
                  </Button>
                  <Button
                    size='sm'
                    variant={safeFocus === 'silent' ? 'default' : 'outline'}
                    onClick={() =>
                      setParams({
                        usageFocus: safeFocus === 'silent' ? '' : 'silent',
                        usagePage: '',
                      })
                    }
                  >
                    沉默成员
                  </Button>
                  <Button
                    size='sm'
                    variant={safeFocus === 'errors' ? 'default' : 'outline'}
                    onClick={() =>
                      setParams({
                        usageFocus: safeFocus === 'errors' ? '' : 'errors',
                        usagePage: '',
                      })
                    }
                  >
                    高报错成员
                  </Button>
                  <div className='relative ml-auto max-w-full min-w-0'>
                    <Search className='absolute top-2.5 left-3 size-4 text-muted-foreground' />
                    <Input
                      className='w-full max-w-full pl-9 sm:w-64'
                      placeholder='搜索成员、账号或角色'
                      value={search}
                      onChange={(event) =>
                        setParams({
                          usageSearch: event.target.value,
                          usagePage: '',
                        })
                      }
                    />
                  </div>
                </div>
                <div className={USAGE_MEMBERS_TABLE_SCROLL}>
                  <Table className='min-w-[72rem]'>
                    <TableHeader className='sticky top-0 z-10'>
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
                        {sortColumns.map((column) => (
                          <TableHead key={column.key}>
                            <Button
                              variant='ghost'
                              size='sm'
                              onClick={() => sortBy(column.key)}
                            >
                              {column.label}
                              <ArrowUpDown
                                className={
                                  sort === column.key
                                    ? 'text-foreground'
                                    : 'text-muted-foreground'
                                }
                              />
                            </Button>
                          </TableHead>
                        ))}
                        <TableHead>对话模型占比</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {pagedMembers.map((row) => (
                        <TableRow key={row.user}>
                          <TableCell>
                            <div className='flex flex-wrap items-center gap-2'>
                              <Button
                                variant='link'
                                className='h-auto p-0 font-medium'
                                onClick={() => setDetailUser(row.user)}
                              >
                                {row.name}
                              </Button>
                              {memberAnalytics(analytics, row.user) ? (
                                <StatusTag>
                                  留存 ·{' '}
                                  {memberAnalytics(analytics, row.user)
                                    ?.retentionStatusLabel ||
                                    retentionStatusLabel(
                                      memberAnalytics(analytics, row.user)
                                        ?.retentionStatus
                                    )}
                                </StatusTag>
                              ) : null}
                            </div>
                            <div className='text-xs text-muted-foreground'>
                              {row.user}
                            </div>
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatCount(row.activeDays)}
                          </TableCell>
                          <TableCell>
                            {rangeLastActiveText(
                              row.rangeLastActive,
                              row.hasData,
                              now
                            )}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatCount(row.sessions)}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatCount(row.turns)}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatCount(row.toolCalls)}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatRate(row.toolErrors, row.toolCalls)}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatCount(row.image2Jobs)}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatCount(row.image2Images)}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatRate(row.image2Failed, row.image2Jobs)}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatCount(row.productOk)}/
                            {formatCount(row.productFailed)}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatCount(row.scriptCutTasks)}
                          </TableCell>
                          <TableCell className='max-w-48 text-xs whitespace-normal'>
                            {topShareText(modelShare([row]))}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                {!visible.length && (
                  <p className='py-6 text-center text-sm text-muted-foreground'>
                    没有匹配的成员
                  </p>
                )}
                <div className='px-4 py-3'>
                  <DataPagination
                    total={visible.length}
                    page={usagePage}
                    pageSize={usagePageSize}
                    onPageChange={(page) =>
                      setParams({ usagePage: page <= 1 ? '' : String(page) })
                    }
                    onPageSizeChange={(size) => {
                      setUsagePageSize(size)
                      setParams({ usagePage: '' })
                    }}
                  />
                </div>
              </CardContent>
            </Card>
          )}
          <p className='text-xs text-muted-foreground'>
            报告生成于 {formatMs(report.generatedAt)}
            {!prior ? ' 当前周期无法计算环比。' : ''}
          </p>
        </div>
      )}
      <Sheet
        open={!!detail}
        onOpenChange={(open) => !open && setDetailUser(null)}
      >
        <SheetContent className='w-full overflow-y-auto sm:max-w-lg'>
          <SheetHeader>
            <SheetTitle>
              {detail ? `${detail.name}的使用明细` : '使用明细'}
            </SheetTitle>
            <SheetDescription className='sr-only'>使用明细</SheetDescription>
          </SheetHeader>
          <div className='px-4 pb-6'>
            {detail && report ? (
              <div className='space-y-4'>
                <TenantActivityPanel key={detail.user} tenant={detail.user} />
                <MemberDetail
                  row={detail}
                  now={now}
                  report={report}
                  days={days}
                  analyticsMember={detailAnalytics}
                  analyticsReady={analyticsReady}
                  analyticsLoading={analyticsLoading}
                />
              </div>
            ) : null}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}

export function MemberUsage({ user }: { user: string }) {
  const { usage, roles, errors } = useConsole()
  const params = useParams()
  const span = readUsageRange(params.get('usageRange'))
  const report = usage?.report
  const now = report?.generatedAt ?? usage?.status.generatedAt ?? 0
  const days = useMemo(
    () => (report ? presetDays(now, span) : []),
    [report, now, span]
  )
  const { analytics, loading: analyticsLoading } = useUsageAnalytics(
    days,
    !!report,
    now
  )
  const row = useMemo(
    () =>
      report
        ? tenantRows(
            report,
            new Set(days.map((day) => day.date)),
            roles?.users ?? []
          ).find((item) => item.user === user)
        : undefined,
    [report, days, roles?.users, user]
  )
  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <h2 className='text-lg font-semibold'>个人使用明细</h2>
        <PeriodPicker value={span} param='usageRange' />
      </div>
      {errors.usage && (
        <p role='alert' className='text-sm text-destructive'>
          {errors.usage}
        </p>
      )}
      {errors.roles && (
        <p role='status' className='text-sm text-warning'>
          {rolesRefreshHint(errors.roles, !!roles)}
        </p>
      )}
      {!row ? (
        <p className='text-sm text-muted-foreground'>暂无该成员的使用记录</p>
      ) : (
        <>
          <div className='flex flex-wrap gap-2'>
            <StatusTag tone={row.activeDays > 0 ? 'success' : 'muted'}>
              {row.activeDays > 0 ? '周期内活跃' : '周期内沉默'}
            </StatusTag>
            <StatusTag>{formatCount(row.activeDays)} 个活跃日</StatusTag>
          </div>
          <div className='grid gap-3 sm:grid-cols-3'>
            <Metric
              title='会话 / 轮次'
              value={`${formatCount(row.sessions)} / ${formatCount(row.turns)}`}
              note={topShareText(modelShare([row]))}
            />
            <Metric
              title='生图任务 / 出图'
              value={`${formatCount(row.image2Jobs)} / ${formatCount(row.image2Images)}`}
              note={`失败率 ${formatRate(row.image2Failed, row.image2Jobs)}`}
            />
            <Metric
              title='套图 / 剪辑'
              value={`${formatCount(row.productOk)} / ${formatCount(row.scriptCutTasks)}`}
              note={`套图失败 ${formatCount(row.productFailed)}`}
            />
          </div>
          {report ? (
            <MemberDetail
              row={row}
              now={now}
              report={report}
              days={days}
              analyticsMember={memberAnalytics(analytics, row.user)}
              analyticsReady={hasAnalyticsData(analytics)}
              analyticsLoading={analyticsLoading}
            />
          ) : null}
        </>
      )}
    </div>
  )
}

export { ConsumptionPage } from './usage-consumption'
