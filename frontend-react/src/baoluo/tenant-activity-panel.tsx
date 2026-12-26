import { useEffect, useState } from 'react'
import { api, send } from '@/baoluo/core'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { activityActionLabel, activityActions, activityPresetDates, activityRequestKey, averageActivityDuration, moduleOverrides, validActivityDates, type ActivityRange } from './tenant-activity-logic'

const MODULES: Record<string, string> = {
  general: '通用', image: '生图', library: '素材库', video: '视频', tools: '工具', files: '文件',
  pipeline: '商品套图', cut: '剪辑', compliance: '合规', remake: '复刻', sourcing: '选品', luopan: '罗盘', finance: '财务', feedback: '反馈',
}
type Policy = { enabled: boolean; modules: Record<string, boolean> }
type Overrides = { enabled?: boolean; modules?: Record<string, boolean> }
type PolicyResponse = { defaults: Policy; error?: string; tenants: { tenant: string; policy: Policy; overrides: Overrides; error?: string }[] }
type ModuleStats = { module: string; users: number; events: number; jobs: number; failed: number; actions: Record<string, number>; statuses: Record<string, number>; taskStatuses: Record<string, number>; durationSumMs: number; durationCount: number }
type UiDetails = { location: string | null; entry: string | null; kind: string | null }
type ActivityReport = {
  versions: Record<string, { events: number; failures: number; submissions: number }>
  reuse: { uses: number; tasks: number; produced: number; direct: number; imported: number; personal: number; shared: number } | null
  sources: { lastEventAt: number | null; dropped: number | null }
  coverage: { hasDetailWindow: boolean; detailStart: string }
  omitted: Partial<Record<'tasks' | 'failures' | 'health' | 'assets' | 'uiPaths', number>>
  uiPaths: (UiDetails & { module: string | null; durationMs: number | null; at: number; flowId: string | null; action: string | null })[]
  tenants: { tenant: string; hasData: boolean; policy: Policy; error?: string }[]
  modules: ModuleStats[]
  failures: { day: string; module: string | null; action: string | null; errorCode: string | null; flowId: string | null; durationMs: number | null }[]
  health: { at: number; module: string | null; kind: string | null; count: number }[]
}
const label = (module: string | null) => module ? MODULES[module] || module : '未知模块'
const formatTime = (at: number) => new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
const statusLabel = (status: string | null) => status === 'succeeded' || status === 'success' ? '成功' : status === 'failed' ? '失败' : status === 'stopped' ? '停止' : status === 'partial' ? '部分成功' : status === 'interrupted' ? '中断' : status === 'denied' ? '被拒绝' : status || '未知状态'
const uiDetails = (item: UiDetails) => [item.location && `页面代码 ${item.location}`, item.entry && `控件代码 ${item.entry}`, item.kind && `控件类型 ${item.kind}`].filter(Boolean).join(' · ')
const count = (values: Record<string, number> | undefined, key: string) => values?.[key] ?? 0
const errorMessage = (error: unknown) => error instanceof Error ? error.message : '请求失败，请重试'
const valueOf = (value: boolean | undefined) => value === undefined ? 'inherit' : value ? 'on' : 'off'
const overrideValue = (value: string) => value === 'inherit' ? undefined : value === 'on'

function FailureFlow({ tenant, flowId }: { tenant: string; flowId: string }) {
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<{ steps: (UiDetails & { at: number; module: string | null; action: string | null; status: string | null; errorCode: string | null; durationMs: number | null })[] } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void api<NonNullable<typeof result>>(`/api/experience/flows/${encodeURIComponent(flowId)}?tenant=${encodeURIComponent(tenant)}`).then((value) => {
      if (!cancelled) setResult(value)
    }).catch((cause) => { if (!cancelled) setError(errorMessage(cause)) })
    return () => { cancelled = true }
  }, [open, tenant, flowId])
  return <div><Button size='sm' variant='ghost' onClick={() => setOpen(!open)}>{open ? '收起步骤' : '查看脱敏步骤'}</Button>{open && (error ? <p role='alert' className='text-destructive'>{error}</p> : !result ? <p>正在读取步骤</p> : result.steps.length ? result.steps.map((step, index) => <p key={`${step.at}-${index}`} className='break-all text-muted-foreground'>{formatTime(step.at)} · {label(step.module)} · {step.action ? activityActionLabel(step.action) : '未知步骤'} · {statusLabel(step.status)}{uiDetails(step) ? ` · ${uiDetails(step)}` : ''}{step.errorCode ? ` · ${step.errorCode}` : ''}{step.durationMs != null ? ` · ${step.durationMs} 毫秒` : ''}</p>) : <p className='text-muted-foreground'>没有可用步骤</p>)}</div>
}

