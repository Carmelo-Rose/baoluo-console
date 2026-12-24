import { useState } from 'react'
import {
  openMember,
  setParams,
  useConsole,
  useParams,
  useRoute,
} from '@/baoluo/core'
import {
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  KeyRound,
  MoreHorizontal,
  RotateCw,
  Search,
  UsersRound,
  Upload,
} from 'lucide-react'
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
import { PageHeader } from '@/components/page-header'
import type { Member } from '../../../frontend/src/types'
import { MemberActionDialog, type ActionRequest } from './members-actions'
import { MemberDrawer, MemberStatusTag } from './members-drawer'
import { displayRoleName } from './role-labels'

function statusOf(member: Member) {
  return !member.running ? 'offline' : member.stale ? 'stale' : 'online'
}
function MemberAvatar({ member }: { member: Member }) {
  return (
    <div className='flex size-9 shrink-0 items-center justify-center rounded-full border border-primary/10 bg-primary/10 text-sm font-semibold text-primary'>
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
            {displayRoleName(role)}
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
  const route = useRoute()
  const path = route.split('?')[0]
  const drawerUser = path.startsWith('/member/')
    ? (() => {
        try {
          return decodeURIComponent(path.slice(8))
        } catch {
          return ''
        }
      })()
    : ''
  const [selected, setSelected] = useState<string[]>([])
  const [request, setRequest] = useState<ActionRequest | null>(null)
  const users = roles?.users ?? []
  const stale = users.filter((user) => statusOf(user) === 'stale')
  const online = users.filter((user) => user.running)
  const listQuery = path.startsWith('/member/')
    ? new URLSearchParams((params.get('from') || '').split('?')[1] || '')
    : params
  const query = listQuery.get('q') || ''
  const roleFilter = listQuery.get('role') || ''
  const status =
    listQuery.get('stale') === '1' ? 'stale' : listQuery.get('status') || ''
  const page = Math.max(1, Number(listQuery.get('page')) || 1)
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
      <PageHeader
        title='成员管理'
        actions={
          <Button disabled={!roles} onClick={() => action('import', [])}>
            <Upload />
            导入成员
          </Button>
        }
      />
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
            <div className='flex flex-wrap items-center gap-3 rounded-lg border border-border bg-muted p-3 text-sm'>
              <CircleAlert className='size-4 text-warning' />
              <span className='flex-1'>
                {stale.length} 位配置待生效，重启后端后应用最新配置。
              </span>
              <Button
                variant='outline'
                size='sm'
                onClick={() => changeFilter({ status: '', stale: '1' })}
              >
                查看待重启
              </Button>
              <Button
                size='sm'
                onClick={() =>
                  action(
                    'restart',
                    stale.map((user) => user.name)
                  )
                }
              >
                全部重启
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
                        {displayRoleName(role.name)}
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
                          {displayRoleName(role.name)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    variant='outline'
                    size='sm'
                    onClick={() => action('restart', selected)}
                  >
                    <RotateCw />
                    重启所选
                  </Button>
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
                            <MemberStatusTag member={user} />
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
      {drawerUser ? <MemberDrawer key={drawerUser} user={drawerUser} /> : null}
    </div>
  )
}
