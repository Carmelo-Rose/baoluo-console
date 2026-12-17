import { useState } from 'react'
import {
  backToList,
  openMember,
  setParams,
  useConsole,
  useParams,
} from '@/baoluo/core'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleMinus,
  KeyRound,
  MoreHorizontal,
  RotateCw,
  Search,
  Shield,
  UserRound,
  UsersRound,
  Upload,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import type { Member } from '../../../frontend/src/types'
import { MemberActionDialog, type ActionRequest } from './members-actions'
import { MemberPermissions } from './members-permissions'
import { MemberUsage } from './usage'

type Status = 'online' | 'stale' | 'offline'
function statusOf(member: Member): Status {
  return !member.running ? 'offline' : member.stale ? 'stale' : 'online'
}
function StatusBadge({ member }: { member: Member }) {
  const status = statusOf(member)
  const Icon =
    status === 'stale'
      ? CircleAlert
      : status === 'online'
        ? CircleCheck
        : CircleMinus
  return (
    <Badge
      variant='outline'
      className={
        status === 'stale'
          ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400'
          : status === 'online'
            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
            : 'text-muted-foreground'
      }
    >
      <Icon />
      {status === 'stale' ? '待重启' : status === 'online' ? '在线' : '离线'}
    </Badge>
  )
}
function MemberAvatar({
  member,
  large = false,
}: {
  member: Member
  large?: boolean
}) {
  return (
    <div
      className={`flex shrink-0 items-center justify-center rounded-full border border-primary/10 bg-primary/10 font-semibold text-primary ${large ? 'size-16 text-2xl' : 'size-9 text-sm'}`}
    >
      {(member.displayName || member.name).slice(0, 1).toUpperCase()}
    </div>
  )
}
function updateParams(changes: Record<string, string>) {
  setParams(changes)
}
function RolePicker({
  value,
  roles,
  onChange,
  label,
}: {
  value: string
  roles: string[]
  onChange: (value: string) => void
  label: string
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== value) onChange(next)
      }}
    >
      <SelectTrigger className='h-8 min-w-32' aria-label={label}>
        <SelectValue placeholder='选择角色' />
      </SelectTrigger>
      <SelectContent>
        {roles.map((role) => (
          <SelectItem key={role} value={role}>
            {role}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
const PAGE_SIZE = 20
export function MembersPage() {
  const { roles, gateway, errors, refresh, can } = useConsole()
  const params = useParams()
  const [selected, setSelected] = useState<string[]>([])
  const [request, setRequest] = useState<ActionRequest | null>(null)
  const query = params.get('q') || ''
  const roleFilter = params.get('role') || ''
  const status =
    params.get('stale') === '1' ? 'stale' : params.get('status') || ''
  const page = Math.max(1, Number(params.get('page')) || 1)
  const users = roles?.users ?? []
  const stale = users.filter((user) => statusOf(user) === 'stale')
  const online = users.filter((user) => user.running)
  const filtered = users
    .filter((user) => {
      const term = query.trim().toLocaleLowerCase()
      return (
        (!term ||
          [user.name, user.displayName || ''].some((text) =>
            text.toLocaleLowerCase().includes(term)
          )) &&
        (!roleFilter || user.role === roleFilter) &&
        (!status ||
          (status === 'online' ? user.running : statusOf(user) === status))
      )
    })
    .sort((a, b) => a.name.localeCompare(b.name))
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const visible = filtered.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE
  )
  const selectedVisible = visible.filter((user) =>
    selected.includes(user.name)
  ).length
  function changeFilter(changes: Record<string, string>) {
    setSelected([])
    updateParams({ ...changes, page: '' })
  }
  function action(
    kind: ActionRequest['kind'],
    names: string[],
    value?: string
  ) {
    setRequest({ kind, names, ...(value ? { value } : {}) })
  }
  function toggle(name: string, checked: boolean) {
    setSelected((previous) =>
      checked
        ? [...new Set([...previous, name])]
        : previous.filter((item) => item !== name)
    )
  }
  function selectPage(checked: boolean) {
    const names = visible.map((user) => user.name)
    setSelected((previous) =>
      checked
        ? [...new Set([...previous, ...names])]
        : previous.filter((name) => !names.includes(name))
    )
  }
  function clearFilters() {
    changeFilter({ q: '', role: '', status: '', stale: '' })
  }
  return (
    <div className='flex flex-col gap-5'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h1 className='text-2xl font-bold tracking-tight'>成员管理</h1>
          <p className='mt-1 text-sm text-muted-foreground'>
            管理成员账号与角色，查看权限、使用情况和运行状态。
          </p>
        </div>
        <Button disabled={!roles} onClick={() => action('import', [])}>
          <Upload />
          导入成员
        </Button>
      </div>
      {errors.roles && (
        <div
          role='alert'
          className='rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive'
        >
          {errors.roles}{' '}
          <Button variant='link' size='sm' onClick={refresh}>
            重试
          </Button>
        </div>
      )}
      {!roles ? (
        <Card>
          <CardContent className='py-8 text-sm text-muted-foreground'>
            {errors.roles ? '成员数据暂不可用。' : '正在加载成员…'}
          </CardContent>
        </Card>
      ) : (
        <>
          <div className='grid gap-3 sm:grid-cols-3'>
            {[
              {
                title: '全部成员',
                count: users.length,
                icon: UsersRound,
                filter: '',
              },
              {
                title: '在线后端',
                count: online.length,
                icon: CircleCheck,
                filter: 'online',
              },
              {
                title: '待重启',
                count: stale.length,
                icon: RotateCw,
                filter: 'stale',
              },
            ].map(({ title, count, icon: Icon, filter }) => (
              <button
                key={title}
                type='button'
                className={`rounded-xl border bg-card p-4 text-start shadow-xs transition-colors hover:bg-muted/50 ${status === filter && filter ? 'border-primary/50' : ''}`}
                onClick={() =>
                  changeFilter({
                    status: filter === 'stale' ? '' : filter,
                    stale: filter === 'stale' ? '1' : '',
                  })
                }
              >
                <div className='flex items-center justify-between gap-2'>
                  <span className='text-sm font-medium text-muted-foreground'>
                    {title}
                  </span>
                  <Icon
                    className={`size-4 ${filter === 'stale' && count ? 'text-amber-600' : 'text-muted-foreground'}`}
                  />
                </div>
                <div className='mt-2 text-2xl font-semibold tabular-nums'>
                  {count}
                </div>
              </button>
            ))}
          </div>
          {stale.length > 0 && (
            <div className='flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm'>
              <CircleAlert className='size-4 text-amber-600' />
              <span className='flex-1'>
                {stale.length} 位在线成员的配置待生效，重启后端后应用最新配置。
              </span>
              <Button
                variant='outline'
                size='sm'
                onClick={() => changeFilter({ status: '', stale: '1' })}
              >
                查看待重启
              </Button>
            </div>
          )}
          <Card className='gap-0'>
            <CardHeader>
              <CardTitle>成员列表</CardTitle>
              <CardDescription>共 {users.length} 位成员</CardDescription>
            </CardHeader>
            <CardContent className='space-y-4'>
              <div className='flex flex-wrap items-center gap-2'>
                <div className='relative min-w-48 flex-1 sm:max-w-xs'>
                  <Search className='absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground' />
                  <Input
                    className='ps-9'
                    aria-label='搜索成员'
                    placeholder='搜索姓名或登录名'
                    value={query}
                    onChange={(event) =>
                      changeFilter({ q: event.target.value })
                    }
                  />
                </div>
                <Select
                  value={roleFilter || 'all'}
                  onValueChange={(value) =>
                    changeFilter({ role: value === 'all' ? '' : value })
                  }
                >
                  <SelectTrigger className='w-36' aria-label='按角色筛选'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='all'>全部角色</SelectItem>
                    {roles.roles.map((role) => (
                      <SelectItem key={role.name} value={role.name}>
                        {role.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={status || 'all'}
                  onValueChange={(value) =>
                    changeFilter({
                      status: value === 'all' || value === 'stale' ? '' : value,
                      stale: value === 'stale' ? '1' : '',
                    })
                  }
                >
                  <SelectTrigger className='w-36' aria-label='按状态筛选'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='all'>全部状态</SelectItem>
                    <SelectItem value='online'>在线</SelectItem>
                    <SelectItem value='stale'>待重启</SelectItem>
                    <SelectItem value='offline'>离线</SelectItem>
                  </SelectContent>
                </Select>
                {(query || roleFilter || status) && (
                  <Button variant='ghost' size='sm' onClick={clearFilters}>
                    清除筛选
                  </Button>
                )}
              </div>
              {selected.length > 0 && (
                <div className='flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 p-2'>
                  <span className='me-2 text-sm'>
                    已选 {selected.length} 人
                  </span>
                  <Button
                    variant='outline'
                    size='sm'
                    onClick={() => action('links', selected)}
                  >
                    <KeyRound />
                    登录链接
                  </Button>
                  <Select
                    onValueChange={(value) => action('role', selected, value)}
                  >
                    <SelectTrigger
                      className='h-8 w-36'
                      aria-label='批量修改角色'
                    >
                      <SelectValue placeholder='批量修改角色' />
                    </SelectTrigger>
                    <SelectContent>
                      {roles.roles.map((role) => (
                        <SelectItem key={role.name} value={role.name}>
                          {role.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    variant='ghost'
                    size='sm'
                    onClick={() => setSelected([])}
                  >
                    取消选择
                  </Button>
                </div>
              )}
              <div className='overflow-x-auto rounded-lg border'>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className='w-10'>
                        <Checkbox
                          aria-label='选择本页全部成员'
                          checked={
                            visible.length > 0 &&
                            selectedVisible === visible.length
                              ? true
                              : selectedVisible > 0
                                ? 'indeterminate'
                                : false
                          }
                          onCheckedChange={(value) =>
                            selectPage(value === true)
                          }
                        />
                      </TableHead>
                      <TableHead className='min-w-48'>成员</TableHead>
                      <TableHead className='min-w-36'>角色</TableHead>
                      <TableHead className='min-w-24'>状态</TableHead>
                      <TableHead className='w-16 text-end'>操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visible.map((user) => (
                      <TableRow
                        key={user.name}
                        data-state={
                          selected.includes(user.name) ? 'selected' : undefined
                        }
                      >
                        <TableCell>
                          <Checkbox
                            aria-label={'选择 ' + user.name}
                            checked={selected.includes(user.name)}
                            onCheckedChange={(value) =>
                              toggle(user.name, value === true)
                            }
                          />
                        </TableCell>
                        <TableCell>
                          <button
                            type='button'
                            className='flex items-center gap-3 text-start hover:underline'
                            onClick={() =>
                              openMember(
                                user.name,
                                status === 'stale' && can('/baoluo/status')
                                  ? 'runtime'
                                  : 'basic'
                              )
                            }
                          >
                            <MemberAvatar member={user} />
                            <span>
                              <span className='block font-medium'>
                                {user.displayName || user.name}
                              </span>
                              <span className='block text-xs text-muted-foreground'>
                                {user.name}
                              </span>
                            </span>
                          </button>
                        </TableCell>
                        <TableCell>
                          <div className='flex items-center gap-1.5'>
                            <RolePicker
                              value={user.role}
                              roles={roles.roles.map((role) => role.name)}
                              label={user.name + ' 的角色'}
                              onChange={(value) => {
                                if (value !== user.role)
                                  action('role', [user.name], value)
                              }}
                            />
                            {!user.explicit && (
                              <span className='text-xs text-muted-foreground'>
                                默认
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <button
                            type='button'
                            onClick={() => openMember(user.name, 'runtime')}
                            aria-label={'查看 ' + user.name + ' 的运行状态'}
                          >
                            <StatusBadge member={user} />
                          </button>
                        </TableCell>
                        <TableCell className='text-end'>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant='ghost'
                                size='icon'
                                aria-label={user.name + ' 的更多操作'}
                              >
                                <MoreHorizontal />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align='end'>
                              <DropdownMenuItem
                                onClick={() =>
                                  openMember(
                                    user.name,
                                    status === 'stale' && can('/baoluo/status')
                                      ? 'runtime'
                                      : 'basic'
                                  )
                                }
                              >
                                查看档案
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => action('links', [user.name])}
                              >
                                生成登录链接
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => action('rename', [user.name])}
                              >
                                修改姓名
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() =>
                                  action(
                                    user.hasPassword ? 'reset' : 'password',
                                    [user.name]
                                  )
                                }
                              >
                                {user.hasPassword ? '重置密码' : '设置密码'}
                              </DropdownMenuItem>
                              {user.running && (
                                <DropdownMenuItem
                                  onClick={() => action('restart', [user.name])}
                                >
                                  重启后端
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                className='text-destructive'
                                onClick={() => action('delete', [user.name])}
                              >
                                删除成员
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    ))}
                    {!visible.length && (
                      <TableRow>
                        <TableCell
                          colSpan={5}
                          className='h-28 text-center text-muted-foreground'
                        >
                          没有符合条件的成员
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
              <div className='flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground'>
                <span>
                  显示 {filtered.length ? (currentPage - 1) * PAGE_SIZE + 1 : 0}
                  –{Math.min(currentPage * PAGE_SIZE, filtered.length)} /{' '}
                  {filtered.length} 人
                </span>
                <div className='flex items-center gap-2'>
                  <Button
                    size='icon'
                    variant='outline'
                    disabled={currentPage <= 1}
                    aria-label='上一页'
                    onClick={() =>
                      updateParams({ page: String(currentPage - 1) })
                    }
                  >
                    <ChevronLeft />
                  </Button>
                  <span>
                    {currentPage} / {totalPages}
                  </span>
                  <Button
                    size='icon'
                    variant='outline'
                    disabled={currentPage >= totalPages}
                    aria-label='下一页'
                    onClick={() =>
                      updateParams({ page: String(currentPage + 1) })
                    }
                  >
                    <ChevronRight />
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>
          {gateway === null && errors.gateway && (
            <p className='text-sm text-muted-foreground'>
              网关状态暂不可用，列表状态来自成员记录。
            </p>
          )}
        </>
      )}
      {request && (
        <MemberActionDialog
          key={request.kind + request.names.join(',') + (request.value || '')}
          request={request}
          onClose={() => {
            setRequest(null)
            setSelected([])
          }}
        />
      )}
    </div>
  )
}

function DetailField({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className='space-y-1'>
      <div className='text-sm text-muted-foreground'>{label}</div>
      <div className='text-sm font-medium'>{children}</div>
    </div>
  )
}
export function MemberPage({ user }: { user: string }) {
  const { roles, gateway, errors, refresh, can } = useConsole()
  const params = useParams()
  const [request, setRequest] = useState<ActionRequest | null>(null)
  const member = roles?.users.find((item) => item.name === user)
  const tenant = gateway?.tenants.find((item) => item.user === user)
  const role = roles?.roles.find((item) => item.name === member?.role)
  const from = params.get('from') || ''
  const backLabel = from.startsWith('/baoluo/usage')
    ? '返回使用分析'
    : from.startsWith('/baoluo/roles')
      ? '返回角色与权限'
      : from.startsWith('/overview')
        ? '返回工作台'
        : from.startsWith('/baoluo/status')
          ? '返回租户状态'
          : '返回成员列表'
  const requestedTab = params.get('tab') || 'basic'
  const allowed = {
    basic: true,
    usage: can('/baoluo/usage'),
    permissions: can('/baoluo/roles'),
    runtime: can('/baoluo/status'),
  }
  const tab =
    Object.hasOwn(allowed, requestedTab) &&
    allowed[requestedTab as keyof typeof allowed]
      ? requestedTab
      : 'basic'
  function action(kind: ActionRequest['kind'], value?: string) {
    if (member)
      setRequest({ kind, names: [member.name], ...(value ? { value } : {}) })
  }
  if (!roles || !member)
    return (
      <div className='space-y-4'>
        <Button variant='outline' onClick={backToList}>
          <ArrowLeft />
          {backLabel}
        </Button>
        <Card>
          <CardContent className='py-8 text-sm text-muted-foreground'>
            {!roles ? errors.roles || '正在加载成员…' : '未找到该成员。'}
          </CardContent>
        </Card>
        {errors.roles && (
          <Button variant='outline' onClick={refresh}>
            重试
          </Button>
        )}
      </div>
    )
  return (
    <div className='flex flex-col gap-5'>
      <div>
        <Button
          variant='ghost'
          size='sm'
          className='-ms-2 mb-3'
          onClick={backToList}
        >
          <ArrowLeft />
          {backLabel}
        </Button>
        <div className='flex flex-wrap items-center gap-4'>
          <MemberAvatar member={member} large />
          <div className='min-w-0 flex-1'>
            <div className='flex flex-wrap items-center gap-2'>
              <h1 className='text-2xl font-bold tracking-tight'>
                {member.displayName || member.name}
              </h1>
              <StatusBadge member={member} />
            </div>
            <p className='mt-1 text-sm text-muted-foreground'>
              {member.name} · 成员档案
            </p>
          </div>
          <Button variant='outline' onClick={() => action('links')}>
            <KeyRound />
            生成登录链接
          </Button>
        </div>
      </div>
      <Tabs value={tab} onValueChange={(value) => setParams({ tab: value })}>
        <TabsList className='mb-3 flex h-auto max-w-full flex-wrap'>
          <TabsTrigger value='basic'>
            <UserRound />
            基本信息
          </TabsTrigger>
          {allowed.usage && <TabsTrigger value='usage'>使用统计</TabsTrigger>}
          {allowed.permissions && (
            <TabsTrigger value='permissions'>
              <Shield />
              权限与授权
            </TabsTrigger>
          )}
          {allowed.runtime && (
            <TabsTrigger value='runtime'>
              <RotateCw />
              运行状态
            </TabsTrigger>
          )}
        </TabsList>
        <TabsContent value='basic' className='space-y-4'>
          <Card>
            <CardHeader>
              <CardTitle>账号信息</CardTitle>
              <CardDescription>成员的登录信息与角色设置。</CardDescription>
            </CardHeader>
            <CardContent className='space-y-5'>
              <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
                <DetailField label='显示姓名'>
                  {member.displayName || '未设置'}
                </DetailField>
                <DetailField label='登录名'>{member.name}</DetailField>
                <DetailField label='密码状态'>
                  {member.hasPassword ? '已设置' : '未设置'}
                </DetailField>
              </div>
              <div className='flex flex-wrap gap-2 border-t pt-4'>
                <Button
                  variant='outline'
                  size='sm'
                  onClick={() => action('rename')}
                >
                  修改姓名
                </Button>
                <Button
                  variant='outline'
                  size='sm'
                  onClick={() =>
                    action(member.hasPassword ? 'reset' : 'password')
                  }
                >
                  {member.hasPassword ? '重置密码' : '设置密码'}
                </Button>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>角色</CardTitle>
              <CardDescription>
                角色决定功能权限与配额，在线成员重启后端后生效。
              </CardDescription>
            </CardHeader>
            <CardContent className='flex flex-wrap items-center gap-3'>
              <RolePicker
                value={member.role}
                roles={roles.roles.map((item) => item.name)}
                label='成员角色'
                onChange={(value) => action('role', value)}
              />
              {!member.explicit && <Badge variant='secondary'>默认角色</Badge>}
              {role?.isAdmin && <Badge variant='outline'>业务管理员</Badge>}
              {allowed.permissions && (
                <Button
                  variant='link'
                  size='sm'
                  onClick={() => setParams({ tab: 'permissions' })}
                >
                  查看权限
                </Button>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>删除成员</CardTitle>
              <CardDescription>
                永久删除账号及个人工作区，操作不可恢复。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button
                variant='destructive'
                size='sm'
                onClick={() => action('delete')}
              >
                删除成员
              </Button>
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value='usage'>
          <MemberUsage user={user} />
        </TabsContent>
        <TabsContent value='permissions'>
          <MemberPermissions key={user} user={user} role={role} data={roles} />
        </TabsContent>
        <TabsContent value='runtime' className='space-y-4'>
          <Card>
            <CardHeader>
              <CardTitle>后端运行状态</CardTitle>
              <CardDescription>
                查看当前成员后端与网关连接信息。
              </CardDescription>
            </CardHeader>
            <CardContent className='space-y-4'>
              <StatusBadge member={member} />
              {member.stale && member.running && (
                <div className='rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm'>
                  配置待生效。重启后端后应用最新角色与权限。
                </div>
              )}
              {!gateway ? (
                <p className='text-sm text-muted-foreground'>
                  {errors.gateway || '网关状态暂不可用。'}
                </p>
              ) : !tenant ? (
                <p className='text-sm text-muted-foreground'>
                  网关当前没有此成员的后端进程记录。
                </p>
              ) : (
                <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
                  <DetailField label='网关状态'>
                    {!tenant.ready
                      ? '启动中'
                      : tenant.stale
                        ? '待重启'
                        : '就绪'}
                  </DetailField>
                  <DetailField label='运行角色'>
                    {tenant.role || '—'}
                  </DetailField>
                  <DetailField label='活动连接'>
                    {tenant.activeSockets}
                  </DetailField>
                  <DetailField label='空闲时长'>
                    {tenant.idleFor || '—'}
                  </DetailField>
                  <DetailField label='端口'>{tenant.port || '—'}</DetailField>
                  <DetailField label='进程 ID'>{tenant.pid || '—'}</DetailField>
                </div>
              )}
              <div className='flex flex-wrap gap-2 border-t pt-4'>
                <Button variant='outline' size='sm' onClick={refresh}>
                  刷新状态
                </Button>
                {member.running && (
                  <Button size='sm' onClick={() => action('restart')}>
                    <RotateCw />
                    重启后端
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
      {request && (
        <MemberActionDialog
          key={request.kind + (request.value || '')}
          request={request}
          onClose={() => setRequest(null)}
        />
      )}
    </div>
  )
}
