import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { api, useConsole } from '@/baoluo/core'
import { RefreshCw, Search } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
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
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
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
import { StatusTag } from '@/components/status-tag'
import { menuCatalog } from '../../../frontend/src/menu-layout'
import type { Admin, Settings } from '../../../frontend/src/types'

type Slot =
  | 'conversation'
  | 'imageToPrompt'
  | 'videoToPrompt'
  | 'dewuJudge'
  | 'complianceVision'
  | 'productAngle'
type Route = { provider: string; model: string }
type Model = { id: string; capabilities: string[] }
type Provider = {
  id: string
  label: string
  models: Model[]
  credentialConfigured: boolean
}
type Baseline = {
  observations: {
    source: string
    model: string
    provider: string | null
    count: number
  }[]
  unknownCount: number
}
type ModelConfig = {
  models: Model[]
  providers?: Provider[]
  routes: Record<Slot, Route | null>
  credentialConfigured: boolean
  baseline?: Record<Slot, Baseline>
}
type Selection = {
  version: number
  global: Route[]
  tenants: Record<
    string,
    { models: Route[] | null; defaultModel: Route | null }
  >
  users: { name: string; displayName: string }[]
  publishedDefault: Route | null
}
const slots: { id: Slot; label: string }[] = [
  { id: 'conversation', label: '全局对话' },
  { id: 'imageToPrompt', label: '图片反推' },
  { id: 'videoToPrompt', label: '视频反推' },
  { id: 'dewuJudge', label: '得物筛款' },
  { id: 'complianceVision', label: '商品合规检测' },
  { id: 'productAngle', label: '商品套图角度识别' },
]

