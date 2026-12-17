import { useEffect, useState } from 'react'
import { api, setParams, useConsole, useParams } from '@/baoluo/core'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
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
  bindingLabel,
  categoryLabel,
  formatCredits,
} from '../../../frontend/src/grsai-usage'
import type { GrsaiStats, GrsaiStatus } from '../../../frontend/src/types'
import { presetDays } from '../../../frontend/src/usage'

const spans = [1, -1, 7, 14, 30, 90]
const labels: Record<number, string> = {
  1: '今日',
  '-1': '昨天',
  7: '7 天',
  14: '14 天',
  30: '30 天',
  90: '90 天',
}
type View = 'tenant' | 'model' | 'key' | 'day'
const views: View[] = ['tenant', 'model', 'key', 'day']
type LoadResult = {
  key: string
  stats: GrsaiStats | null
  status: GrsaiStatus | null
  error: string
}

function credits(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value)
    ? formatCredits(value)
    : '未知'
}
function yuan(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value)
    ? '¥' + value.toFixed(2)
    : '未知'
}
function count(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value)
    ? value.toLocaleString('zh-CN')
    : '未知'
}
// The API also includes bindings without matching consumption rows.
function attributed(
  value: number | null | undefined,
  format: (n: number) => string
) {
  if (value === 0) return '零或仅绑定'
  return typeof value === 'number' && Number.isFinite(value)
    ? format(value)
    : '未知'
}

