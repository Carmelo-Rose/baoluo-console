import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { api, useConsole } from '@/baoluo/core'
import {
  Activity,
  Box,
  RefreshCw,
  Search,
  Terminal,
  Timer,
  Users,
} from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { StatusTag } from '@/components/status-tag'
import { displayRoleName } from './role-labels'
import { prioritizeProjects } from './project-order'
import { tenantMatchesStatus } from './tenant-status'

type ConsoleData = ReturnType<typeof useConsole>
type Project = ConsoleData['projects'][number]
type LogTarget = { kind: 'project' | 'tenant'; id: string; title: string }
type Confirmation = {
  title: string
  description: string
  label: string
  run: () => Promise<void>
}
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error)
const post = <T,>(path: string, body?: unknown) =>
  api<T>(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
const time = (value?: string | number | null, zone?: string) => {
  if (!value) return '—'
  const d = new Date(typeof value === 'number' ? value * 1000 : value)
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleString('zh-CN', {
        hour12: false,
        ...(zone ? { timeZone: zone } : {}),
      })
}
function PageHeading({
  title,
  description,
  refresh,
}: {
  title: string
  description: string
  refresh: () => void
}) {
  void description
  return (
    <div className='flex min-h-8 flex-wrap items-center justify-between gap-3'>
      <h1 className='text-[20px] leading-7 font-semibold tracking-tight'>
        {title}
      </h1>
      <Button variant='outline' onClick={refresh}>
        <RefreshCw />
        刷新
      </Button>
    </div>
  )
}
function Notice({ children }: { children?: ReactNode }) {
  return children ? (
    <div
      role='alert'
      className='rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm'
    >
      {children}
    </div>
  ) : null
}
function StateBadge({
  children,
  tone = 'muted',
}: {
  children: ReactNode
  tone?: 'good' | 'warn' | 'bad' | 'muted'
}) {
  const mapped =
    tone === 'good'
      ? 'success'
      : tone === 'warn'
        ? 'warning'
        : tone === 'bad'
          ? 'destructive'
          : 'muted'
  return <StatusTag tone={mapped}>{children}</StatusTag>
}
function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  value: string
  onChange: (v: string) => void
  placeholder: string
}) {
  return (
    <div className='relative min-w-44 flex-1 sm:max-w-sm'>
      <Search className='absolute top-2.5 left-3 size-4 text-muted-foreground' />
      <Input
        className='pl-9'
        placeholder={placeholder}
        aria-label={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  )
}
function Filter({
  value,
  onChange,
  label,
  options,
}: {
  value: string
  onChange: (v: string) => void
  label: string
  options: { value: string; label: string }[]
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className='h-9 rounded-md border bg-background px-3 text-sm shadow-xs'
    >
      <option value=''>{label}</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}
function DataTable({
  headers,
  rows,
  empty = '暂无匹配记录',
  pageSize = 20,
}: {
  headers: string[]
  rows: { key: string; cells: ReactNode[] }[]
  empty?: string
  pageSize?: number
}) {
  const [page, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const current = Math.min(page, pages - 1)
  return (
    <div className='space-y-3'>
      <Table>
        <TableHeader>
          <TableRow>
            {headers.map((h) => (
              <TableHead key={h}>{h}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.slice(current * pageSize, (current + 1) * pageSize).map((r) => (
            <TableRow key={r.key}>
              {r.cells.map((c, i) => (
                <TableCell key={i} className='whitespace-normal'>
                  {c}
                </TableCell>
              ))}
            </TableRow>
          ))}
          {!rows.length && (
            <TableRow>
              <TableCell
                colSpan={headers.length}
                className='h-24 text-center text-muted-foreground'
              >
                {empty}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
      {pages > 1 && (
        <div className='flex items-center justify-end gap-3 text-sm text-muted-foreground'>
          <span>
            第 {current + 1} / {pages} 页 · 共 {rows.length} 条
          </span>
          <Button
            size='sm'
            variant='outline'
            disabled={!current}
            onClick={() => setPage(current - 1)}
          >
            上一页
          </Button>
          <Button
            size='sm'
            variant='outline'
            disabled={current + 1 >= pages}
            onClick={() => setPage(current + 1)}
          >
            下一页
          </Button>
        </div>
      )}
    </div>
  )
}
function LogDialog({
  target,
  close,
}: {
  target: LogTarget
  close: () => void
}) {
  const [lines, setLines] = useState<string[]>([])
  const [error, setError] = useState('')
  const pane = useRef<HTMLPreElement>(null)
  const stick = useRef(true)
  useEffect(() => {
    let active = true
    let stream: EventSource | undefined
    const append = (incoming: string[]) => {
      if (active)
        setLines((old) =>
          [...old, ...incoming].join('\n').slice(-200000).split('\n')
        )
    }
    const onLog = (event: Event) => {
      const m = (
        event as CustomEvent<{
          project_id: string
          line?: string
          lines?: string[]
        }>
      ).detail
      if (m.project_id === target.id)
        append(m.lines || (m.line ? [m.line] : []))
    }
    if (target.kind === 'tenant') {
      stream = new EventSource(
        '/api/baoluo/logs/' + encodeURIComponent(target.id)
      )
      stream.onmessage = (event) => append([event.data])
      stream.onerror = () => {
        if (active) setError('日志流已中断，请关闭后重新打开。')
        stream?.close()
      }
    } else {
      window.addEventListener('project-log', onLog)
      void api<{ lines: string[] }>(
        '/api/projects/' + encodeURIComponent(target.id) + '/logs'
      )
        .then((r) => {
          if (active) setLines((old) => [...(r.lines || []), ...old])
        })
        .catch((e) => {
          if (active) setError(message(e))
        })
    }
    return () => {
      active = false
      stream?.close()
      window.removeEventListener('project-log', onLog)
    }
  }, [target])
  useEffect(() => {
    if (stick.current && pane.current)
      pane.current.scrollTop = pane.current.scrollHeight
  }, [lines])
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent className='top-0 right-0 left-auto h-dvh max-h-dvh w-full max-w-3xl translate-x-0 translate-y-0 rounded-none sm:max-w-3xl'>
        <DialogHeader>
          <DialogTitle>
            <span className='flex items-center gap-2'>
              <Terminal />
              {target.title}
            </span>
          </DialogTitle>
          <DialogDescription>最近日志与实时输出</DialogDescription>
        </DialogHeader>
        {error && <Notice>{error}</Notice>}
        <pre
          ref={pane}
          onScroll={(e) => {
            const p = e.currentTarget
            stick.current = p.scrollHeight - p.scrollTop - p.clientHeight < 30
          }}
          className='min-h-0 overflow-auto rounded-lg bg-zinc-950 p-4 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap text-zinc-100'
        >
          {lines.join('\n') || (error ? '暂无日志' : '正在连接日志…')}
        </pre>
      </DialogContent>
    </Dialog>
  )
}
function ConfirmDialog({
  action,
  close,
}: {
  action: Confirmation | null
  close: () => void
}) {
  const [busy, setBusy] = useState(false)
  async function run() {
    if (!action || busy) return
    setBusy(true)
    try {
      await action.run()
      close()
    } catch (e) {
      toast.error(message(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={!!action}
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{action?.title}</DialogTitle>
          <DialogDescription>{action?.description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant='outline' disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            variant='destructive'
            disabled={busy}
            onClick={() => void run()}
          >
            {busy ? '处理中…' : action?.label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
type Actions = {
  confirm: (action: Confirmation) => void
  logs: (target: LogTarget) => void
}
const statusLabels: Record<string, string> = {
  running: '运行中',
  stopped: '已停止',
  starting: '启动中',
  conflict: '端口冲突',
  crashlooped: '反复崩溃',
  unknown: '未知',
}
const purposes: Record<string, [string, string]> = {
  'dsh-gateway': ['DSH', 'DSH 网关服务'],
  'dsh-web': ['DSH', 'DSH 浏览器界面'],
  workbench: ['工作台', '工作台应用'],
  'workbench-mono-worker': ['工作台', '工作台后台任务'],
  'comfyui-neo': ['图像与视频', '图像生成'],
  'baidu-ocr': ['图像与视频', '文字识别'],
  'smart-erase': ['图像与视频', '智能擦除工具'],
  'video-toolbox-gateway': ['图像与视频', '视频工具入口'],
  'network-sms': ['业务与集成', '短信 Webhook 接入'],
  'hr-assistant': ['业务与集成', 'HR 业务助手'],
  'luopan-api': ['业务与集成', '罗盘 API 服务'],
  'mono-server': ['模型服务', 'Mono 模型服务'],
  'llama-server-qwen3': ['模型服务', 'Qwen3 模型推理'],
  'qwen36-llama-swap': ['模型服务', '按需切换模型'],
  minio: ['存储与数据库', '对象存储'],
  postgres: ['存储与数据库', '数据库服务'],
}
const purpose = (p: Project) => purposes[p.id] || ['其他', '未分类服务']
const projectName = (p: Project) => p.name_zh || p.name
const projectState = (p: Project) =>
  !p.host_online
    ? '主机离线'
    : p.status === 'running' && p.external
      ? '运行中（外部）'
      : statusLabels[p.status] || '未知'
const projectTone = (p: Project): 'good' | 'warn' | 'bad' | 'muted' =>
  !p.host_online
    ? 'muted'
    : p.status === 'running'
      ? p.external
        ? 'warn'
        : 'good'
      : p.status === 'conflict' || p.status === 'starting'
        ? 'warn'
        : p.status === 'crashlooped'
          ? 'bad'
          : 'muted'
function Projects({ store, confirm, logs }: { store: ConsoleData } & Actions) {
  const [query, setQuery] = useState('')
  const [host, setHost] = useState('')
  const [status, setStatus] = useState('')
  const [detail, setDetail] = useState<string | null>(null)
  const selected = store.projects.find((p) => p.id === detail)
  const rows = prioritizeProjects(
    store.projects.filter(
      (p) =>
        (!host || p.host === host) &&
        (!status || p.status === status) &&
        [p.name, p.name_zh, p.id, ...(p.tags || []), purpose(p)[1]]
          .join(' ')
          .toLowerCase()
          .includes(query.toLowerCase())
    )
  )
  const groups = [
    'DSH',
    '工作台',
    '图像与视频',
    '业务与集成',
    '模型服务',
    '存储与数据库',
    '其他',
  ]
  const hostName = (id: string) =>
    store.hosts.find((h) => h.id === id)?.name || id
  const change = (p: Project, action: 'start' | 'stop' | 'restart') => {
    const label = { start: '启动', stop: '停止', restart: '重启' }[action]
    confirm({
      title: label + ' ' + projectName(p),
      label,
      description:
        action === 'start'
          ? '确认启动此服务？'
          : '此操作会中断服务当前任务，请确认影响范围。',
      run: async () => {
        await post('/api/projects/' + encodeURIComponent(p.id) + '/' + action)
        toast.success(projectName(p) + ' 操作成功')
        await store.refresh()
      },
    })
  }
  return (
    <>
      <PageHeading
        title='项目服务'
        description='查看服务用途、主机状态与运行日志。'
        refresh={() => void store.refresh()}
      />
      <Notice>{store.errors.projects || store.errors.hosts}</Notice>
      <div className='flex flex-wrap gap-2'>
        {store.hosts.map((h) => (
          <StateBadge key={h.id} tone={h.online ? 'good' : 'muted'}>
            {h.name} · {h.online ? '在线' : '离线'}
          </StateBadge>
        ))}
      </div>
      <Card>
        <CardContent className='space-y-5 pt-6'>
          <div className='flex flex-wrap items-center gap-2'>
            <SearchBox
              value={query}
              onChange={setQuery}
              placeholder='搜索服务名、用途或标签'
            />
            <Filter
              value={host}
              onChange={setHost}
              label='全部主机'
              options={store.hosts.map((h) => ({ value: h.id, label: h.name }))}
            />
            <Filter
              value={status}
              onChange={setStatus}
              label='全部状态'
              options={Object.entries(statusLabels).map(([value, label]) => ({
                value,
                label,
              }))}
            />
            <span className='text-xs text-muted-foreground'>
              {rows.length} 个服务
            </span>
          </div>
          {groups.map((group) => {
            const items = rows.filter((p) => purpose(p)[0] === group)
            if (!items.length) return null
            return (
              <section key={group} className='space-y-2'>
                <h2 className='flex items-center gap-2 text-sm font-semibold'>
                  <Box className='size-4 text-muted-foreground' />
                  {group}
                  <span className='font-normal text-muted-foreground'>
                    {items.length} 项
                  </span>
                </h2>
                <DataTable
                  pageSize={100}
                  headers={['服务 / 用途', '主机', '状态', '操作']}
                  rows={items.map((p) => {
                    const running = ['running', 'conflict'].includes(p.status)
                    const manageable =
                      p.manage === 'own' &&
                      p.host_online &&
                      p.status !== 'starting'
                    return {
                      key: p.id,
                      cells: [
                        <div key='name'>
                          <div className='font-medium'>{projectName(p)}</div>
                          <div className='text-xs text-muted-foreground'>
                            {purpose(p)[1]} · {p.port ? ':' + p.port : '无端口'}
                          </div>
                        </div>,
                        hostName(p.host),
                        <div key='status' className='flex flex-wrap gap-1'>
                          <StateBadge tone={projectTone(p)}>
                            {projectState(p)}
                          </StateBadge>
                          {p.manage !== 'own' && (
                            <Badge variant='outline'>仅观察</Badge>
                          )}
                        </div>,
                        <div key='actions' className='flex flex-wrap gap-1'>
                          {p.manage === 'own' &&
                            (running ? (
                              <>
                                <Button
                                  size='sm'
                                  variant='outline'
                                  disabled={!manageable || store.preview}
                                  onClick={() => change(p, 'stop')}
                                >
                                  停止
                                </Button>
                                <Button
                                  size='sm'
                                  variant='outline'
                                  disabled={!manageable || store.preview}
                                  onClick={() => change(p, 'restart')}
                                >
                                  重启
                                </Button>
                              </>
                            ) : (
                              <Button
                                size='sm'
                                variant='outline'
                                disabled={!manageable || store.preview}
                                onClick={() => change(p, 'start')}
                              >
                                启动
                              </Button>
                            ))}
                          <Button
                            size='sm'
                            variant='ghost'
                            disabled={!p.host_online}
                            onClick={() =>
                              logs({
                                kind: 'project',
                                id: p.id,
                                title: projectName(p) + ' · 日志',
                              })
                            }
                          >
                            <Terminal />
                            日志
                          </Button>
                          <Button
                            size='sm'
                            variant='ghost'
                            onClick={() => setDetail(p.id)}
                          >
                            详情
                          </Button>
                        </div>,
                      ],
                    }
                  })}
                />
              </section>
            )
          })}
          {!rows.length && (
            <p className='py-8 text-center text-sm text-muted-foreground'>
              没有匹配的服务
            </p>
          )}
        </CardContent>
      </Card>
      <Dialog
        open={!!detail}
        onOpenChange={(open) => {
          if (!open) setDetail(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {selected ? projectName(selected) + ' · 服务详情' : '服务详情'}
            </DialogTitle>
            <DialogDescription>服务配置和运行信息</DialogDescription>
          </DialogHeader>
          {selected ? (
            <dl className='grid max-h-[60vh] grid-cols-[6rem_1fr] gap-x-3 gap-y-2 overflow-auto text-sm'>
              {[
                ['技术名称', selected.name],
                ['服务 ID', selected.id],
                ['用途', purpose(selected)[1]],
                ['主机', hostName(selected.host)],
                ['状态', projectState(selected)],
                ['管理方式', selected.manage === 'own' ? '可管理' : '仅观察'],
                ['端口', selected.port ? ':' + selected.port : '—'],
                ['PID', selected.pid?.toString() || '—'],
                ['程序路径', selected.cwd || '—'],
                ['数据路径', selected.data_dir || '—'],
                ['日志路径', selected.log_dir || '—'],
                ['运行路径', selected.runtime_dir || '—'],
                ['标签', selected.tags?.join('、') || '—'],
                ['状态说明', selected.message || '—'],
              ].map(([k, v]) => (
                <div key={k} className='contents'>
                  <dt className='text-muted-foreground'>{k}</dt>
                  <dd className='break-all'>{v}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p>此服务已不在当前列表中</p>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

function Tenants({
  store,
  confirm,
  logs,
  embedded = false,
}: { store: ConsoleData; embedded?: boolean } & Actions) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('')
  const gateway = store.gateway
  const stale = gateway?.tenants.filter((t) => t.stale) || []
  const restart = (names: string[]) =>
    confirm({
      title: names.length === 1 ? '重启租户后端' : '重启全部待生效后端',
      description:
        '将中断 ' +
        names.length +
        ' 位成员正在进行的对话。下次操作时按最新配置启动。',
      label: '确认重启',
      run: async () => {
        const result = await post<{ stopped: string[] }>(
          '/api/baoluo/restart',
          { names }
        )
        toast.success('已停止 ' + result.stopped.length + ' 个后端')
        await store.refresh()
      },
    })
  const tenants = (gateway?.tenants || []).filter(
    (t) =>
      tenantMatchesStatus(t, status) &&
      [t.user, t.displayName, t.role, displayRoleName(t.role)]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase())
  )
  return (
    <>
      {embedded ? (
        <div className='flex flex-wrap items-center justify-between gap-3'>
          <p className='text-sm text-muted-foreground'>
            查看成员后端的连接、进程与配置状态。
          </p>
          <Button variant='outline' onClick={() => void store.refresh()}>
            <RefreshCw />
            刷新
          </Button>
        </div>
      ) : (
        <PageHeading
          title='租户状态'
          description='查看成员后端的连接、进程与配置状态。'
          refresh={() => void store.refresh()}
        />
      )}
      <Notice>{store.errors.gateway}</Notice>
      {gateway && (
        <>
          {stale.length > 0 && (
            <Notice>
              <div className='flex flex-wrap items-center justify-between gap-2'>
                <span>
                  {stale.length}{' '}
                  位成员的配置待生效。重启后端后应用最新角色与权限。
                </span>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={store.preview}
                  onClick={() => restart(stale.map((t) => t.user))}
                >
                  全部重启
                </Button>
              </div>
            </Notice>
          )}
          <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
            {[
              {
                label: '在线后端',
                value:
                  gateway.tenants.length + ' / ' + gateway.gateway.maxActive,
                icon: Users,
              },
              { label: '待重启', value: stale.length, icon: RefreshCw },
              {
                label: '网关已运行',
                value: gateway.gateway.uptime,
                icon: Activity,
              },
              {
                label: '空闲回收',
                value: gateway.gateway.idleTimeout,
                icon: Timer,
              },
            ].map(({ label, value, icon: Icon }) => (
              <Card key={label} className='gap-2 py-4'>
                <CardHeader className='flex flex-row items-center justify-between'>
                  <CardDescription>{label}</CardDescription>
                  <Icon className='size-4 text-muted-foreground' />
                </CardHeader>
                <CardContent className='text-xl font-semibold'>
                  {value}
                </CardContent>
              </Card>
            ))}
          </div>
          <Card>
            <CardHeader>
              <CardTitle>在线租户</CardTitle>
              <CardDescription>
                监听 {gateway.gateway.listen} · 租户目录{' '}
                {gateway.gateway.tenantRoot}
              </CardDescription>
            </CardHeader>
            <CardContent className='space-y-4'>
              <div className='flex flex-wrap items-center gap-2'>
                <SearchBox
                  value={query}
                  onChange={setQuery}
                  placeholder='搜索成员或角色'
                />
                <Filter
                  value={status}
                  onChange={setStatus}
                  label='全部状态'
                  options={[
                    { value: 'ready', label: '就绪' },
                    { value: 'stale', label: '待重启' },
                    { value: 'starting', label: '启动中' },
                  ]}
                />
              </div>
              <DataTable
                headers={[
                  '成员',
                  '角色',
                  '状态',
                  '连接',
                  '空闲',
                  '端口 · PID',
                  '操作',
                ]}
                rows={tenants.map((t) => ({
                  key: t.user,
                  cells: [
                    <div key='member'>
                      <div className='font-medium'>
                        {t.displayName || t.user}
                      </div>
                      <div className='text-xs text-muted-foreground'>
                        {t.user}
                      </div>
                    </div>,
                    displayRoleName(t.role),
                    <StateBadge
                      key='state'
                      tone={!t.ready || t.stale ? 'warn' : 'good'}
                    >
                      {!t.ready ? '启动中' : t.stale ? '待重启' : '就绪'}
                    </StateBadge>,
                    t.activeSockets,
                    t.idleFor,
                    ':' + t.port + ' · ' + (t.pid || '—'),
                    <div key='actions' className='flex gap-1'>
                      <Button
                        size='sm'
                        variant='ghost'
                        onClick={() =>
                          logs({
                            kind: 'tenant',
                            id: t.user,
                            title: (t.displayName || t.user) + ' · 后端日志',
                          })
                        }
                      >
                        <Terminal />
                        日志
                      </Button>
                      <Button
                        size='sm'
                        variant='outline'
                        disabled={store.preview}
                        onClick={() => restart([t.user])}
                      >
                        重启
                      </Button>
                    </div>,
                  ],
                }))}
                empty='暂无匹配的在线租户'
              />
            </CardContent>
          </Card>
        </>
      )}
    </>
  )
}

export function TenantStatusPage({ embedded = false }: { embedded?: boolean }) {
  const store = useConsole()
  const [action, setAction] = useState<Confirmation | null>(null)
  const [log, setLog] = useState<LogTarget | null>(null)
  return (
    <div className='space-y-5'>
      <Tenants
        store={store}
        embedded={embedded}
        confirm={setAction}
        logs={setLog}
      />
      <ConfirmDialog action={action} close={() => setAction(null)} />
      {log && (
        <LogDialog
          key={log.kind + ':' + log.id}
          target={log}
          close={() => setLog(null)}
        />
      )}
    </div>
  )
}

const taskStates: Record<string, string> = {
  Ready: '就绪',
  Disabled: '已禁用',
  Running: '运行中',
  Queued: '已排队',
}
const taskResults: Record<number, string> = {
  0: '成功',
  1: '失败',
  267009: '正在运行',
  267011: '从未运行',
  267014: '已终止 / 未运行',
  3221225786: 'Ctrl-C 终止',
  4294967295: '失败',
}
function Tasks({ store }: { store: ConsoleData }) {
  const [query, setQuery] = useState('')
  const [host, setHost] = useState('')
  const rows = store.tasks.filter(
    (t) =>
      (!host || t.host === host) &&
      [t.Name, t.display_name, t.Path]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase())
  )
  return (
    <>
      <PageHeading
        title='计划任务'
        description='查看代理采集的 Windows 计划任务。本页只读。'
        refresh={() => void store.refresh()}
      />
      <Notice>{store.errors.tasks}</Notice>
      <Card>
        <CardContent className='space-y-4 pt-6'>
          <div className='flex flex-wrap items-center gap-2'>
            <SearchBox
              value={query}
              onChange={setQuery}
              placeholder='搜索任务名称'
            />
            <Filter
              value={host}
              onChange={setHost}
              label='全部主机'
              options={store.hosts.map((h) => ({ value: h.id, label: h.name }))}
            />
            <span className='text-xs text-muted-foreground'>
              {rows.length} 个任务
            </span>
          </div>
          <DataTable
            headers={[
              '任务',
              '主机',
              '状态',
              '上次结果',
              '上次运行',
              '下次运行',
            ]}
            rows={rows.map((t, index) => ({
              key: t.host + ':' + t.Path + ':' + t.Name + ':' + index,
              cells: [
                <div key='name'>
                  <div className='font-medium'>{t.display_name || t.Name}</div>
                  <div className='text-xs text-muted-foreground'>{t.Path}</div>
                </div>,
                store.hosts.find((h) => h.id === t.host)?.name || t.host,
                <Badge key='state' variant='outline'>
                  {taskStates[t.State] || t.State || '—'}
                </Badge>,
                <StateBadge
                  key='result'
                  tone={
                    !t.host_online
                      ? 'muted'
                      : t.LastTaskResult === 0
                        ? 'good'
                        : [1, 4294967295].includes(t.LastTaskResult ?? -1)
                          ? 'bad'
                          : 'muted'
                  }
                >
                  {!t.host_online
                    ? '主机离线 · 缓存记录'
                    : t.LastTaskResult == null
                      ? '—'
                      : taskResults[t.LastTaskResult] ||
                        '代码 ' + t.LastTaskResult}
                </StateBadge>,
                t.LastTaskResult === 267011 ? '—' : time(t.LastRunTime),
                time(t.NextRunTime),
              ],
            }))}
          />
        </CardContent>
      </Card>
    </>
  )
}

const actionNames: Record<string, string> = {
  'user.create': '新增成员',
  'user.role': '修改角色',
  'user.password': '设置密码',
  'user.profile': '修改姓名',
  'user.link': '生成登录链接',
  'user.delete': '删除成员',
  'role.create': '新建角色',
  'role.delete': '删除角色',
  'role.entitlements': '修改配额',
  'role.features': '修改功能权限',
  'role.capabilities-review': '确认新版本权限',
  'settings.template': '更新新员工模板',
  'settings.luopan': '更新罗盘收件人',
  'luopan.backfill': '补发罗盘历史报告',
  'settings.model-provider': '更新模型供应商',
  'tenant.restart': '重启租户后端',
  'feedback.triage': '处理反馈',
  start: '启动项目',
  stop: '停止项目',
  restart: '重启项目',
}
function Audit({ store }: { store: ConsoleData }) {
  const [query, setQuery] = useState('')
  const [source, setSource] = useState('')
  const rows = useMemo(
    () =>
      [
        ...store.audit.map((r, i) => ({
          key: 'b' + i,
          stamp: r.ts,
          actor: r.actor,
          action: actionNames[r.action] || r.action,
          target: r.target,
          summary: r.summary,
          source: 'Baoluo',
          result: '已记录',
        })),
        ...store.operations.map((r, i) => ({
          key: 'p' + i,
          stamp: r.ts,
          actor: r.username,
          action: actionNames[r.action] || r.action,
          target: r.project_id,
          summary: r.message,
          source: '项目运维',
          result: r.ok ? '成功' : '失败',
        })),
      ]
        .sort((a, b) => {
          const stamp = (x: string | number) =>
            new Date(typeof x === 'number' ? x * 1000 : x).getTime()
          return stamp(b.stamp) - stamp(a.stamp)
        })
        .filter(
          (r) =>
            (!source || r.source === source) &&
            [r.actor, r.action, r.target, r.summary]
              .join(' ')
              .toLowerCase()
              .includes(query.toLowerCase())
        ),
    [store.audit, store.operations, query, source]
  )
  return (
    <>
      <PageHeading
        title='操作记录'
        description='统一查看 Baoluo 管理操作与项目运维历史。'
        refresh={() => void store.refresh()}
      />
      <Notice>
        {(store.errors.audit || store.errors.operations) &&
          '部分记录暂时不可用：' +
            (store.errors.audit || store.errors.operations)}
      </Notice>
      <Card>
        <CardContent className='space-y-4 pt-6'>
          <div className='flex flex-wrap items-center gap-2'>
            <SearchBox
              value={query}
              onChange={setQuery}
              placeholder='搜索操作者、对象或内容'
            />
            <Filter
              value={source}
              onChange={setSource}
              label='全部来源'
              options={['Baoluo', '项目运维'].map((v) => ({
                value: v,
                label: v,
              }))}
            />
          </div>
          <DataTable
            headers={['时间', '操作者', '动作', '对象', '说明', '来源', '结果']}
            rows={rows.map((r) => ({
              key: r.key,
              cells: [
                time(r.stamp),
                r.actor || '—',
                r.action,
                r.target || '—',
                <span key='summary' className='block max-w-sm break-words'>
                  {r.summary || '—'}
                </span>,
                <Badge key='source' variant='outline'>
                  {r.source}
                </Badge>,
                <StateBadge
                  key='result'
                  tone={
                    r.result === '成功'
                      ? 'good'
                      : r.result === '失败'
                        ? 'bad'
                        : 'muted'
                  }
                >
                  {r.result}
                </StateBadge>,
              ],
            }))}
          />
        </CardContent>
      </Card>
    </>
  )
}

interface Check {
  ts: number
  ip: string
  label: string
  api_country: string
  info_country: string
  guide_country: string
  consistent: boolean
  proxy_flag: string
  hosting_flag: string
  carried?: string[]
}
interface Probe {
  ts: number
  source: string
  egress_ip: string
  loc: string
  colo: string
  claude: string
}
interface Change {
  id: string
  kind: 'check' | 'probe'
  ts: number
  until: number | null
  label: string
  summary: string
  detail: string
}
interface ProxyData {
  checks: Check[]
  probes: Probe[]
  changes?: {
    check_samples: number
    probe_samples: number
    since: number | null
    events: Change[]
  }
  runtime?: {
    checks: boolean
    checks_configured?: boolean
    egress: boolean
    checks_interval: number
    egress_interval: number
    egress_error: string
  }
}
const beijing = (ts?: number | null) => time(ts, 'Asia/Shanghai')
function held(c: Change) {
  const mins = Math.max(
    0,
    Math.round(((c.until ?? Date.now() / 1000) - c.ts) / 60)
  )
  return (
    (mins < 60
      ? mins + ' 分钟'
      : Math.floor(mins / 60) + ' 小时 ' + (mins % 60) + ' 分') +
    (c.until ? '' : '（至今）')
  )
}
function ProxyHealth({
  store,
  confirm,
}: { store: ConsoleData } & Pick<Actions, 'confirm'>) {
  const [data, setData] = useState<ProxyData | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const lifecycle = useRef({ active: true, request: 0 })
  const load = useCallback(async () => {
    const cycle = lifecycle.current
    const id = ++cycle.request
    try {
      const result = await api<ProxyData>('/api/proxy-health/latest')
      if (cycle.active && id === cycle.request) {
        setData(result)
        setError('')
      }
    } catch (e) {
      if (cycle.active && id === cycle.request) setError(message(e))
    } finally {
      if (cycle.active && id === cycle.request) setLoading(false)
    }
  }, [])
  useEffect(() => {
    const cycle = { active: true, request: 0 }
    lifecycle.current = cycle
    const initial = window.setTimeout(() => void load(), 0)
    const timer = window.setInterval(() => void load(), 60000)
    return () => {
      cycle.active = false
      window.clearTimeout(initial)
      window.clearInterval(timer)
    }
  }, [load])
  const runtime = data?.runtime
  const toggle = (name: 'checks' | 'egress') => {
    if (!runtime) return
    const enabled = !runtime[name]
    const what = name === 'checks' ? '库登记采样' : '真实出口检测'
    confirm({
      title: (enabled ? '启动' : '停止') + what,
      description: enabled
        ? '确认启动定期检测？'
        : '停止后将暂停该项定期检测。',
      label: enabled ? '启动' : '停止',
      run: async () => {
        await post('/api/proxy-health/control', { name, enabled })
        toast.success('设置已更新')
        await load()
      },
    })
  }
  const carried = (c: Check, field: keyof Check) =>
    c.carried?.includes(field) ? '本次没查到，沿用上一轮的值' : undefined
  const changes =
    data?.changes?.events.filter((c) => c.summary !== '开始记录') || []
  return (
    <>
      <PageHeading
        title='代理健康'
        description='查看库登记与圣何塞真实出口的检测结果。时间为北京时间。'
        refresh={() => {
          setLoading(true)
          void load()
        }}
      />
      <Notice>{error}</Notice>
      <Notice>
        {runtime?.checks_configured === false &&
          '尚未配置巡检目标，当前无法进行库登记巡检。'}
      </Notice>
      {loading && !data && (
        <p className='text-sm text-muted-foreground'>正在加载…</p>
      )}
      <Card>
        <CardHeader>
          <CardTitle>库登记（当前）</CardTitle>
          <CardDescription>
            对比 ip-api、ipinfo 和 ip.guide 的结果。
          </CardDescription>
        </CardHeader>
        <CardContent className='space-y-4'>
          {runtime && (
            <Button
              size='sm'
              variant='outline'
              disabled={store.preview || loading}
              onClick={() => toggle('checks')}
            >
              {runtime.checks ? '停止采样' : '启动采样'}
            </Button>
          )}
          <DataTable
            headers={[
              '节点',
              'ip-api',
              'ipinfo',
              'ip.guide',
              '一致性',
              '代理 / 托管',
              '最近检查',
            ]}
            rows={(data?.checks || []).map((c, i) => ({
              key: c.ip + ':' + i,
              cells: [
                <div key='node'>
                  <div>{c.label}</div>
                  <div className='text-xs text-muted-foreground'>{c.ip}</div>
                </div>,
                <span key='api' title={carried(c, 'api_country')}>
                  {c.api_country || '—'}
                </span>,
                <span key='info' title={carried(c, 'info_country')}>
                  {c.info_country || '—'}
                </span>,
                <span key='guide' title={carried(c, 'guide_country')}>
                  {c.guide_country || '—'}
                </span>,
                <StateBadge key='state' tone={c.consistent ? 'good' : 'bad'}>
                  {c.consistent ? '一致' : '分裂'}
                </StateBadge>,
                <span
                  key='flags'
                  title={carried(c, 'proxy_flag') || carried(c, 'hosting_flag')}
                >
                  proxy:{c.proxy_flag} hosting:{c.hosting_flag}
                </span>,
                beijing(c.ts),
              ],
            }))}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>真实出口（当前，仅圣何塞）</CardTitle>
          <CardDescription>检查出口位置及 Claude 响应。</CardDescription>
        </CardHeader>
        <CardContent className='space-y-4'>
          {runtime && (
            <Button
              size='sm'
              variant='outline'
              disabled={store.preview || loading}
              onClick={() => toggle('egress')}
            >
              {runtime.egress ? '停止检测' : '启动检测'}
            </Button>
          )}
          <Notice>{runtime?.egress_error}</Notice>
          <DataTable
            headers={['探针', '出口 IP', '位置', '机房', 'Claude', '最近上报']}
            empty={runtime?.egress ? '检测已启动，等待探针结果' : '检测未启动'}
            rows={(data?.probes || []).map((p, i) => ({
              key: p.source + ':' + i,
              cells: [
                p.source,
                p.egress_ip,
                <StateBadge key='loc' tone={p.loc === 'US' ? 'good' : 'bad'}>
                  {p.loc || '—'}
                </StateBadge>,
                p.colo || '—',
                <StateBadge
                  key='claude'
                  tone={
                    p.claude?.includes('401')
                      ? 'good'
                      : p.claude?.includes('403')
                        ? 'bad'
                        : 'muted'
                  }
                >
                  {p.claude || '—'}
                </StateBadge>,
                beijing(p.ts),
              ],
            }))}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>变更历史</CardTitle>
          <CardDescription>
            库登记 {data?.changes?.check_samples ?? 0} 次 · 真实出口{' '}
            {data?.changes?.probe_samples ?? 0} 次
            {data?.changes?.since ? ' · 自 ' + beijing(data.changes.since) : ''}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable
            headers={[
              '变更时间',
              '来源',
              '对象',
              '当时结论',
              '相对上一段',
              '持续',
            ]}
            pageSize={15}
            empty='暂无变更记录'
            rows={changes.map((c) => ({
              key: c.id,
              cells: [
                beijing(c.ts),
                c.kind === 'check' ? '库登记' : '真实出口',
                c.label,
                c.detail,
                c.summary,
                held(c),
              ],
            }))}
          />
        </CardContent>
      </Card>
    </>
  )
}

export function OpsPage({ path }: { path: string }) {
  const store = useConsole()
  const [action, setAction] = useState<Confirmation | null>(null)
  const [log, setLog] = useState<LogTarget | null>(null)
  const actions: Actions = { confirm: setAction, logs: setLog }
  const page = path.split('?')[0]
  return (
    <div className='space-y-5'>
      {page === '/projects' && <Projects store={store} {...actions} />}
      {page === '/baoluo/status' && <Tenants store={store} {...actions} />}
      {page === '/tasks' && <Tasks store={store} />}
      {page === '/proxy-health' && <ProxyHealth store={store} {...actions} />}
      {page === '/baoluo/audit' && <Audit store={store} />}
      <ConfirmDialog action={action} close={() => setAction(null)} />
      {log && (
        <LogDialog
          key={log.kind + ':' + log.id}
          target={log}
          close={() => setLog(null)}
        />
      )}
    </div>
  )
}