function PageHeader({
  title,
  description,
  refresh,
  busy,
}: {
  title: string
  description: string
  refresh: () => void
  busy: boolean
}) {
  void description
  return (
    <div className='flex min-h-8 flex-wrap items-center justify-between gap-3'>
      <h1 className='text-[20px] leading-7 font-semibold tracking-tight'>
        {title}
      </h1>
      <Button variant='outline' onClick={refresh} disabled={busy}>
        <RefreshCw className={busy ? 'animate-spin' : ''} />
        刷新
      </Button>
    </div>
  )
}
function Message({
  children,
  error = false,
}: {
  children: ReactNode
  error?: boolean
}) {
  return (
    <p
      role={error ? 'alert' : 'status'}
      className={
        error
          ? 'py-3 text-sm text-destructive'
          : 'py-6 text-center text-sm text-muted-foreground'
      }
    >
      {children}
    </p>
  )
}
function SearchField({
  value,
  change,
  placeholder,
}: {
  value: string
  change: (v: string) => void
  placeholder: string
}) {
  return (
    <div className='relative'>
      <Search className='absolute top-2.5 left-3 size-4 text-muted-foreground' />
      <Input
        className='pl-9'
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => change(e.target.value)}
      />
    </div>
  )
}
function Detail({
  title,
  description,
  children,
}: {
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant='outline' size='sm'>
          详情
        </Button>
      </DialogTrigger>
      <DialogContent className='max-h-[85vh] overflow-y-auto sm:max-w-xl'>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  )
}
function Fields({ entries }: { entries: [string, ReactNode][] }) {
  return (
    <dl className='divide-y rounded-md border'>
      {entries.map(([label, value], i) => (
        <div
          key={i}
          className='grid gap-1 px-3 py-2 text-sm sm:grid-cols-[9rem_1fr]'
        >
          <dt className='text-muted-foreground'>{label}</dt>
          <dd className='min-w-0 break-words whitespace-pre-wrap'>{value}</dd>
        </div>
      ))}
    </dl>
  )
}
const status = (enabled: boolean, yes = '启用', no = '停用') => (
  <StatusTag tone={enabled ? 'success' : 'muted'}>
    {enabled ? yes : no}
  </StatusTag>
)
const normalize = (value: string) => value.trim().toLocaleLowerCase()
function useResource<T>(path: string, native = false) {
  const key = useMemo(() => ({ path, native }), [path, native])
  const [state, setState] = useState<{
    key: typeof key
    data: T | null
    error: string
    busy: boolean
  } | null>(null)
  const lifetime = useRef<AbortController | null>(null)
  const seq = useRef(0)
  const request = useCallback(
    async (signal: AbortSignal) => {
      const id = ++seq.current
      try {
        let next: T
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(15000)])
        if (native) {
          const response = await fetch(path, {
            credentials: 'same-origin',
            signal: timeout,
          })
          const body = await response.json()
          if (!response.ok)
            throw new Error(
              body?.detail || body?.error || `HTTP ${response.status}`
            )
          next = body as T
        } else next = await api<T>(path, { signal: timeout })
        return { id, data: next, error: '' }
      } catch (e) {
        return {
          id,
          data: null,
          error: e instanceof Error ? e.message : '读取失败',
        }
      }
    },
    [native, path]
  )
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    void request(controller.signal).then((result) => {
      if (!controller.signal.aborted && result.id === seq.current)
        setState({ key, data: result.data, error: result.error, busy: false })
    })
    return () => controller.abort()
  }, [key, request])
  const load = useCallback(async () => {
    const controller = lifetime.current
    if (!controller || controller.signal.aborted) return
    setState((previous) => ({
      key,
      data: previous?.key === key ? previous.data : null,
      error: '',
      busy: true,
    }))
    const result = await request(controller.signal)
    if (!controller.signal.aborted && result.id === seq.current)
      setState({ key, data: result.data, error: result.error, busy: false })
  }, [key, request])
  const current = state?.key === key ? state : null
  return {
    data: current?.data ?? null,
    error: current?.error ?? '',
    busy: current?.busy ?? true,
    load,
  }
}
function providerList(config: ModelConfig | null): Provider[] {
  if (!config) return []
  return (
    config.providers ?? [
      {
        id: 'qianwen-plan',
        label: '千问 Plan',
        models: config.models ?? [],
        credentialConfigured: config.credentialConfigured,
      },
    ]
  )
}
function routeName(route: Route | null | undefined, providers: Provider[]) {
  if (!route) return '沿用原有配置'
  return `${providers.find((p) => p.id === route.provider)?.label ?? route.provider} / ${route.model}`
}
function ModelPage() {
  const [env, setEnv] = useState<'production' | 'test'>('production')
  const models = useResource<ModelConfig>(
    env === 'production' ? '/api/baoluo/models' : '/api/test-models',
    env === 'test'
  )
  const selection = useResource<Selection>('/api/baoluo/models/selection')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [tenant, setTenant] = useState('')
  const providers = providerList(models.data)
  const visible = slots.filter((s) => {
    const route = models.data?.routes?.[s.id]
    return (
      (filter === 'all' || (filter === 'assigned' ? !!route : !route)) &&
      normalize(
        [s.label, route ? routeName(route, providers) : '沿用原有配置'].join(
          ' '
        )
      ).includes(normalize(query))
    )
  })
  const sel = selection.data
  const entry = tenant ? sel?.tenants?.[tenant] : undefined
  const effectiveModels = entry ? (entry.models ?? sel?.global ?? []) : []
  const published = sel?.publishedDefault
  const automaticDefault =
    published &&
    effectiveModels.some(
      (r) => r.provider === published.provider && r.model === published.model
    )
      ? published
      : effectiveModels[0]
  const refresh = () => {
    void models.load()
    if (env === 'production') void selection.load()
  }
  const busy = models.busy || (env === 'production' && selection.busy)
  return (
    <div className='space-y-6'>
      <PageHeader
        title='模型管理'
        description='查看模型供应商、功能分配和对话模型权限。'
        refresh={refresh}
        busy={busy}
      />
      <Tabs
        value={env}
        onValueChange={(v) => {
          setEnv(v as 'production' | 'test')
          setQuery('')
          setFilter('all')
        }}
      >
        <TabsList>
          <TabsTrigger value='production'>正式环境</TabsTrigger>
          <TabsTrigger value='test'>测试环境 · 3080</TabsTrigger>
        </TabsList>
      </Tabs>
      {models.error && <Message error>{models.error}</Message>}
      {models.busy && !models.data && <Message>正在读取模型配置…</Message>}
      {models.data && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>模型供应商</CardTitle>
              <CardDescription>密钥仅显示配置状态。</CardDescription>
            </CardHeader>
            <CardContent className='space-y-3'>
              {providers.length ? (
                providers.map((p) => (
                  <div
                    key={p.id}
                    className='flex flex-wrap items-center justify-between gap-3 rounded-md border p-3'
                  >
                    <div>
                      <div className='font-medium'>{p.label}</div>
                      <p className='text-xs text-muted-foreground'>
                        {p.models?.length ?? 0} 个模型 ·{' '}
                        {p.credentialConfigured ? '密钥已配置' : '未配置密钥'}
                      </p>
                    </div>
                    <Detail title={p.label} description='供应商模型目录'>
                      <Fields
                        entries={[
                          ['供应商标识', p.id],
                          [
                            '密钥状态',
                            status(p.credentialConfigured, '已配置', '未配置'),
                          ],
                        ]}
                      />
                      {p.models?.length ? (
                        <div className='space-y-2'>
                          {p.models.map((m) => (
                            <div
                              key={m.id}
                              className='rounded-md border p-3 text-sm'
                            >
                              <div className='font-medium'>{m.id}</div>
                              <div className='mt-1 flex flex-wrap gap-1'>
                                {(m.capabilities ?? []).map((c) => (
                                  <Badge key={c} variant='secondary'>
                                    {c}
                                  </Badge>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <Message>暂无模型</Message>
                      )}
                    </Detail>
                  </div>
                ))
              ) : (
                <Message>暂无模型供应商</Message>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>模型分配</CardTitle>
              <CardDescription>
                {env === 'production'
                  ? '正式环境已保存的配置。运行中的成员可能需要重启后生效。'
                  : '测试环境配置。'}
              </CardDescription>
            </CardHeader>
            <CardContent className='space-y-4'>
              <div className='flex flex-wrap gap-2'>
                <SearchField
                  value={query}
                  change={setQuery}
                  placeholder='搜索功能或模型'
                />
                <Select value={filter} onValueChange={setFilter}>
                  <SelectTrigger aria-label='分配状态'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='all'>全部状态</SelectItem>
                    <SelectItem value='assigned'>已分配</SelectItem>
                    <SelectItem value='inherit'>沿用配置</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>功能</TableHead>
                    <TableHead>模型</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead>操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.map((s) => {
                    const r = models.data?.routes?.[s.id]
                    const b = models.data?.baseline?.[s.id]
                    return (
                      <TableRow key={s.id}>
                        <TableCell className='font-medium'>{s.label}</TableCell>
                        <TableCell>{routeName(r, providers)}</TableCell>
                        <TableCell>
                          {status(!!r, '已分配', '沿用配置')}
                        </TableCell>
                        <TableCell>
                          <Detail title={s.label} description='功能模型配置'>
                            <Fields
                              entries={[
                                ['功能', s.label],
                                ['模型', routeName(r, providers)],
                                ['未知配置数', b?.unknownCount ?? '—'],
                              ]}
                            />
                            {b?.observations?.length ? (
                              <div className='space-y-2 text-sm'>
                                {b.observations.map((o, i) => (
                                  <div
                                    key={i}
                                    className='rounded-md border p-2'
                                  >
                                    {o.model} · {o.provider ?? '未知供应商'} ·{' '}
                                    {o.source === 'tenant-profile'
                                      ? '成员配置'
                                      : o.source === 'deployment-overlay'
                                        ? '部署配置'
                                        : o.source}{' '}
                                    · {o.count} 条
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </Detail>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
              {!visible.length && <Message>没有匹配的模型分配</Message>}
            </CardContent>
          </Card>
        </>
      )}
      {env === 'production' && (
        <Card>
          <CardHeader>
            <CardTitle>对话模型权限</CardTitle>
            <CardDescription>
              查看全局可用列表及成员的授权配置。
            </CardDescription>
          </CardHeader>
          <CardContent className='space-y-4'>
            {selection.error && <Message error>{selection.error}</Message>}
            {selection.busy && !sel && <Message>正在读取权限配置…</Message>}
            {sel && (
              <>
                <Fields
                  entries={[
                    [
                      '全局可用列表',
                      sel.global?.length
                        ? sel.global
                            .map((r) => routeName(r, providers))
                            .join('、')
                        : '无',
                    ],
                    [
                      '已发布全局对话',
                      sel.publishedDefault
                        ? routeName(sel.publishedDefault, providers)
                        : '无',
                    ],
                  ]}
                />
                <Select
                  value={tenant || '__none__'}
                  onValueChange={(v) => setTenant(v === '__none__' ? '' : v)}
                >
                  <SelectTrigger className='w-full' aria-label='选择成员'>
                    <SelectValue placeholder='选择成员' />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='__none__'>选择成员查看</SelectItem>
                    {Object.keys(sel.tenants ?? {}).map((name) => (
                      <SelectItem key={name} value={name}>
                        {sel.users?.find((u) => u.name === name)?.displayName ||
                          name}{' '}
                        · {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {!Object.keys(sel.tenants ?? {}).length && (
                  <Message>暂无已授权成员</Message>
                )}
                {entry && (
                  <Fields
                    entries={[
                      ['成员账号', tenant],
                      [
                        '列表来源',
                        entry.models === null ? '沿用全局' : '独立配置',
                      ],
                      [
                        '可用模型',
                        (entry.models ?? sel.global)
                          .map((r) => routeName(r, providers))
                          .join('、') || '无',
                      ],
                      [
                        '默认模型',
                        entry.defaultModel
                          ? routeName(entry.defaultModel, providers)
                          : automaticDefault
                            ? routeName(automaticDefault, providers) +
                              '（自动）'
                            : '无可用模型',
                      ],
                    ]}
                  />
                )}
              </>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}

const runtimeLabels: Record<string, string> = {
  listen: '监听地址',
  adminRoles: '业务管理员角色',
  defaultRole: '默认角色',
  maxActive: '同时在线后端上限',
  idleTimeout: '空闲回收',
  startupTimeout: '启动超时',
  sessionMaxAge: '业务登录有效期',
  loginLinkTtl: '登录链接有效期',
  tenantRoot: '租户目录',
  repoRoot: '代码目录',
  patches: '共享配置层',
  rolePatches: '角色配置层',
  overlayDir: '管理台生成目录',
  featureCatalogFile: '功能目录',
}
function safeAddress(value: string) {
  try {
    const url = new URL(value)
    return url.origin + url.pathname
  } catch {
    return '—'
  }
}
function runtimeText(value: unknown): string {
  if (value == null) return '—'
  if (Array.isArray(value)) return value.map(runtimeText).join('、') || '—'
  if (typeof value === 'object')
    return (
      Object.entries(value)
        .filter(
          ([key]) =>
            !/key|secret|token|password|credential|authorization|cookie/i.test(
              key
            )
        )
        .map(([key, item]) => `${key}：${runtimeText(item)}`)
        .join('\n') || '—'
    )
  return String(value)
}
function SettingsPage() {
  const { settings, errors, loading, refresh } = useConsole()
  const s: Settings | null = settings
  const [providerQuery, setProviderQuery] = useState('')
  const matchingProviders = (s?.modelProviders ?? []).filter((p) =>
    normalize([p.name, p.id, ...(p.models ?? [])].join(' ')).includes(
      normalize(providerQuery)
    )
  )
  const effortLabels: Record<string, string> = {
    off: '关闭',
    low: '低',
    high: '高',
    max: '最高',
  }
  const runtime: [string, ReactNode][] = Object.entries(s?.runtime ?? {})
    .filter(([k]) => k in runtimeLabels)
    .map(([k, v]) => [runtimeLabels[k], runtimeText(v)])
  return (
    <div className='space-y-6'>
      <PageHeader
        title='系统设置'
        description='查看模型供应商、成员模板和网关运行参数。'
        refresh={() => void refresh()}
        busy={loading}
      />
      {errors.settings && <Message error>{errors.settings}</Message>}
      {!s && (
        <Message>{loading ? '正在读取系统设置…' : '暂无系统设置'}</Message>
      )}
      {s && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>模型供应商</CardTitle>
              <CardDescription>OpenAI 兼容接口的已配置供应商。</CardDescription>
            </CardHeader>
            <CardContent className='space-y-3'>
              <SearchField
                value={providerQuery}
                change={setProviderQuery}
                placeholder='搜索供应商或模型'
              />
              {matchingProviders.length ? (
                matchingProviders.map((p) => (
                  <div
                    key={p.id}
                    className='flex flex-wrap items-center justify-between gap-3 rounded-md border p-3'
                  >
                    <div className='min-w-0'>
                      <div className='font-medium'>{p.name}</div>
                      <p className='text-xs break-all text-muted-foreground'>
                        {safeAddress(p.baseURL)} ·{' '}
                        {p.hasKey ? '密钥已配置' : '未配置密钥'}
                      </p>
                    </div>
                    <Detail title={p.name} description='供应商配置详情'>
                      <Fields
                        entries={[
                          ['标识', p.id],
                          ['接口协议', p.api],
                          ['API 地址', safeAddress(p.baseURL)],
                          ['模型', p.models?.join('、') || '暂无模型'],
                          ['密钥状态', p.hasKey ? '已配置' : '未配置'],
                        ]}
                      />
                    </Detail>
                  </div>
                ))
              ) : (
                <Message>
                  {providerQuery ? '没有匹配的供应商' : '尚未配置模型供应商'}
                </Message>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>新成员模板</CardTitle>
              <CardDescription>仅影响新建的个人目录。</CardDescription>
            </CardHeader>
            <CardContent>
              <Fields
                entries={[
                  ['模板路径', s.template?.path || '未使用模板'],
                  [
                    '来源',
                    s.template?.source === 'console'
                      ? '管理台设置'
                      : '配置文件',
                  ],
                  [
                    '目录状态',
                    s.template?.summary
                      ? s.template.summary.exists
                        ? '存在'
                        : '不存在'
                      : '未知',
                  ],
                  [
                    '复制内容',
                    s.template?.summary?.copied?.join('、') || '无记录',
                  ],
                  [
                    '跳过内容',
                    s.template?.summary?.skipped?.join('、') || '无记录',
                  ],
                ]}
              />
            </CardContent>
          </Card>
          {s.reasoning && (
            <Card>
              <CardHeader>
                <CardTitle>思考档位</CardTitle>
                <CardDescription>
                  适用于非管理员成员，在线成员需重启后端后生效。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Fields
                  entries={[
                    [
                      '当前档位',
                      effortLabels[s.reasoning.effort] ?? s.reasoning.effort,
                    ],
                    [
                      '来源',
                      s.reasoning.source === 'console' ? '管理台设置' : '默认',
                    ],
                  ]}
                />
              </CardContent>
            </Card>
          )}
          <Card>
            <CardHeader>
              <CardTitle>运行参数</CardTitle>
              <CardDescription>
                网关运行参数需修改配置文件并重启网关。
              </CardDescription>
            </CardHeader>
            <CardContent>
              {runtime.length ? (
                <Fields entries={runtime} />
              ) : (
                <Message>暂无可显示的运行参数</Message>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
function AdminPage() {
  const admins = useResource<Admin[]>('/api/admins')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const labels = useMemo(
    () =>
      new Map(
        menuCatalog.flatMap((g) =>
          g.items.map((i) => [i.key, i.title] as const)
        )
      ),
    []
  )
  const rows = (admins.data ?? []).filter(
    (a) =>
      normalize(a.username).includes(normalize(query)) &&
      (filter === 'all' || (filter === 'enabled' ? a.enabled : !a.enabled))
  )
  return (
    <div className='space-y-6'>
      <PageHeader
        title='管理台账号'
        description='管理台账号独立于 Baoluo 业务成员。'
        refresh={() => void admins.load()}
        busy={admins.busy}
      />
      {admins.error && <Message error>{admins.error}</Message>}
      <Card>
        <CardHeader>
          <CardTitle>管理台账号</CardTitle>
          <CardDescription>查看账号状态和侧栏可见菜单。</CardDescription>
        </CardHeader>
        <CardContent className='space-y-4'>
          <div className='flex flex-wrap gap-2'>
            <SearchField
              value={query}
              change={setQuery}
              placeholder='搜索账号'
            />
            <Select value={filter} onValueChange={setFilter}>
              <SelectTrigger aria-label='账号状态'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='all'>全部状态</SelectItem>
                <SelectItem value='enabled'>启用</SelectItem>
                <SelectItem value='disabled'>停用</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>账号</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>可见菜单</TableHead>
                <TableHead>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((a) => (
                <TableRow key={a.username}>
                  <TableCell className='font-medium'>{a.username}</TableCell>
                  <TableCell>{status(a.enabled)}</TableCell>
                  <TableCell>
                    {a.visibleMenus == null
                      ? '全部菜单'
                      : `${a.visibleMenus.length} 项`}
                  </TableCell>
                  <TableCell>
                    <Detail title={a.username} description='管理台账号详情'>
                      <Fields
                        entries={[
                          ['账号', a.username],
                          ['状态', status(a.enabled)],
                          [
                            '可见菜单',
                            a.visibleMenus == null
                              ? '全部菜单（含日后新增）'
                              : a.visibleMenus
                                  .map((k) => labels.get(k) ?? k)
                                  .join('、') || '无',
                          ],
                        ]}
                      />
                      <p className='text-xs text-muted-foreground'>
                        菜单设置控制侧栏显示。
                      </p>
                    </Detail>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {admins.busy && !admins.data ? (
            <Message>正在读取管理员…</Message>
          ) : !rows.length && !admins.error ? (
            <Message>
              {query || filter !== 'all' ? '没有匹配的账号' : '暂无管理员账号'}
            </Message>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}
export function PlatformPage({ path }: { path: string }) {
  switch (path.split('?')[0]) {
    case '/baoluo/models':
      return <ModelPage />
    case '/baoluo/settings':
      return <SettingsPage />
    case '/admins':
      return <AdminPage />
    default:
      return null
  }
}
