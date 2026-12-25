import { useCallback, useEffect, useMemo, useState } from 'react'
import { go, setParams, useConsole, useParams } from '@/baoluo/core'
import {
  ArrowRight,
  ChevronRight,
  CircleAlert,
  Megaphone,
  RefreshCw,
  Server,
  UsersRound,
} from 'lucide-react'
import {
  Bar,
  BarChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PageHeader } from '@/components/page-header'
import { TenantStatusPage } from './ops'
import { summarizeTenantStatus } from './tenant-status'

type Edition = {
  date: string
  archived?: boolean
  items: {
    selected: boolean
    video: string | null
    poster: string | null
    decision?: unknown
  }[]
}

const number = (value: number) => value.toLocaleString('zh-CN')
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
  'tenant.restart': '重启租户后端',
  start: '启动项目',
  stop: '停止项目',
  restart: '重启项目',
}

function stamp(value: string | number) {
  const numeric =
    typeof value === 'number'
      ? value
      : /^\d+(\.\d+)?$/.test(value)
        ? Number(value)
        : null
  const date = new Date(
    numeric === null ? String(value) : numeric < 1e12 ? numeric * 1000 : numeric
  )
  return Number.isNaN(date.getTime()) ? 0 : date.getTime()
}

function relativeTime(time: number) {
  if (!time) return '时间未知'
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`
  if (minutes < 10080) return `${Math.floor(minutes / 1440)} 天前`
  return new Date(time).toLocaleDateString('zh-CN')
}

export function HomePage() {
  const {
    roles,
    gateway,
    usage,
    projects,
    operations,
    audit,
    errors,
    refresh,
    can,
  } = useConsole()
  const params = useParams()
  const requestedView = params.get('view') || ''
  const canStatus = can('/baoluo/status')
  const view = ['tasks', 'activity'].includes(requestedView)
    ? requestedView
    : requestedView === 'status' && canStatus
      ? 'status'
      : 'overview'
  const tenantSummary = summarizeTenantStatus(gateway?.tenants, roles?.users)
  const [reviewCount, setReviewCount] = useState<number | null>(null)
  const [reviewError, setReviewError] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const loadReviews = useCallback(
    async (signal?: AbortSignal) => {
      if (!can('/baoluo/announcements')) return
      try {
        const response = await fetch('/api/announcements', {
          credentials: 'same-origin',
          signal,
        })
        if (!response.ok) throw new Error('公告读取失败')
        const data = (await response.json()) as { versions: Edition[] }
        if (!Array.isArray(data.versions)) throw new Error('公告数据不可用')
        setReviewCount(
          data.versions
            .filter((doc) => !doc.archived)
            .reduce(
              (total, doc) =>
                total +
                doc.items.filter(
                  (item) =>
                    item.selected && item.video && item.poster && !item.decision
                ).length,
              0
            )
        )
        setReviewError(false)
      } catch {
        if (signal?.aborted) return
        setReviewCount(null)
        setReviewError(true)
      }
    },
    [can]
  )
  useEffect(() => {
    const controller = new AbortController()
    const kickoff = setTimeout(() => void loadReviews(controller.signal), 0)
    return () => {
      clearTimeout(kickoff)
      controller.abort()
    }
  }, [loadReviews])
  async function reload() {
    setRefreshing(true)
    try {
      await Promise.all([refresh(), loadReviews()])
    } finally {
      setRefreshing(false)
    }
  }

  const report = can('/baoluo/usage') ? usage?.report : null
  const days = useMemo(() => {
    if (!report) return []
    const end = new Date(report.generatedAt + 8 * 3600000)
    const daily = new Map<string, number>()
    for (const tenant of report.tenants)
      for (const day of tenant.days) {
        daily.set(day.date, (daily.get(day.date) || 0) + day.image2Images)
      }
    return Array.from({ length: 7 }, (_, index) => {
      const date = new Date(end.getTime() - (6 - index) * 86400000)
        .toISOString()
        .slice(0, 10)
      const shanghaiDay = (time: number) =>
        new Date(time + 8 * 3600000).toISOString().slice(0, 10)
      const covered =
        (!report.since || date >= shanghaiDay(report.since)) &&
        (!report.until || date <= shanghaiDay(report.until))
      return {
        date,
        label: `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`,
        count: covered ? daily.get(date) || 0 : null,
      }
    })
  }, [report])
  const fullPeriod =
    days.length === 7 && days.every((day) => day.count !== null)
  const active = useMemo(() => {
    if (!report || !fullPeriod) return null
    const dates = new Set(days.map((day) => day.date))
    return new Set(
      report.tenants
        .filter((tenant) =>
          tenant.days.some((day) => dates.has(day.date) && day.active)
        )
        .map((tenant) => tenant.user)
    ).size
  }, [report, days, fullPeriod])
  const stale =
    can('/baoluo/users') && roles
      ? roles.users.filter((user) => user.stale)
      : null
  const faults =
    can('/projects') && !errors.projects
      ? projects.filter(
          (project) =>
            project.host_online &&
            ['conflict', 'crashlooped'].includes(project.status)
        )
      : null
  const pending =
    (stale?.length || 0) + (faults?.length || 0) + (reviewCount || 0)
  const pendingKnown = stale !== null || faults !== null || reviewCount !== null
  const running =
    can('/projects') && !errors.projects
      ? projects.filter(
          (project) => project.host_online && project.status === 'running'
        ).length
      : null
  const taskItems = [
    ...(stale?.length
      ? [
          {
            title: '成员配置待生效',
            detail: '需重启后端',
            count: stale.length,
            path: '/baoluo/users?stale=1',
            Icon: UsersRound,
          },
        ]
      : []),
    ...(faults?.length
      ? [
          {
            title: '故障项目',
            detail: faults
              .map((project) => project.name_zh || project.name)
              .join('、'),
            count: faults.length,
            path: '/projects',
            Icon: Server,
          },
        ]
      : []),
    ...(reviewCount
      ? [
          {
            title: '公告待审核',
            detail: '',
            count: reviewCount,
            path: '/baoluo/announcements?tab=review',
            Icon: Megaphone,
          },
        ]
      : []),
  ]
  const activity = useMemo(
    () =>
      [
        ...(can('/baoluo/audit')
          ? audit.map((row) => ({
              time: stamp(row.ts),
              actor: row.actor,
              action: actionNames[row.action] || row.action,
              target: row.target,
              result: '已记录',
            }))
          : []),
        ...(can('/projects')
          ? operations.map((row) => ({
              time: stamp(row.ts),
              actor: row.username,
              action: actionNames[row.action] || row.action,
              target: row.project_id,
              result: row.ok ? '成功' : '失败',
            }))
          : []),
      ].sort((a, b) => b.time - a.time),
    [audit, operations, can]
  )
  const stats = [
    {
      label: '活跃成员',
      value: active,
      path: '/baoluo/usage?usageRange=7&usageView=activity',
    },
    {
      label: '成功出图',
      value: fullPeriod
        ? days.reduce((sum, day) => sum + (day.count || 0), 0)
        : null,
      path: '/baoluo/usage?usageRange=7&usageView=output',
    },
    {
      label: '运行项目',
      value: running,
      path: '/projects',
    },
    {
      label: '待处理',
      value: pendingKnown ? pending : null,
      path: '/overview?view=tasks',
    },
  ]
  const weekTotal = fullPeriod
    ? days.reduce((sum, day) => sum + (day.count || 0), 0)
    : null

  const renderActivity = (limit: number) =>
    activity.length ? (
      <div className='divide-y divide-border'>
        {activity.slice(0, limit).map((row, index) => (
          <div
            className='flex items-center justify-between gap-3 py-2'
            key={`${row.time}-${index}`}
          >
            <div className='min-w-0'>
              <p className='truncate text-sm font-medium'>
                {row.action}
                {row.target ? ` · ${row.target}` : ''}
              </p>
              <p className='truncate text-xs text-muted-foreground'>
                {row.actor || '系统'}
              </p>
            </div>
            <div className='shrink-0 text-right text-xs text-muted-foreground'>
              <div>{relativeTime(row.time)}</div>
              {row.result === '失败' && (
                <span className='text-destructive'>失败</span>
              )}
            </div>
          </div>
        ))}
      </div>
    ) : (
      <p className='py-4 text-sm text-muted-foreground'>
        {errors.audit || errors.operations
          ? '部分操作记录暂时无法读取'
          : '暂无近期动态'}
      </p>
    )

  return (
    <div className='space-y-4'>
      <PageHeader
        title='工作台'
        actions={
          <Button
            size='sm'
            variant='outline'
            onClick={() => void reload()}
            disabled={refreshing}
          >
            <RefreshCw className={refreshing ? 'animate-spin' : ''} />
            刷新
          </Button>
        }
      />
      <Tabs
        value={view}
        onValueChange={(next) => setParams({ view: next })}
        className='space-y-4'
      >
        <div className='w-full overflow-x-auto pb-2'>
          <TabsList>
            <TabsTrigger value='overview'>概览</TabsTrigger>
            {canStatus && (
              <TabsTrigger value='status'>
                租户状态
                {tenantSummary.abnormal > 0 && (
                  <span className='rounded-full bg-primary/15 px-1.5 text-[11px] font-semibold text-primary'>
                    {tenantSummary.abnormal}
                  </span>
                )}
              </TabsTrigger>
            )}
            <TabsTrigger value='tasks'>待办</TabsTrigger>
            <TabsTrigger value='activity'>动态</TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value='overview' className='space-y-4'>
          <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-4'>
            {stats.map(({ label, value, path }) => (
              <Card key={label} className='relative gap-2 py-4'>
                <CardHeader className='space-y-0 pb-0'>
                  <CardTitle className='text-sm font-medium text-muted-foreground'>
                    {label}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className='text-[32px] leading-9 font-semibold tabular-nums text-foreground'>
                    {value === null ? '—' : number(value)}
                  </div>
                </CardContent>
                {(path.startsWith('/overview') || can(path)) && (
                  <button
                    className='absolute inset-0 rounded-xl hover:border-control-border focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring'
                    aria-label={`查看${label}`}
                    onClick={() => go(path)}
                  />
                )}
              </Card>
            ))}
          </div>
          <div className='grid grid-cols-1 gap-4 lg:grid-cols-12'>
            <Card className='gap-4 py-5 lg:col-span-7'>
              <CardHeader className='flex flex-row items-center justify-between space-y-0'>
                <CardTitle className='text-base font-semibold'>
                  每日成功出图
                </CardTitle>
                <div className='flex items-baseline gap-2'>
                  <span className='text-xs text-muted-foreground'>近 7 天</span>
                  {weekTotal !== null && (
                    <span className='text-lg font-semibold tabular-nums'>
                      {number(weekTotal)}
                    </span>
                  )}
                </div>
              </CardHeader>
              <CardContent className='px-4 pb-4'>
                {report ? (
                  <ResponsiveContainer width='100%' height={300}>
                    <BarChart data={days} accessibilityLayer>
                      <XAxis
                        dataKey='label'
                        stroke='var(--muted-foreground)'
                        fontSize={12}
                        tickLine={false}
                        axisLine={false}
                      />
                      <YAxis
                        stroke='var(--muted-foreground)'
                        fontSize={12}
                        tickLine={false}
                        axisLine={false}
                        allowDecimals={false}
                      />
                      <Tooltip
                        formatter={(value) => [value, '成功图片']}
                        labelFormatter={(label) => `日期 ${label}`}
                      />
                      <Bar
                        dataKey='count'
                        fill='currentColor'
                        className='fill-primary'
                        radius={[4, 4, 0, 0]}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <div className='flex h-[300px] items-center justify-center text-sm text-muted-foreground'>
                    使用统计暂不可用
                  </div>
                )}
              </CardContent>
            </Card>
            <Card className='gap-3 py-5 lg:col-span-5'>
              <CardHeader className='flex flex-row items-center justify-between space-y-0'>
                <CardTitle className='text-base font-semibold'>
                  待办与近期动态
                </CardTitle>
                <Button
                  variant='ghost'
                  size='sm'
                  onClick={() => setParams({ view: 'tasks' })}
                >
                  全部
                </Button>
              </CardHeader>
              <CardContent className='space-y-3'>
                {taskItems.length ? (
                  <div className='divide-y divide-border'>
                    {taskItems.slice(0, 3).map(({ title, count, path }) => (
                      <button
                        key={title}
                        type='button'
                        className='flex w-full items-center justify-between gap-3 py-2 text-left hover:bg-accent'
                        onClick={() => go(path)}
                      >
                        <span className='text-sm'>{title}</span>
                        <span className='flex items-center gap-2'>
                          <span className='font-semibold tabular-nums'>
                            {count}
                          </span>
                          <ChevronRight className='size-4 text-muted-foreground' />
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className='py-2 text-sm text-muted-foreground'>
                    当前没有待处理事项
                  </p>
                )}
                <div className='border-t border-border pt-3'>
                  <div className='mb-1 flex items-center justify-between'>
                    <div className='text-sm font-medium'>近期动态</div>
                    <Button
                      variant='ghost'
                      size='sm'
                      onClick={() => setParams({ view: 'activity' })}
                    >
                      查看动态
                    </Button>
                  </div>
                  {renderActivity(5)}
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>
        {canStatus && (
          <TabsContent value='status'>
            <TenantStatusPage embedded />
          </TabsContent>
        )}
        <TabsContent value='tasks'>
          <Card>
            <CardHeader>
              <CardTitle>待办事项</CardTitle>
            </CardHeader>
            <CardContent className='divide-y divide-border'>
              {taskItems.map(({ title, detail, count, path }) => (
                <div
                  key={title}
                  className='flex items-center gap-4 py-3'
                >
                  <div className='min-w-0 flex-1'>
                    <p className='text-sm font-medium'>
                      {title} · {count}
                    </p>
                    {detail ? (
                      <p className='mt-1 text-sm text-muted-foreground'>
                        {detail}
                      </p>
                    ) : null}
                  </div>
                  <Button variant='outline' size='sm' onClick={() => go(path)}>
                    处理 <ArrowRight />
                  </Button>
                </div>
              ))}
              {(reviewError || errors.roles || errors.projects) && (
                <p className='flex items-center gap-2 text-sm text-muted-foreground'>
                  <CircleAlert className='size-4' />
                  部分事项暂时无法读取
                </p>
              )}
              {!taskItems.length &&
                pendingKnown &&
                !reviewError &&
                !errors.roles &&
                !errors.projects && (
                  <p className='py-8 text-sm text-muted-foreground'>
                    当前没有待处理事项
                  </p>
                )}
              {!pendingKnown && (
                <p className='py-8 text-sm text-muted-foreground'>
                  暂无可用的待办数据
                </p>
              )}
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value='activity'>
          <Card>
            <CardHeader>
              <CardTitle>近期动态</CardTitle>
            </CardHeader>
            <CardContent className='space-y-4'>
              {renderActivity(30)}
              {can('/baoluo/audit') && (
                <Button
                  variant='outline'
                  size='sm'
                  onClick={() => go('/baoluo/audit')}
                >
                  查看操作记录 <ArrowRight />
                </Button>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  )
}
