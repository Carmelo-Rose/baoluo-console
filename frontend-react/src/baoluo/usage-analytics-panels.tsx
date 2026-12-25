import { go } from '@/baoluo/core'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  ANALYTICS_EMPTY_HINT,
  ENTRY_ACTION_NOTE,
  FUNNEL_JOB_NOTE,
  GRSAI_PAGE_PATH,
  RESULT_ACTION_NOTE,
  RETENTION_STATUSES,
  actionShareItems,
  adoptionRows,
  costCompareColumns,
  costNote,
  featureDisplayName,
  formatCohortCell,
  formatConversion,
  formatRetentionValue,
  formatYuanValue,
  funnelSampleSize,
  hasAnalyticsData,
  retentionSampleSize,
  retentionStatusLabel,
  showFunnelConversion,
  type AdoptionFeature,
  type ImageGenFunnel,
  type UsageAnalyticsReport,
} from './usage-analytics-logic'
import { formatCount } from './usage-logic'

function EmptyAnalytics({ hint = ANALYTICS_EMPTY_HINT }: { hint?: string }) {
  return (
    <p role='status' className='text-sm text-muted-foreground'>
      {hint}
    </p>
  )
}

function ShareBars({
  items,
  empty,
}: {
  items: {
    id: string
    label: string
    count: number
    users: number
    pct: number
  }[]
  empty: string
}) {
  if (!items.length) {
    return <p className='text-sm text-muted-foreground'>{empty}</p>
  }
  return (
    <div className='space-y-2'>
      {items.map((item) => (
        <div key={item.id} className='space-y-1'>
          <div className='flex justify-between gap-2 text-sm'>
            <span className='min-w-0 truncate' title={item.label}>
              {item.label}
            </span>
            <span className='shrink-0 text-muted-foreground tabular-nums'>
              {formatCount(item.count)} 次 · {formatCount(item.users)} 人
            </span>
          </div>
          <div className='h-1.5 overflow-hidden rounded-full bg-muted'>
            <div
              className='h-full rounded-full bg-primary'
              style={{ width: `${Math.max(2, item.pct)}%` }}
            />
          </div>
        </div>
      ))}
    </div>
  )
}