function PolicyEditor({ tenant }: { tenant: string }) {
  const [data, setData] = useState<PolicyResponse | null>(null)
  const [defaults, setDefaults] = useState<Policy | null>(null)
  const [overrides, setOverrides] = useState<Overrides>({})
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let cancelled = false
    void api<PolicyResponse>('/api/experience/policy').then((result) => {
      if (cancelled) return
      setData(result)
      setDefaults({ ...result.defaults, modules: { ...result.defaults.modules } })
      const saved = result.tenants.find((item) => item.tenant === tenant)?.overrides ?? {}
      setOverrides({ ...saved, modules: { ...saved.modules } })
    }).catch((cause) => { if (!cancelled) setError(errorMessage(cause)) })
    return () => { cancelled = true }
  }, [tenant])
  const save = async (scope: 'defaults' | 'tenant') => {
    if (!defaults) return
    setSaving(true)
    setError('')
    try {
      const path = scope === 'defaults' ? '/api/experience/policy/defaults' : `/api/experience/policy/tenants/${encodeURIComponent(tenant)}`
      const body = scope === 'defaults' ? defaults : overrides
      const result = await send<PolicyResponse>('PUT', path, body)
      setData(result)
      if (scope === 'defaults') setDefaults({ ...result.defaults, modules: { ...result.defaults.modules } })
      else {
        const saved = result.tenants.find((item) => item.tenant === tenant)?.overrides ?? {}
        setOverrides({ ...saved, modules: { ...saved.modules } })
      }
      toast.success(scope === 'defaults' ? '全局设置已保存' : '租户设置已保存')
    } catch (cause) { setError(errorMessage(cause)) } finally { setSaving(false) }
  }
  if (!data || !defaults) return <p role='status' className='text-sm text-muted-foreground'>{error || '正在读取采集设置'}</p>
  const policyError = data.error || data.tenants.find((item) => item.tenant === tenant)?.error
  if (policyError) return <p role='alert' className='text-sm text-destructive'>采集设置读取失败：{policyError}。请先修复设置文件。</p>
  const tenantPolicy = data.tenants.find((item) => item.tenant === tenant)?.policy
  return <div className='space-y-4 text-sm'>
    <p className='text-muted-foreground'>修改后点击对应的保存按钮才会生效。全局关闭后所有租户停采，单独的模块设置仍会保留。运行中的客户端通常在几秒内收到变更，启动时已禁用的采集服务不会因此启动。</p>
    <div className='flex items-center justify-between gap-3'><span>全局采集总开关</span><Switch aria-label='全局采集总开关' checked={defaults.enabled} onCheckedChange={(enabled) => setDefaults({ ...defaults, enabled })} /></div>
    <div className='flex items-center justify-between gap-3'><span>租户采集总开关 <span className='text-muted-foreground'>(当前{tenantPolicy?.enabled ? '开启' : '关闭'})</span></span>
      <select aria-label='租户采集总开关' className='rounded-md border bg-background p-1' value={valueOf(overrides.enabled)} onChange={(event) => setOverrides({ ...overrides, enabled: overrideValue(event.target.value) })}><option value='inherit'>继承</option><option value='on'>开启</option><option value='off'>关闭</option></select>
    </div>
    <div className='overflow-x-auto'><Table><TableHeader><TableRow><TableHead>模块</TableHead><TableHead>全局默认</TableHead><TableHead>租户设置</TableHead></TableRow></TableHeader><TableBody>
      {Object.entries(MODULES).map(([module, name]) => <TableRow key={module}><TableCell>{name}</TableCell><TableCell><Switch aria-label={`${name}全局默认`} checked={!!defaults.modules[module]} onCheckedChange={(enabled) => setDefaults({ ...defaults, modules: { ...defaults.modules, [module]: enabled } })} /></TableCell><TableCell><select aria-label={`${name}租户设置`} className='rounded-md border bg-background p-1' value={valueOf(overrides.modules?.[module])} onChange={(event) => {
        setOverrides({ ...overrides, modules: moduleOverrides(overrides.modules, module, overrideValue(event.target.value)) })
      }}><option value='inherit'>继承</option><option value='on'>开启</option><option value='off'>关闭</option></select></TableCell></TableRow>)}
    </TableBody></Table></div>
    {error && <p role='alert' className='text-destructive'>{error}</p>}
    <div className='flex flex-wrap gap-2'><Button size='sm' disabled={saving} onClick={() => void save('defaults')}>保存全局设置</Button><Button size='sm' variant='outline' disabled={saving} onClick={() => void save('tenant')}>保存租户设置</Button></div>
  </div>
}

