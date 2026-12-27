import { useEffect, useMemo, useState } from 'react'
import {
  api,
  send,
  ApiError,
  setParams,
  useConsole,
  useParams,
} from '@/baoluo/core'
import { Download, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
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
  SheetFooter,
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
import { Textarea } from '@/components/ui/textarea'
import { PageHeader } from '@/components/page-header'
import { StatusTag } from '@/components/status-tag'
import { DataPagination } from '@/components/data-pagination'
import { useClientPagination } from '@/hooks/use-client-pagination'
import type {
  GrsaiBindingsResponse,
  GrsaiStats,
  GrsaiStatus,
  GrsaiTokenStatus,
} from '../../../shared/baoluo/types'
import {
  bindingLabel,
  categoryLabel,
  formatCredits,
  GRSAI_RANGES,
  readGrsaiRange,
  statsCsv,
  tokenBanner,
  tokenStatusText,
  tokenWriteError,
  validateBinding,
  bindingDraft,
  type BindingForm,
  type CsvView,
} from './grsai-logic'
import { downloadCsv, presetDays, presetLabel } from './usage-logic'
import { ConsumptionLogs } from './usage-consumption-logs'

type View = 'tenant' | 'model' | 'key' | 'day'
const views: View[] = ['tenant', 'model', 'key', 'day']
type LoadResult = {
  key: string
  stats: GrsaiStats | null
  status: GrsaiStatus | null
  bindings: GrsaiBindingsResponse | null
  error: string
}

const emptyForm: BindingForm = { apikey: '', tenant: '', label: '', note: '' }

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
function attributed(
  value: number | null | undefined,
  format: (n: number) => string
) {
  if (value === 0) return '零或仅绑定'
  return typeof value === 'number' && Number.isFinite(value)
    ? format(value)
    : '未知'
}

function errorMessage(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback
}

/** Platform consumption with refresh, key bindings, token maintenance and CSV export. */
function ConsumptionStats() {
  const { roles } = useConsole()
  const params = useParams()
  const span = readGrsaiRange(params.get('grsaiRange'))
  const rawView = params.get('grsaiView') as View | null
  const view = rawView && views.includes(rawView) ? rawView : 'tenant'
  const [now, setNow] = useState(() => Date.now())
  const days = presetDays(now, span)
  const since = days[0].date,
    until = days[days.length - 1].date
  const [result, setResult] = useState<LoadResult | null>(null)
  const [reload, setReload] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [bindOpen, setBindOpen] = useState(false)
  const [form, setForm] = useState<BindingForm>(emptyForm)
  const [formSeed, setFormSeed] = useState('')
  const [formError, setFormError] = useState('')
  const [savingBind, setSavingBind] = useState(false)
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [unbindKey, setUnbindKey] = useState<string | null>(null)
  const [unbinding, setUnbinding] = useState(false)
  const [tokenOpen, setTokenOpen] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const [tokenError, setTokenError] = useState('')
  const [savingToken, setSavingToken] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeText, setProbeText] = useState('')
  const requestKey = since + '/' + until + '/' + reload
  const current = result?.key === requestKey ? result : null
  const stats = current?.stats ?? null
  const status = current?.status ?? null
  const bindings = current?.bindings ?? null
  const error = current?.error ?? ''
  const loading = !current
  const dirty = bindOpen && JSON.stringify(form) !== formSeed

  useEffect(() => {
    const controller = new AbortController()
    const opts = { signal: controller.signal }
    void Promise.allSettled([
      api<GrsaiStats>(
        '/api/grsai/stats?' + new URLSearchParams({ since, until }),
        opts
      ),
      api<GrsaiStatus>('/api/grsai/status', opts),
      api<GrsaiBindingsResponse>('/api/grsai/bindings', opts),
    ]).then(([statsResult, statusResult, bindingsResult]) => {
      if (controller.signal.aborted) return
      const errors: string[] = []
      let nextStats: GrsaiStats | null = null
      let nextStatus: GrsaiStatus | null = null
      let nextBindings: GrsaiBindingsResponse | null = null
      if (
        statsResult.status === 'fulfilled' &&
        statsResult.value?.totals &&
        Array.isArray(statsResult.value.byTenant) &&
        Array.isArray(statsResult.value.byModel) &&
        Array.isArray(statsResult.value.byKey) &&
        Array.isArray(statsResult.value.byDay)
      )
        nextStats = statsResult.value
      else
        errors.push(
          statsResult.status === 'rejected' && statsResult.reason instanceof Error
            ? statsResult.reason.message
            : '消费报告格式异常'
        )
      if (statusResult.status === 'fulfilled') nextStatus = statusResult.value
      else
        errors.push(
          statusResult.reason instanceof Error
            ? statusResult.reason.message
            : '采集状态读取失败'
        )
      if (
        bindingsResult.status === 'fulfilled' &&
        Array.isArray(bindingsResult.value?.bindings)
      )
        nextBindings = bindingsResult.value
      else
        errors.push(
          bindingsResult.status === 'rejected' &&
            bindingsResult.reason instanceof Error
            ? bindingsResult.reason.message
            : '绑定列表读取失败'
        )
      setResult({
        key: requestKey,
        stats: nextStats,
        status: nextStatus,
        bindings: nextBindings,
        error: errors.join(' · '),
      })
    })
    return () => controller.abort()
  }, [since, until, requestKey])

  useEffect(() => {
    if (!status?.running) return
    const timer = window.setInterval(() => setReload((n) => n + 1), 2000)
    return () => window.clearInterval(timer)
  }, [status?.running])

  const hasRecords =
    !!stats && (stats.aggregateRows > 0 || stats.totals.tasks > 0)
  const members = roles?.users ?? []
  const hasAttribution = !!stats && stats.aggregateRows > 0
  const tenantPager = useClientPagination(stats?.byTenant ?? [], {
    resetKey: `${view}|${span}`,
  })
  const modelPager = useClientPagination(stats?.byModel ?? [], {
    resetKey: `${view}|${span}`,
  })
  const keyPager = useClientPagination(stats?.byKey ?? [], {
    resetKey: `${view}|${span}`,
  })
  const dayPager = useClientPagination(stats?.byDay ?? [], {
    resetKey: `${view}|${span}`,
  })
  const bindingPager = useClientPagination(bindings?.bindings ?? [], {
    resetKey: String(bindings?.bindings.length ?? 0),
  })
  const knownKeys = useMemo(() => {
    const keys = new Set<string>([
      ...(bindings?.knownKeys ?? []),
      ...(bindings?.bindings ?? []).map((item) => item.apikey),
      ...(stats?.byKey ?? []).map((item) => item.apikey),
    ])
    return [...keys]
  }, [bindings, stats])

  function reloadAll() {
    setNow(Date.now())
    setReload((n) => n + 1)
  }

  async function refreshCollect() {
    setRefreshing(true)
    try {
      const next = await send<{ started: boolean; status?: GrsaiStatus }>(
        'POST',
        '/api/grsai/refresh'
      )
      toast.success(next.started ? '已开始采集' : '正在采集中')
      reloadAll()
    } catch (cause) {
      toast.error(errorMessage(cause, '刷新失败'))
    } finally {
      setRefreshing(false)
    }
  }

  function openBind(apikey = '') {
    const next = bindingDraft(apikey, bindings?.bindings ?? [])
    setForm(next)
    setFormSeed(JSON.stringify(next))
    setFormError('')
    setBindOpen(true)
  }

  function chooseKey(apikey: string) {
    const next = bindingDraft(apikey, bindings?.bindings ?? [])
    setForm(next)
    setFormSeed(JSON.stringify(next))
  }

  function requestCloseBind() {
    if (dirty) {
      setLeaveOpen(true)
      return
    }
    setBindOpen(false)
  }

  async function saveBind() {
    const message = validateBinding(form)
    if (message) {
      setFormError(message)
      return
    }
    setSavingBind(true)
    try {
      await send('POST', '/api/grsai/bindings', {
        apikey: form.apikey.trim(),
        tenant: form.tenant.trim() || null,
        label: form.label.trim(),
        note: form.note.trim(),
      })
      toast.success('绑定已保存')
      setBindOpen(false)
      reloadAll()
    } catch (cause) {
      setFormError(errorMessage(cause, '绑定失败'))
    } finally {
      setSavingBind(false)
    }
  }

  async function confirmUnbind() {
    if (!unbindKey) return
    setUnbinding(true)
    try {
      await send('DELETE', `/api/grsai/bindings/${encodeURIComponent(unbindKey)}`)
      toast.success(`已解除 ${unbindKey} 的绑定`)
      setUnbindKey(null)
      reloadAll()
    } catch (cause) {
      toast.error(errorMessage(cause, '解除绑定失败'))
    } finally {
      setUnbinding(false)
    }
  }

  async function saveToken() {
    if (!tokenInput.trim()) {
      setTokenError('请粘贴新的 Token')
      return
    }
    setSavingToken(true)
    setTokenError('')
    try {
      const next = await send<{ token: GrsaiTokenStatus }>('POST', '/api/grsai/token', {
        token: tokenInput.trim(),
      })
      setTokenInput('')
      setProbeText(tokenStatusText(next.token))
      toast.success('Token 已保存')
      setTokenOpen(false)
      reloadAll()
    } catch (cause) {
      const statusCode = cause instanceof ApiError ? cause.status : 0
      setTokenError(tokenWriteError(statusCode, errorMessage(cause, '保存失败')))
    } finally {
      setSavingToken(false)
    }
  }

  async function probeToken() {
    setProbing(true)
    try {
      const next = await send<{ token: GrsaiTokenStatus; error?: string }>(
        'POST',
        '/api/grsai/token/probe'
      )
      setProbeText(
        tokenStatusText(next.token) + (next.error ? ` · ${next.error}` : '')
      )
      reloadAll()
    } catch (cause) {
      setProbeText(errorMessage(cause, '探测失败'))
    } finally {
      setProbing(false)
    }
  }

  function exportCsv(csvView: CsvView) {
    if (!stats) return
    downloadCsv(
      `平台消费-${csvView}-${since}.csv`,
      statsCsv(stats, csvView, members)
    )
  }

  const banner = status ? tokenBanner(status.token) : null
  const tokenTone =
    banner?.type === 'success'
      ? 'success'
      : banner?.type === 'error'
        ? 'destructive'
        : banner?.type === 'warning'
          ? 'warning'
          : 'muted'

  return (
    <div className='space-y-6'>
      <PageHeader
        title='平台消费'
        actions={
          <>
            <Select
              value={String(span)}
              onValueChange={(value) => {
                setNow(Date.now())
                setParams({ grsaiRange: value })
              }}
            >
              <SelectTrigger aria-label='消费周期'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {GRSAI_RANGES.map((item) => (
                  <SelectItem key={item} value={String(item)}>
                    {presetLabel(item)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant='outline'
              disabled={
                refreshing || !!status?.running || status?.configured === false
              }
              onClick={() => void refreshCollect()}
            >
              <RefreshCw />
              {refreshing || status?.running ? '采集中' : '手动刷新'}
            </Button>
            <Button
              variant='outline'
              disabled={!stats}
              onClick={() => exportCsv(view)}
            >
              <Download />
              导出 CSV
            </Button>
            <Button variant='outline' onClick={() => openBind()}>
              维护绑定
            </Button>
            <Button variant='outline' onClick={() => setTokenOpen(true)}>
              Token
            </Button>
          </>
        }
      />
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
      {banner && (
        <div className='flex flex-wrap items-center gap-2'>
          <StatusTag tone={tokenTone}>{banner.title}</StatusTag>
          <Button
            size='sm'
            variant='outline'
            disabled={probing}
            onClick={() => void probeToken()}
          >
            {probing ? '探测中' : '探测连通性'}
          </Button>
          {probeText ? (
            <span className='text-xs text-muted-foreground'>{probeText}</span>
          ) : null}
        </div>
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
                  <CardTitle className='text-2xl font-semibold tabular-nums'>{value}</CardTitle>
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
                onValueChange={(value) => setParams({ grsaiView: value })}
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
                    {view === 'key' ? <TableHead /> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {view === 'tenant' &&
                    hasAttribution &&
                    tenantPager.pageRows.map((row) => (
                      <TableRow key={row.group}>
                        <TableCell>
                          {row.tenant
                            ? bindingLabel(
                                { tenant: row.tenant, label: row.label },
                                members
                              )
                            : row.group}
                        </TableCell>
                        <TableCell>
                          {attributed(row.consumedCredits, credits)}
                        </TableCell>
                        <TableCell>{attributed(row.yuan, yuan)}</TableCell>
                        <TableCell>
                          {Array.isArray(row.keys) ? count(row.keys.length) : '未知'}
                        </TableCell>
                      </TableRow>
                    ))}
                  {view === 'model' &&
                    modelPager.pageRows.map((row) => (
                      <TableRow key={row.model}>
                        <TableCell>
                          {row.name || row.model}
                          <div className='text-xs text-muted-foreground'>
                            {row.model} · {categoryLabel(row.category)}
                          </div>
                        </TableCell>
                        <TableCell>{credits(row.consumedCredits)}</TableCell>
                        <TableCell>{yuan(row.yuan)}</TableCell>
                        <TableCell>{count(row.tasks)}</TableCell>
                      </TableRow>
                    ))}
                  {view === 'key' &&
                    hasAttribution &&
                    keyPager.pageRows.map((row) => (
                      <TableRow key={row.apikey}>
                        <TableCell>
                          {row.apikey}
                          <div className='text-xs text-muted-foreground'>
                            {bindingLabel(row, members)}
                            {bindings?.providerHints[row.apikey]
                              ? ` · ${bindings.providerHints[row.apikey]}`
                              : ''}
                          </div>
                        </TableCell>
                        <TableCell>
                          {attributed(row.consumedCredits, credits)}
                        </TableCell>
                        <TableCell>{attributed(row.yuan, yuan)}</TableCell>
                        <TableCell>
                          {row.videoTasks ? count(row.videoTasks) : '—'}
                        </TableCell>
                        <TableCell>
                          <Button
                            size='sm'
                            variant='outline'
                            onClick={() => openBind(row.apikey)}
                          >
                            绑定
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  {view === 'day' &&
                    dayPager.pageRows.map((row) => (
                      <TableRow key={row.date}>
                        <TableCell>{row.date}</TableCell>
                        <TableCell>{credits(row.consumedCredits)}</TableCell>
                        <TableCell>{yuan(row.yuan)}</TableCell>
                        <TableCell>{count(row.tasks)}</TableCell>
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
              <DataPagination
                total={
                  view === 'tenant'
                    ? tenantPager.total
                    : view === 'model'
                      ? modelPager.total
                      : view === 'key'
                        ? keyPager.total
                        : dayPager.total
                }
                page={
                  view === 'tenant'
                    ? tenantPager.page
                    : view === 'model'
                      ? modelPager.page
                      : view === 'key'
                        ? keyPager.page
                        : dayPager.page
                }
                pageSize={
                  view === 'tenant'
                    ? tenantPager.pageSize
                    : view === 'model'
                      ? modelPager.pageSize
                      : view === 'key'
                        ? keyPager.pageSize
                        : dayPager.pageSize
                }
                onPageChange={
                  view === 'tenant'
                    ? tenantPager.setPage
                    : view === 'model'
                      ? modelPager.setPage
                      : view === 'key'
                        ? keyPager.setPage
                        : dayPager.setPage
                }
                onPageSizeChange={
                  view === 'tenant'
                    ? tenantPager.setPageSize
                    : view === 'model'
                      ? modelPager.setPageSize
                      : view === 'key'
                        ? keyPager.setPageSize
                        : dayPager.setPageSize
                }
              />
            </CardContent>
          </Card>
          {bindings && (
            <Card>
              <CardHeader>
                <CardTitle>API Key 归属</CardTitle>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>API Key</TableHead>
                      <TableHead>归属</TableHead>
                      <TableHead>备注</TableHead>
                      <TableHead />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {bindingPager.pageRows.map((row) => (
                      <TableRow key={row.apikey}>
                        <TableCell className='font-mono text-xs'>
                          {row.apikey}
                        </TableCell>
                        <TableCell>{bindingLabel(row, members)}</TableCell>
                        <TableCell>{row.note || '—'}</TableCell>
                        <TableCell className='space-x-2'>
                          <Button
                            size='sm'
                            variant='outline'
                            onClick={() => openBind(row.apikey)}
                          >
                            编辑
                          </Button>
                          <Button
                            size='sm'
                            variant='destructiveOutline'
                            onClick={() => setUnbindKey(row.apikey)}
                          >
                            解除绑定
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {!bindings.bindings.length && (
                  <p className='text-sm text-muted-foreground'>还没有绑定记录</p>
                )}
                <div className='mt-3'>
                  <DataPagination
                    total={bindingPager.total}
                    page={bindingPager.page}
                    pageSize={bindingPager.pageSize}
                    onPageChange={bindingPager.setPage}
                    onPageSizeChange={bindingPager.setPageSize}
                  />
                </div>
              </CardContent>
            </Card>
          )}
        </>
      )}

      <Sheet
        open={bindOpen}
        onOpenChange={(open) => {
          if (!open) requestCloseBind()
        }}
      >
        <SheetContent className='w-full overflow-y-auto sm:max-w-md'>
          <SheetHeader>
            <SheetTitle>{form.apikey ? '编辑 API Key 绑定' : '新增 API Key 绑定'}</SheetTitle>
            <SheetDescription>
              租户与标签至少填一项
            </SheetDescription>
          </SheetHeader>
          <div className='space-y-4 px-4'>
            <div className='space-y-2'>
              <Label>API Key（脱敏）</Label>
              <Select value={form.apikey} onValueChange={chooseKey}>
                <SelectTrigger aria-label='选择 API Key'>
                  <SelectValue placeholder='从已知 Key 中选择' />
                </SelectTrigger>
                <SelectContent>
                  {knownKeys.map((key) => (
                    <SelectItem key={key} value={key}>
                      {key}
                      {bindings?.providerHints[key]
                        ? ` · ${bindings.providerHints[key]}`
                        : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className='space-y-2'>
              <Label>租户</Label>
              <Select
                value={form.tenant || '__none__'}
                onValueChange={(value) =>
                  setForm((prev) => ({
                    ...prev,
                    tenant: value === '__none__' ? '' : value,
                  }))
                }
              >
                <SelectTrigger aria-label='绑定租户'>
                  <SelectValue placeholder='可留空' />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='__none__'>不指定租户</SelectItem>
                  {members.map((member) => (
                    <SelectItem key={member.name} value={member.name}>
                      {member.displayName || member.name}（{member.name}）
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className='space-y-2'>
              <Label htmlFor='bind-label'>标签</Label>
              <Input
                id='bind-label'
                maxLength={32}
                value={form.label}
                onChange={(event) =>
                  setForm((prev) => ({ ...prev, label: event.target.value }))
                }
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='bind-note'>备注</Label>
              <Textarea
                id='bind-note'
                maxLength={200}
                value={form.note}
                onChange={(event) =>
                  setForm((prev) => ({ ...prev, note: event.target.value }))
                }
              />
            </div>
            {formError && (
              <p role='alert' className='text-sm text-destructive'>
                {formError}
              </p>
            )}
          </div>
          <SheetFooter>
            <Button variant='outline' onClick={requestCloseBind}>
              取消
            </Button>
            <Button disabled={savingBind} onClick={() => void saveBind()}>
              {savingBind ? '保存中' : '保存绑定'}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <Dialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>放弃未保存的绑定修改？</DialogTitle>
            <DialogDescription>
              当前抽屉里的租户、标签或备注尚未保存。离开后这些修改会丢失。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setLeaveOpen(false)}>
              继续编辑
            </Button>
            <Button
              onClick={() => {
                setLeaveOpen(false)
                setBindOpen(false)
              }}
            >
              放弃修改
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!unbindKey} onOpenChange={(open) => !open && setUnbindKey(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>解除绑定 {unbindKey}</DialogTitle>
            <DialogDescription>
              将解除 API Key {unbindKey} 的租户/标签归属。解除后该 Key
              的消费会回到未绑定分组，采集记录本身不会删除。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setUnbindKey(null)}>
              取消
            </Button>
            <Button
              variant='destructive'
              disabled={unbinding}
              onClick={() => void confirmUnbind()}
            >
              {unbinding ? '解除中' : `确认解除绑定 ${unbindKey ?? ''}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={tokenOpen}
        onOpenChange={(open) => {
          setTokenOpen(open)
          if (!open) {
            setTokenInput('')
            setTokenError('')
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>更新 Grsai Token</DialogTitle>
            <DialogDescription>
              Token 不回显；粘贴新 JWT
            </DialogDescription>
          </DialogHeader>
          <div className='space-y-2'>
            <Label htmlFor='grsai-token'>新 Token</Label>
            <Input
              id='grsai-token'
              type='password'
              autoComplete='off'
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              placeholder='粘贴新 Token'
            />
            {tokenError && (
              <p role='alert' className='text-sm text-destructive'>
                {tokenError}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => setTokenOpen(false)}>
              取消
            </Button>
            <Button
              disabled={savingToken}
              onClick={() => void saveToken()}
            >
              {savingToken ? '保存中' : '保存并验证'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export function ConsumptionPage() {
  const params = useParams()
  const tab = params.get('tab') === 'logs' ? 'logs' : 'stats'
  return (
    <div className='space-y-4'>
      <Tabs
        value={tab}
        onValueChange={(value) =>
          setParams({ tab: value === 'logs' ? 'logs' : '' })
        }
      >
        <TabsList>
          <TabsTrigger value='stats'>消费统计</TabsTrigger>
          <TabsTrigger value='logs'>日志明细</TabsTrigger>
        </TabsList>
      </Tabs>
      {tab === 'logs' ? <ConsumptionLogs /> : <ConsumptionStats />}
    </div>
  )
}