export function RetentionOverviewCard({
  analytics,
  loading,
}: {
  analytics: UsageAnalyticsReport | null
  loading?: boolean
}) {
  const summary = analytics?.retention.summary
  const sample = retentionSampleSize(summary)
  const labels = summary?.labels
  return (
    <Card className='min-w-0 gap-2 py-3'>
      <CardHeader className='px-4'>
        <CardTitle>留存概况</CardTitle>
        <CardDescription>
          按产品埋点统计所选周期内的新活跃、持续活跃、回流与沉默
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3 px-4'>
        {loading && !analytics ? (
          <p className='text-sm text-muted-foreground'>正在读取留存数据</p>
        ) : !hasAnalyticsData(analytics) ? (
          <EmptyAnalytics />
        ) : (
          <>
            <div className='grid min-w-0 grid-cols-2 gap-2 lg:grid-cols-4'>
              {RETENTION_STATUSES.map((status) => (
                <div
                  key={status}
                  className='min-w-0 rounded-md border border-border bg-muted/40 px-3 py-2'
                >
                  <div className='truncate text-xs text-muted-foreground'>
                    {retentionStatusLabel(status, labels)}
                  </div>
                  <div className='truncate text-lg font-medium tabular-nums'>
                    {formatRetentionValue(summary?.[status] ?? 0, sample)}
                  </div>
                </div>
              ))}
            </div>
            {sample < 5 ? (
              <p className='text-xs text-muted-foreground'>
                当前样本少于 5 人，仅展示人数，不展示百分比。
              </p>
            ) : null}
            <div className='min-w-0 overflow-x-auto'>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>队列周</TableHead>
                    <TableHead>人数</TableHead>
                    <TableHead>当周</TableHead>
                    <TableHead>次周</TableHead>
                    <TableHead>第 3 周</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(analytics?.retention.cohorts ?? []).map((cohort) => (
                    <TableRow key={cohort.cohortWeek}>
                      <TableCell className='whitespace-nowrap'>
                        {cohort.cohortWeek}
                      </TableCell>
                      <TableCell className='tabular-nums'>
                        {formatCount(cohort.size)}
                      </TableCell>
                      {[0, 1, 2].map((index) => {
                        const period = cohort.periods.find(
                          (item) => item.weekIndex === index
                        )
                        return (
                          <TableCell key={index} className='tabular-nums'>
                            {period
                              ? formatCohortCell(
                                  period.retained,
                                  cohort.size,
                                  period.rate
                                )
                              : '—'}
                          </TableCell>
                        )
                      })}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {!analytics?.retention.cohorts.length ? (
                <p className='pt-2 text-sm text-muted-foreground'>
                  所选周期没有可展示的周留存队列
                </p>
              ) : null}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}

export function AdoptionSummaryCard({
  analytics,
  loading,
}: {
  analytics: UsageAnalyticsReport | null
  loading?: boolean
}) {
  const features = adoptionRows(analytics?.adoption.features).slice(0, 6)
  return (
    <Card className='min-w-0 gap-2 py-3'>
      <CardHeader className='px-4'>
        <CardTitle>功能采纳摘要</CardTitle>
        <CardDescription>
          已登记功能显示中文名，未登记功能显示原始 feature 名
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-2 px-4'>
        {loading && !analytics ? (
          <p className='text-sm text-muted-foreground'>正在读取功能采纳</p>
        ) : !hasAnalyticsData(analytics) ? (
          <EmptyAnalytics />
        ) : features.length ? (
          features.map((item) => (
            <div
              key={item.feature}
              className='flex min-w-0 items-baseline justify-between gap-2 text-sm'
            >
              <span className='min-w-0 truncate' title={item.feature}>
                {featureDisplayName(item)}
              </span>
              <span className='shrink-0 text-muted-foreground tabular-nums'>
                {formatCount(item.users)} 人 · {formatCount(item.events)} 次
              </span>
            </div>
          ))
        ) : (
          <p className='text-sm text-muted-foreground'>
            所选周期没有功能采纳记录
          </p>
        )}
      </CardContent>
    </Card>
  )
}

export function CostCompareCard({
  analytics,
  loading,
}: {
  analytics: UsageAnalyticsReport | null
  loading?: boolean
}) {
  const columns = costCompareColumns(analytics?.costs)
  const byDay = (analytics?.costs.byDay ?? []).filter(
    (row) => row.imageEstimateYuan || row.grsaiReferenceYuan
  )
  const byModel = analytics?.costs.byModel ?? []
  return (
    <Card className='min-w-0 gap-2 py-3'>
      <CardHeader className='flex flex-row flex-wrap items-start justify-between gap-2 px-4'>
        <div className='min-w-0'>
          <CardTitle>双口径费用对照</CardTitle>
          <CardDescription>{costNote(analytics?.costs)}</CardDescription>
        </div>
        <Button variant='outline' size='sm' onClick={() => go(GRSAI_PAGE_PATH)}>
          查看平台消费
        </Button>
      </CardHeader>
      <CardContent className='space-y-3 px-4'>
        {loading && !analytics ? (
          <p className='text-sm text-muted-foreground'>正在读取费用对照</p>
        ) : (
          <>
            <div className='grid min-w-0 gap-2 md:grid-cols-2'>
              {columns.map((column) => (
                <div
                  key={column.id}
                  className='min-w-0 rounded-md border border-border px-3 py-2'
                >
                  <div className='truncate text-xs text-muted-foreground'>
                    {column.label}
                  </div>
                  <div className='text-xl font-medium tabular-nums'>
                    {column.available ? formatYuanValue(column.totalYuan) : '—'}
                  </div>
                  <p className='text-xs text-muted-foreground'>
                    {column.caption}
                  </p>
                </div>
              ))}
            </div>
            <div className='grid min-w-0 gap-3 lg:grid-cols-2'>
              <div className='min-w-0 overflow-x-auto'>
                <div className='mb-2 text-sm font-medium'>按日对照</div>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>日期</TableHead>
                      <TableHead>生图费用估算</TableHead>
                      <TableHead>grsai 平台参考金额</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(byDay.length ? byDay : (analytics?.costs.byDay ?? []))
                      .slice(-14)
                      .map((row) => (
                        <TableRow key={row.date}>
                          <TableCell className='whitespace-nowrap'>
                            {row.date}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatYuanValue(row.imageEstimateYuan)}
                          </TableCell>
                          <TableCell className='tabular-nums'>
                            {formatYuanValue(row.grsaiReferenceYuan)}
                          </TableCell>
                        </TableRow>
                      ))}
                  </TableBody>
                </Table>
              </div>
              <div className='min-w-0 overflow-x-auto'>
                <div className='mb-2 text-sm font-medium'>按模型对照</div>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>模型</TableHead>
                      <TableHead>生图费用估算</TableHead>
                      <TableHead>grsai 平台参考金额</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {byModel.map((row) => (
                      <TableRow key={row.model}>
                        <TableCell
                          className='max-w-40 truncate'
                          title={row.model}
                        >
                          {row.model}
                        </TableCell>
                        <TableCell className='tabular-nums'>
                          {formatYuanValue(row.imageEstimateYuan)}
                        </TableCell>
                        <TableCell className='tabular-nums'>
                          {formatYuanValue(row.grsaiReferenceYuan)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {!byModel.length ? (
                  <p className='pt-2 text-sm text-muted-foreground'>
                    所选周期没有可对照的模型费用
                  </p>
                ) : null}
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}

export function ImageFunnelCard({
  funnel,
  compact = false,
}: {
  funnel: ImageGenFunnel
  compact?: boolean
}) {
  const showRate = showFunnelConversion(funnel)
  const conversions = [
    funnel.conversion.submitToCompleted,
    funnel.conversion.completedToResultUsed,
  ]
  return (
    <Card className='min-w-0 gap-2 py-3'>
      <CardHeader className='px-4'>
        <CardTitle>{compact ? '个人生图漏斗' : 'Image2 生图漏斗'}</CardTitle>
        <CardDescription>
          提交 → 完成 → 结果被使用。{FUNNEL_JOB_NOTE}
          {funnel.jobLinked
            ? `（提交 ${formatCount(funnel.jobLinked.submitted)} · 完成 ${formatCount(funnel.jobLinked.completed)} · 使用 ${formatCount(funnel.jobLinked.resultUsed)}）`
            : ''}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-2 px-4'>
        {funnel.steps.map((step, index) => (
          <div key={step.id} className='space-y-1'>
            <div className='flex min-w-0 items-baseline justify-between gap-2'>
              <span className='text-sm font-medium'>{step.label}</span>
              <span className='shrink-0 text-sm tabular-nums'>
                {formatCount(step.jobs)} 次 · {formatCount(step.users)} 人
              </span>
            </div>
            {index < funnel.steps.length - 1 ? (
              <p className='text-xs text-muted-foreground'>
                下一步转化{' '}
                {showRate
                  ? formatConversion(conversions[index])
                  : '样本较少，仅显示次数'}
              </p>
            ) : null}
          </div>
        ))}
        {!showRate && funnelSampleSize(funnel) > 0 ? (
          <p className='text-xs text-muted-foreground'>
            漏斗样本少于 5 次，转化率容易误导，因此只展示次数。
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}

export function FunnelDistributionCards({
  funnel,
}: {
  funnel: ImageGenFunnel
}) {
  return (
    <div className='grid min-w-0 gap-2 md:grid-cols-2'>
      <Card className='min-w-0 gap-2 py-3'>
        <CardHeader className='px-4'>
          <CardTitle>入口偏好分布</CardTitle>
          <CardDescription>{ENTRY_ACTION_NOTE}</CardDescription>
        </CardHeader>
        <CardContent className='px-4'>
          <ShareBars
            items={actionShareItems(funnel.entryActions, 'entry')}
            empty='所选周期没有入口操作记录'
          />
        </CardContent>
      </Card>
      <Card className='min-w-0 gap-2 py-3'>
        <CardHeader className='px-4'>
          <CardTitle>结果操作分布</CardTitle>
          <CardDescription>{RESULT_ACTION_NOTE}</CardDescription>
        </CardHeader>
        <CardContent className='px-4'>
          <ShareBars
            items={actionShareItems(funnel.resultActions, 'result')}
            empty='所选周期没有结果操作记录'
          />
        </CardContent>
      </Card>
    </div>
  )
}

export function AdoptionDetailTable({
  features,
}: {
  features: AdoptionFeature[] | undefined
}) {
  const rows = adoptionRows(features)
  return (
    <Card className='min-w-0 gap-2 py-3'>
      <CardHeader className='px-4'>
        <CardTitle>功能采纳明细</CardTitle>
        <CardDescription>
          覆盖已登记与未登记的 feature.action。新功能按契约埋点后会自动出现。
          勾选与清除选择不计入「结果被使用」。
        </CardDescription>
      </CardHeader>
      <CardContent className='min-w-0 overflow-x-auto px-4'>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>功能</TableHead>
              <TableHead>使用人数</TableHead>
              <TableHead>事件次数</TableHead>
              <TableHead>支持漏斗</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((item) => (
              <TableRow key={item.feature}>
                <TableCell>
                  <div className='font-medium'>{featureDisplayName(item)}</div>
                  <div className='text-xs text-muted-foreground'>
                    {item.registered
                      ? item.feature
                      : `${item.feature} · 未登记`}
                  </div>
                </TableCell>
                <TableCell className='tabular-nums'>
                  {formatCount(item.users)}
                </TableCell>
                <TableCell className='tabular-nums'>
                  {formatCount(item.events)}
                </TableCell>
                <TableCell>{item.funnel ? '是' : '否'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {!rows.length ? (
          <p className='pt-2 text-sm text-muted-foreground'>
            所选周期没有功能采纳记录
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}

export function MemberAdoptionList({
  features,
}: {
  features: AdoptionFeature[] | undefined
}) {
  const rows = adoptionRows(features).filter((item) => item.events > 0)
  return (
    <Card className='min-w-0 gap-2 py-3'>
      <CardHeader className='px-4'>
        <CardTitle>个人功能采纳</CardTitle>
        <CardDescription>该成员在所选周期用过的功能及次数</CardDescription>
      </CardHeader>
      <CardContent className='space-y-2 px-4'>
        {rows.length ? (
          rows.map((item) => (
            <div
              key={item.feature}
              className='flex min-w-0 items-baseline justify-between gap-2 text-sm'
            >
              <span className='min-w-0 truncate' title={item.feature}>
                {featureDisplayName(item)}
              </span>
              <span className='shrink-0 text-muted-foreground tabular-nums'>
                {formatCount(item.events)} 次
              </span>
            </div>
          ))
        ) : (
          <p className='text-sm text-muted-foreground'>
            该成员在所选周期没有功能采纳记录
          </p>
        )}
      </CardContent>
    </Card>
  )
}

export function FunnelTabPanel({
  analytics,
  loading,
  error,
}: {
  analytics: UsageAnalyticsReport | null
  loading?: boolean
  error?: string
}) {
  if (error) {
    return (
      <Card>
        <CardContent className='text-sm text-destructive'>{error}</CardContent>
      </Card>
    )
  }
  if (loading && !analytics) {
    return (
      <Card>
        <CardContent className='text-sm text-muted-foreground'>
          正在读取功能与漏斗
        </CardContent>
      </Card>
    )
  }
  if (!hasAnalyticsData(analytics) || !analytics) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>功能与漏斗</CardTitle>
        </CardHeader>
        <CardContent>
          <EmptyAnalytics />
        </CardContent>
      </Card>
    )
  }
  const funnel = analytics.funnel.imageGen
  return (
    <div className='max-w-full min-w-0 space-y-2'>
      <ImageFunnelCard funnel={funnel} />
      <FunnelDistributionCards funnel={funnel} />
      <AdoptionDetailTable features={analytics.adoption.features} />
    </div>
  )
}