export function TenantActivityPanel({ tenant }: { tenant: string }) {
  const [opened, setOpened] = useState(false)
  const [settings, setSettings] = useState(false)
  const [range, setRange] = useState<ActivityRange>('7days')
  const [dates, setDates] = useState(() => activityPresetDates('7days'))
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<{ key: string; report: ActivityReport | null; error: string }>({ key: '', report: null, error: '' })
  const [validation, setValidation] = useState('')
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    if (!opened || !query) return
    const key = activityRequestKey(tenant, query, nonce)
    let cancelled = false
    void api<ActivityReport>(`/api/experience?${query}&tenant=${encodeURIComponent(tenant)}`).then((report) => {
      if (!cancelled) setResult({ key, report, error: '' })
    }).catch((cause) => { if (!cancelled) setResult({ key, report: null, error: errorMessage(cause) }) })
    return () => { cancelled = true }
  }, [tenant, opened, query, nonce])
  const key = activityRequestKey(tenant, query, nonce)
  const report = result.key === key ? result.report : null
  const loading = opened && !!query && result.key !== key
  const run = (next = dates) => {
    if (!validActivityDates(next.start, next.end)) { setValidation('请选择有效的日期范围，开始日期不能晚于结束日期，最多 366 天。'); return }
    setValidation('')
    setQuery(new URLSearchParams(next).toString())
    setNonce((n) => n + 1)
  }
  return <Card className='min-w-0 gap-2 py-3'><CardHeader className='px-4'><CardTitle>使用情况与采集设置</CardTitle><CardDescription>按租户和日期查看，不包含原始内容</CardDescription></CardHeader><CardContent className='space-y-3 px-4'>
    {!opened ? <Button size='sm' variant='outline' onClick={() => { setOpened(true); run() }}>查看使用情况</Button> : <>
      <div className='flex flex-wrap items-center gap-2'><select aria-label='使用情况周期' className='h-9 rounded-md border bg-background px-2 text-sm' value={range} onChange={(event) => { const next = event.target.value as ActivityRange; setRange(next); if (next !== 'custom') setDates(activityPresetDates(next)) }}><option value='today'>今天</option><option value='7days'>近 7 天</option><option value='30days'>近 30 天</option><option value='custom'>自选</option></select>
        {range === 'custom' && <><Input aria-label='开始日期' type='date' className='w-36' value={dates.start} onChange={(event) => setDates({ ...dates, start: event.target.value })} /><Input aria-label='结束日期' type='date' className='w-36' value={dates.end} onChange={(event) => setDates({ ...dates, end: event.target.value })} /></>}
        <Button size='sm' onClick={() => run()}>查询</Button><Button size='sm' variant='outline' onClick={() => setSettings(!settings)}>{settings ? '收起设置' : '采集设置'}</Button></div>
      {validation && <p role='alert' className='text-sm text-destructive'>{validation}</p>}
      {settings && <PolicyEditor tenant={tenant} />}
      {loading ? <p role='status' className='text-sm text-muted-foreground'>正在读取使用情况</p> : result.key === key && result.error ? <p role='alert' className='text-sm text-destructive'>{result.error}</p> : report?.tenants.find((item) => item.tenant === tenant)?.error ? <p role='alert' className='text-sm text-destructive'>租户数据读取失败或数据格式不受支持，无法展示统计。</p> : report ? <>
        {!report.tenants.find((item) => item.tenant === tenant)?.hasData && <p className='text-sm text-muted-foreground'>暂无采集数据库，可能尚未产生或采集已停用。</p>}
        {report.tenants.find((item) => item.tenant === tenant)?.policy.enabled === false && <p className='text-sm text-muted-foreground'>当前租户采集已停止，停止期间的数据可能缺失。</p>}
        <p className='text-xs text-muted-foreground'>最近事件：{report.sources.lastEventAt ? formatTime(report.sources.lastEventAt) : '未知'} · 已知丢失 {report.sources.dropped ?? '未知'} 条（断网或进程退出可能无法统计）</p>
        {!report.coverage.hasDetailWindow && <p className='text-sm text-muted-foreground'>人数和任务明细仅保留近 90 天（从 {report.coverage.detailStart} 起）；当前周期超出范围，人数和任务数显示为未知。</p>}
        {Object.keys(report.versions).length > 0 && (
          <details className='text-sm'>
            <summary className='cursor-pointer'>按应用版本查看</summary>
            {Object.entries(report.versions).map(([version, stats]) => (
              <p key={version} className='py-1 tabular-nums'>
                {version === 'unknown' ? '版本未知' : version} · 提交 {stats.submissions} 次 · 失败事件 {stats.failures} 条 · 共 {stats.events} 条
              </p>
            ))}
            <p className='text-muted-foreground'>各版本覆盖时间和使用量可能不同，失败事件包括提交前的错误。</p>
          </details>
        )}
        {report.reuse && report.reuse.uses > 0 && (
          <section className='rounded-md border p-3 text-sm space-y-1'>
            <h4 className='font-medium'>库里的素材用到了哪里</h4>
            <p>可确认复用 {report.reuse.uses} 次，涉及 {report.reuse.tasks} 个生图任务。{report.coverage.hasDetailWindow ? `其中 ${report.reuse.produced} 个在所选期间产出了图片。` : '产出数量超出明细保留期。'}</p>
            <p>直接从共享盘取用 {report.reuse.direct} 次，从个人库取用 {report.reuse.personal} 次，其中共享导入 {report.reuse.imported} 次。</p>
            <p className='text-muted-foreground'>共享来源共贡献 {report.reuse.shared} 次，已包含在总数中。同一任务使用同一素材只计一次。仅统计来源和任务均可识别的记录。</p>
          </section>
        )}
        <div className='overflow-x-auto'><Table><TableHeader><TableRow><TableHead>模块</TableHead><TableHead>可识别人数</TableHead><TableHead>提交次数</TableHead><TableHead>事件次数</TableHead><TableHead>主要动作</TableHead><TableHead>失败事件</TableHead><TableHead>任务数</TableHead><TableHead>成功任务</TableHead><TableHead>失败任务</TableHead><TableHead>停止任务</TableHead><TableHead>平均任务耗时</TableHead></TableRow></TableHeader><TableBody>{Object.entries(MODULES).map(([module, name]) => {
          const row = report.modules.find((item) => item.module === module)
          if (!row) return <TableRow key={module}><TableCell>{name}</TableCell><TableCell colSpan={10} className='text-muted-foreground'>所选周期无可用记录，覆盖情况未知</TableCell></TableRow>
          const detail = report.coverage.hasDetailWindow
          return <TableRow key={module}><TableCell>{name}</TableCell><TableCell>{detail && row.users > 0 ? row.users : '未知'}</TableCell><TableCell>{count(row.actions, 'submit')}</TableCell><TableCell>{row.events}</TableCell><TableCell className='min-w-40 max-w-72 whitespace-normal'><details><summary className='cursor-pointer'>{Object.keys(row.actions).length} 类操作</summary>{activityActions(row.actions)}</details></TableCell><TableCell>{row.failed}</TableCell><TableCell>{detail ? row.jobs : '未知'}</TableCell><TableCell>{detail ? count(row.taskStatuses, 'succeeded') : '未知'}</TableCell><TableCell>{detail ? count(row.taskStatuses, 'failed') : '未知'}</TableCell><TableCell>{detail ? count(row.taskStatuses, 'stopped') : '未知'}</TableCell><TableCell className='whitespace-nowrap'>{averageActivityDuration(row.durationSumMs, row.durationCount)}</TableCell></TableRow>
        })}</TableBody></Table></div>
        <p className='text-xs text-muted-foreground'>可识别人数按已识别的用户去重，未识别的使用者不计入；任务按任务标识去重，部分操作没有任务标识。平均耗时仅统计带耗时的完成记录，括号内为样本数。</p>
        <div className='space-y-1 text-sm'><div className='font-medium'>近期界面操作</div><p className='text-xs text-muted-foreground'>提交意图仅表示用户发起了操作。编辑后离开表示在此界面未观察到提交。</p>{report.uiPaths.length ? report.uiPaths.map((item, index) => <div key={`${tenant}-${item.at}-${item.flowId}-${index}`}><p className='break-all text-muted-foreground'>{formatTime(item.at)} · {label(item.module)} · {item.action ? activityActionLabel(item.action) : '未知操作'}{item.durationMs != null ? ` · ${item.durationMs} 毫秒` : ''}{uiDetails(item) ? ` · ${uiDetails(item)}` : ''}</p>{item.flowId && <FailureFlow tenant={tenant} flowId={item.flowId} />}</div>) : <p className='text-muted-foreground'>所选周期暂无可用界面操作记录。</p>}{!!report.omitted.uiPaths && <p className='text-xs text-muted-foreground'>还有 {report.omitted.uiPaths} 条界面操作未显示。</p>}</div>
        <div className='space-y-1 text-sm'><div className='font-medium'>采集健康</div>{report.health.length ? report.health.map((item, index) => <p key={`${item.at}-${item.module}-${index}`} className='text-muted-foreground'>{formatTime(item.at)} · {label(item.module)} · {item.kind === 'enabled' ? '采集开启' : item.kind === 'disabled' ? '采集停止，期间数据可能缺失' : item.kind === 'dropped' ? '丢失' : item.kind || '未知'} · {item.count}</p>) : <p className='text-muted-foreground'>所选周期暂无健康记录。</p>}</div>
        {!!report.omitted.health && <p className='text-xs text-muted-foreground'>还有 {report.omitted.health} 条健康记录未显示。</p>}
        <div className='space-y-1 text-sm'><div className='font-medium'>失败步骤（脱敏）</div>{report.failures.length ? report.failures.map((item, index) => <div key={`${item.day}-${item.module}-${index}`}><p className='break-all text-muted-foreground'>{item.day} · {label(item.module)} · {item.action ? activityActionLabel(item.action) : '未知步骤'} · {item.errorCode || '未知错误'}{item.durationMs != null ? ` · ${item.durationMs} 毫秒` : ''}</p>{item.flowId && <FailureFlow tenant={tenant} flowId={item.flowId} />}</div>) : <p className='text-muted-foreground'>所选周期没有可用的失败记录</p>}</div>
        {!!report.omitted.failures && <p className='text-xs text-muted-foreground'>还有 {report.omitted.failures} 条失败记录未显示。</p>}
      </> : null}
    </>}
  </CardContent></Card>
}
