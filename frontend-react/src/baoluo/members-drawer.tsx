import { useState } from 'react'
import {
  api,
  backToList,
  go,
  openMember,
  setParams,
  useConsole,
  useParams,
} from '@/baoluo/core'
import { KeyRound, RotateCw, Shield, UserRound } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { StatusTag } from '@/components/status-tag'
import type { Member } from '../../../frontend/src/types'
import { MemberActionDialog, type ActionRequest } from './members-actions'
import { MemberPermissions } from './members-permissions'
import { displayRoleName } from './role-labels'
import { MemberUsage } from './usage'

type Status = 'online' | 'stale' | 'offline'

function memberStatusOf(member: Member): Status {
  return !member.running ? 'offline' : member.stale ? 'stale' : 'online'
}

export function MemberStatusTag({ member }: { member: Member }) {
  const status = memberStatusOf(member)
  return (
    <StatusTag
      tone={
        status === 'stale'
          ? 'warning'
          : status === 'online'
            ? 'success'
            : 'muted'
      }
    >
      {status === 'stale' ? '待重启' : status === 'online' ? '在线' : '离线'}
    </StatusTag>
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

async function write(path: string, body: unknown) {
  return api(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export function MemberDrawer({
  user,
  tab: tabProp,
  onClose,
  onTabChange,
  allowFullProfile = false,
}: {
  user: string
  tab?: string
  onClose?: () => void
  onTabChange?: (tab: string) => void
  allowFullProfile?: boolean
}) {
  const { roles, gateway, errors, refresh, can } = useConsole()
  const params = useParams()
  const member = roles?.users.find((item) => item.name === user)
  const tenant = gateway?.tenants.find((item) => item.user === user)
  const role = roles?.roles.find((item) => item.name === member?.role)
  const requestedTab = tabProp || params.get('tab') || 'basic'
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
  const [displayName, setDisplayName] = useState(member?.displayName || '')
  const [roleName, setRoleName] = useState(member?.role || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [leaveTarget, setLeaveTarget] = useState<'close' | 'profile'>('close')
  const [request, setRequest] = useState<ActionRequest | null>(null)
  const [seed, setSeed] = useState(
    member ? `${member.name}\0${member.displayName || ''}\0${member.role}` : ''
  )
  const nextSeed = member
    ? `${member.name}\0${member.displayName || ''}\0${member.role}`
    : ''
  if (member && seed !== nextSeed && !busy) {
    setSeed(nextSeed)
    setDisplayName(member.displayName || '')
    setRoleName(member.role)
    setError('')
  }

  const dirty =
    !!member &&
    (displayName.trim() !== (member.displayName || '') ||
      roleName !== member.role)

  function closeDrawer() {
    if (onClose) onClose()
    else backToList()
  }

  function requestClose() {
    if (busy) return
    if (dirty) {
      setLeaveTarget('close')
      setLeaveOpen(true)
      return
    }
    closeDrawer()
  }

  function requestFullProfile() {
    if (busy) return
    if (dirty) {
      setLeaveTarget('profile')
      setLeaveOpen(true)
      return
    }
    openMember(user, tab)
  }

  async function save() {
    if (!member || busy) return
    const nextName = displayName.trim()
    if (!nextName) {
      setError('姓名不能为空。')
      return
    }
    setBusy(true)
    setError('')
    try {
      const path = '/api/baoluo/users/' + encodeURIComponent(member.name)
      if (nextName !== (member.displayName || ''))
        await write(path, { displayName: nextName })
      if (roleName !== member.role) await write(path, { role: roleName })
      refresh()
      toast.success(
        roleName !== member.role && member.running
          ? '已保存，重启后端后生效'
          : '已保存'
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  function action(kind: ActionRequest['kind'], value?: string) {
    if (member)
      setRequest({ kind, names: [member.name], ...(value ? { value } : {}) })
  }

  return (
    <>
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open) requestClose()
        }}
      >
        <SheetContent
          side='right'
          className='flex w-full flex-col gap-0 p-0 sm:max-w-[560px]'
        >
          <SheetHeader className='border-b'>
            <SheetTitle>
              {member ? member.displayName || member.name : '成员档案'}
            </SheetTitle>
            <SheetDescription>
              {member ? member.name : '查看并编辑成员信息'}
            </SheetDescription>
          </SheetHeader>
          <div className='min-h-0 flex-1 overflow-y-auto p-4'>
            {!roles || !member ? (
              <p className='text-sm text-muted-foreground'>
                {!roles ? errors.roles || '正在加载成员…' : '未找到该成员。'}
              </p>
            ) : (
              <div className='space-y-4'>
                <div className='flex flex-wrap items-center gap-2'>
                  <MemberStatusTag member={member} />
                  <Button
                    variant='outline'
                    size='sm'
                    onClick={() => action('links')}
                  >
                    <KeyRound />
                    生成登录链接
                  </Button>
                  {allowFullProfile && (
                    <Button
                      variant='outline'
                      size='sm'
                      onClick={requestFullProfile}
                    >
                      打开完整档案
                    </Button>
                  )}
                </div>
                <Tabs
                  value={tab}
                  onValueChange={(value) =>
                    onTabChange ? onTabChange(value) : setParams({ tab: value })
                  }
                >
                  <TabsList className='mb-3 flex h-auto max-w-full flex-wrap'>
                    <TabsTrigger value='basic'>
                      <UserRound />
                      基本信息
                    </TabsTrigger>
                    {allowed.usage && (
                      <TabsTrigger value='usage'>使用统计</TabsTrigger>
                    )}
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
                    <div className='space-y-2'>
                      <Label htmlFor='member-display-name'>显示姓名</Label>
                      <Input
                        id='member-display-name'
                        value={displayName}
                        disabled={busy}
                        onChange={(event) => setDisplayName(event.target.value)}
                      />
                    </div>
                    <div className='space-y-2'>
                      <Label>角色</Label>
                      <Select
                        value={roleName}
                        disabled={busy}
                        onValueChange={setRoleName}
                      >
                        <SelectTrigger aria-label='成员角色'>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {roles.roles.map((item) => (
                            <SelectItem key={item.name} value={item.name}>
                              {displayRoleName(item.name)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {!member.explicit && (
                        <p className='text-xs text-muted-foreground'>
                          当前使用默认角色
                        </p>
                      )}
                      <Button
                        variant='outline'
                        size='sm'
                        onClick={() =>
                          go(
                            '/baoluo/roles?role=' +
                              encodeURIComponent(roleName || member.role)
                          )
                        }
                      >
                        管理角色
                      </Button>
                    </div>
                    <div className='grid gap-4 sm:grid-cols-2'>
                      <DetailField label='登录名'>{member.name}</DetailField>
                      <DetailField label='密码状态'>
                        {member.hasPassword ? '已设置' : '未设置'}
                      </DetailField>
                    </div>
                    <div className='flex flex-wrap gap-2 border-t pt-4'>
                      <Button
                        variant='outline'
                        size='sm'
                        onClick={() =>
                          action(member.hasPassword ? 'reset' : 'password')
                        }
                      >
                        {member.hasPassword ? '重置密码' : '设置密码'}
                      </Button>
                      {member.running && (
                        <Button
                          variant='outline'
                          size='sm'
                          onClick={() => action('restart')}
                        >
                          重启后端
                        </Button>
                      )}
                      <Button
                        variant='destructiveOutline'
                        size='sm'
                        onClick={() => action('delete')}
                      >
                        删除成员
                      </Button>
                    </div>
                    {error && (
                      <p role='alert' className='text-sm text-destructive'>
                        {error}
                      </p>
                    )}
                  </TabsContent>
                  <TabsContent value='usage'>
                    <MemberUsage user={user} />
                  </TabsContent>
                  <TabsContent value='permissions'>
                    <MemberPermissions
                      key={user}
                      user={user}
                      role={role}
                      data={roles}
                    />
                  </TabsContent>
                  <TabsContent value='runtime' className='space-y-4'>
                    <MemberStatusTag member={member} />
                    {member.stale && member.running && (
                      <div className='rounded-lg border border-border bg-muted p-3 text-sm'>
                        配置待生效。重启后端后应用最新角色与权限。
                      </div>
                    )}
                    {!gateway ? (
                      <p className='text-sm text-muted-foreground'>
                        {errors.gateway || '网关状态暂不可用。'}
                      </p>
                    ) : !tenant ? (
                      <p className='text-sm text-muted-foreground'>
                        无后端进程
                      </p>
                    ) : (
                      <div className='grid gap-4 sm:grid-cols-2'>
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
                        <DetailField label='端口'>
                          {tenant.port || '—'}
                        </DetailField>
                        <DetailField label='进程 ID'>
                          {tenant.pid || '—'}
                        </DetailField>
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
                  </TabsContent>
                </Tabs>
              </div>
            )}
          </div>
          <SheetFooter className='border-t sm:flex-row sm:justify-end'>
            <Button variant='outline' disabled={busy} onClick={requestClose}>
              取消
            </Button>
            <Button
              disabled={busy || !member || !dirty}
              onClick={() => void save()}
            >
              {busy ? '保存中…' : '保存'}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <Dialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>离开未保存的修改？</DialogTitle>
            <DialogDescription>
              当前成员信息尚未保存。离开后这些修改会丢失。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setLeaveOpen(false)}>
              继续编辑
            </Button>
            <Button
              variant='destructive'
              onClick={() => {
                setLeaveOpen(false)
                if (leaveTarget === 'profile') openMember(user, tab)
                else closeDrawer()
              }}
            >
              放弃修改
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {request && (
        <MemberActionDialog
          key={request.kind + (request.value || '')}
          request={request}
          onClose={() => setRequest(null)}
        />
      )}
    </>
  )
}