/** Platform consumption is supplied by Grsai. Tenant attribution follows its existing bindings. */
export function ConsumptionPage() {
  const { roles } = useConsole()
  const params = useParams()
  const rawSpan = Number(params.get('grsaiRange') ?? 30)
  const span = spans.includes(rawSpan) ? rawSpan : 30
  const rawView = params.get('grsaiView') as View | null
  const view = rawView && views.includes(rawView) ? rawView : 'tenant'
  const [now, setNow] = useState(() => Date.now())
  const days = presetDays(now, span)
  const since = days[0].date,
    until = days[days.length - 1].date
  const [result, setResult] = useState<LoadResult | null>(null)
  const [reload, setReload] = useState(0)
  const requestKey = since + '/' + until + '/' + reload
  const current = result?.key === requestKey ? result : null
  const stats = current?.stats ?? null
  const status = current?.status ?? null
  const error = current?.error ?? ''
  const loading = !current
  useEffect(() => {
    const controller = new AbortController()
    const opts = { signal: controller.signal }
    void Promise.allSettled([
      api<GrsaiStats>(
        '/api/grsai/stats?' + new URLSearchParams({ since, until }),
        opts
      ),
      api<GrsaiStatus>('/api/grsai/status', opts),
    ]).then(([result, state]) => {
      if (controller.signal.aborted) return
      const errors: string[] = []
      let stats: GrsaiStats | null = null
      let status: GrsaiStatus | null = null
      if (
        result.status === 'fulfilled' &&
        result.value?.totals &&
        Array.isArray(result.value.byTenant) &&
        Array.isArray(result.value.byModel) &&
        Array.isArray(result.value.byKey) &&
        Array.isArray(result.value.byDay)
      )
        stats = result.value
      else
        errors.push(
          result.status === 'rejected' && result.reason instanceof Error
            ? result.reason.message
            : '消费报告格式异常'
        )
      if (state.status === 'fulfilled') status = state.value
      else
        errors.push(
          state.reason instanceof Error
            ? state.reason.message
            : '采集状态读取失败'
        )
      setResult({ key: requestKey, stats, status, error: errors.join(' · ') })
    })
    return () => controller.abort()
  }, [since, until, requestKey])
  const hasRecords =
    !!stats && (stats.aggregateRows > 0 || stats.totals.tasks > 0)
  const members = roles?.users ?? []
  const hasAttribution = !!stats && stats.aggregateRows > 0
  return (
    <div className='space-y-6'>
      <div className='flex flex-wrap items-center justify-between gap-3'>
        <div>
          <h1 className='text-2xl font-semibold tracking-tight'>Grsai 消费</h1>
          <p className='text-sm text-muted-foreground'>
            平台消费积分与人民币参考金额
          </p>
        </div>
        <div className='flex items-center gap-2'>
          <Select
            value={String(span)}
            onValueChange={(v) => {
              setNow(Date.now())
              setParams({ grsaiRange: v })
            }}
          >
            <SelectTrigger aria-label='消费周期'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {spans.map((n) => (
                <SelectItem key={n} value={String(n)}>
                  {labels[n]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant='outline'
            disabled={loading}
            onClick={() => {
              setNow(Date.now())
              setReload((n) => n + 1)
            }}
          >
            <RefreshCw />
            重新读取
          </Button>
        </div>
      </div>
      {error && (
        <p role='alert' className='text-sm text-destructive'>
          {error}
        </p>
      )}
      {status && !status.configured && (
        <p className='text-sm text-muted-foreground'>Grsai 采集尚未启用。</p>
      )}
      {(status?.error || status?.lastError) && (
        <p role='alert' className='text-sm text-destructive'>
          {status.error || status.lastError}
        </p>
      )}
      {loading && (
        <p className='text-sm text-muted-foreground'>正在读取消费报告…</p>
      )}
      {!loading && stats && !hasRecords && (
        <p className='text-sm text-muted-foreground'>
          所选周期没有可确认的消费记录。
        </p>
      )}
      {stats && (
        <>
          <div className='grid gap-3 sm:grid-cols-3'>
            {[
              [
                '消耗积分',
                hasRecords ? credits(stats.totals.consumedCredits) : '未知',
                stats.source === 'aggregate' ? '平台汇总口径' : '日志估算口径',
              ],
              [
                '参考金额',
                hasRecords ? yuan(stats.totals.yuan) : '未知',
                stats.creditsPerYuan > 0
                  ? '¥1 = ' + credits(stats.creditsPerYuan) + ' 积分'
                  : '换算比例未知',
              ],
              [
                '任务数',
                hasRecords ? count(stats.totals.tasks) : '未知',
                '日志条数，含失败',
              ],
            ].map(([title, value, note]) => (
              <Card key={title} className='gap-2 py-4'>
                <CardHeader>
                  <CardDescription>{title}</CardDescription>
                  <CardTitle className='text-2xl tabular-nums'>
                    {value}
                  </CardTitle>
                </CardHeader>
                <CardContent className='text-xs text-muted-foreground'>
                  {note}
                </CardContent>
              </Card>
            ))}
          </div>
          <Card>
            <CardHeader>
              <CardTitle>消费明细</CardTitle>
              <CardDescription>
                {since} 至 {until} · 上海时间
              </CardDescription>
            </CardHeader>
            <CardContent className='space-y-4'>
              <Tabs
                value={view}
                onValueChange={(v) => setParams({ grsaiView: v })}
              >
                <TabsList>
                  <TabsTrigger value='tenant'>租户 / 标签</TabsTrigger>
                  <TabsTrigger value='model'>模型</TabsTrigger>
                  <TabsTrigger value='key'>Key</TabsTrigger>
                  <TabsTrigger value='day'>日期</TabsTrigger>
                </TabsList>
              </Tabs>
              {(view === 'tenant' || view === 'key') && !hasAttribution && (
                <p className='text-sm text-muted-foreground'>
                  暂无平台汇总归属数据，租户与 Key 消费无法确认。
                </p>
              )}
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>
                      {view === 'tenant'
                        ? '归属'
                        : view === 'model'
                          ? '模型'
                          : view === 'key'
                            ? 'Key / 归属'
                            : '日期'}
                    </TableHead>
                    <TableHead>消耗积分</TableHead>
                    <TableHead>参考金额</TableHead>
                    <TableHead>
                      {view === 'tenant'
                        ? 'Key 数'
                        : view === 'key'
                          ? '本地视频次数'
                          : '日志任务数'}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {view === 'tenant' &&
                    hasAttribution &&
                    stats.byTenant.map((r) => (
                      <TableRow key={r.group}>
                        <TableCell>
                          {r.tenant
                            ? bindingLabel(
                                { tenant: r.tenant, label: r.label },
                                members
                              )
                            : r.group}
                        </TableCell>
                        <TableCell>
                          {attributed(r.consumedCredits, credits)}
                        </TableCell>
                        <TableCell>{attributed(r.yuan, yuan)}</TableCell>
                        <TableCell>
                          {Array.isArray(r.keys)
                            ? count(r.keys.length)
                            : '未知'}
                        </TableCell>
                      </TableRow>
                    ))}
                  {view === 'model' &&
                    stats.byModel.map((r) => (
                      <TableRow key={r.model}>
                        <TableCell>
                          {r.name || r.model}
                          <div className='text-xs text-muted-foreground'>
                            {r.model} · {categoryLabel(r.category)}
                          </div>
                        </TableCell>
                        <TableCell>{credits(r.consumedCredits)}</TableCell>
                        <TableCell>{yuan(r.yuan)}</TableCell>
                        <TableCell>{count(r.tasks)}</TableCell>
                      </TableRow>
                    ))}
                  {view === 'key' &&
                    hasAttribution &&
                    stats.byKey.map((r) => (
                      <TableRow key={r.apikey}>
                        <TableCell>
                          {r.apikey}
                          <div className='text-xs text-muted-foreground'>
                            {bindingLabel(r, members)}
                          </div>
                        </TableCell>
                        <TableCell>
                          {attributed(r.consumedCredits, credits)}
                        </TableCell>
                        <TableCell>{attributed(r.yuan, yuan)}</TableCell>
                        <TableCell>
                          {r.videoTasks ? count(r.videoTasks) : '—'}
                        </TableCell>
                      </TableRow>
                    ))}
                  {view === 'day' &&
                    stats.byDay.map((r) => (
                      <TableRow key={r.date}>
                        <TableCell>{r.date}</TableCell>
                        <TableCell>{credits(r.consumedCredits)}</TableCell>
                        <TableCell>{yuan(r.yuan)}</TableCell>
                        <TableCell>{count(r.tasks)}</TableCell>
                      </TableRow>
                    ))}
                </TableBody>
              </Table>
              {((view === 'tenant' && !stats.byTenant.length) ||
                (view === 'key' && !stats.byKey.length) ||
                (view === 'model' && !stats.byModel.length) ||
                (view === 'day' && !stats.byDay.length)) && (
                <p className='text-sm text-muted-foreground'>暂无明细</p>
              )}
              {(view === 'tenant' || view === 'key') && (
                <p className='text-xs text-muted-foreground'>
                  归属依据现有 Key 绑定，未绑定项保留原分组。仅绑定的 Key
                  可能没有消费记录。视频次数来自本地记录。
                </p>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
