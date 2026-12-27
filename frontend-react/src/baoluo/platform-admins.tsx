import { useEffect, useMemo, useState } from 'react'
import { api, send } from '@/baoluo/core'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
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
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { PageHeader } from '@/components/page-header'
import { StatusTag } from '@/components/status-tag'
import { menuCatalog as sharedMenus } from '../../../shared/baoluo/menu-layout'
import type { Admin } from '../../../shared/baoluo/types'
import {
  canDisableAdmin,
  menusLabel,
  menusPayload,
  validateAdminPassword,
  validateAdminUsername,
} from './platform-logic'

// Keep the fallback's route list unchanged. Limited accounts must opt in to new pages.
const menuCatalog = sharedMenus.map((group) =>
  group.id === 'baoluo'
    ? {
        ...group,
        items: [...group.items, { key: '/baoluo/storage', title: '统一存储' }],
      }
    : group
)
const catalogKeys = menuCatalog.flatMap((group) =>
  group.items.map((item) => item.key)
)

function errorText(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请重试。'
}

function MenuPicker({
  allMenus,
  selected,
  disabled,
  onAllMenus,
  onSelected,
}: {
  allMenus: boolean
  selected: string[]
  disabled?: boolean
  onAllMenus: (value: boolean) => void
  onSelected: (value: string[]) => void
}) {
  return (
    <div className='space-y-3'>
      <label className='flex items-center gap-2 text-sm'>
        <Switch
          checked={allMenus}
          disabled={disabled}
          onCheckedChange={onAllMenus}
          aria-label='全部菜单'
        />
        全部菜单（含日后新增）
      </label>
      <p className='text-xs text-muted-foreground'>
        仅控制侧栏显示，不限制访问。不勾选为空菜单
      </p>
      {!allMenus && (
        <div className='space-y-3 rounded-lg bg-surface-sunken p-3'>
          {menuCatalog.map((group) => (
            <div key={group.id} className='space-y-2'>
              <div className='text-sm font-medium'>{group.title || '首页'}</div>
              {group.items.map((item) => {
                const checked = selected.includes(item.key)
                return (
                  <label
                    key={item.key}
                    className='flex items-center gap-2 text-sm'
                  >
                    <Checkbox
                      checked={checked}
                      disabled={disabled}
                      onCheckedChange={(value) =>
                        onSelected(
                          value === true
                            ? [...new Set([...selected, item.key])]
                            : selected.filter((key) => key !== item.key)
                        )
                      }
                    />
                    {item.title}
                  </label>
                )
              })}
            </div>
          ))}
          {!selected.length && (
            <p className='text-xs text-muted-foreground'>当前为空菜单。</p>
          )}
        </div>
      )}
    </div>
  )
}

export function AdminPage() {
  const [rows, setRows] = useState<Admin[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [editing, setEditing] = useState<Admin | null>(null)
  const [enabled, setEnabled] = useState(true)
  const [allMenus, setAllMenus] = useState(false)
  const [selectedMenus, setSelectedMenus] = useState<string[]>([])
  const [sheetError, setSheetError] = useState('')
  const [saving, setSaving] = useState(false)
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [createForm, setCreateForm] = useState({
    username: '',
    password: '',
    allMenus: false,
    visibleMenus: [] as string[],
  })
  const [createError, setCreateError] = useState('')
  const [creating, setCreating] = useState(false)
  const [resetUser, setResetUser] = useState<Admin | null>(null)
  const [resetting, setResetting] = useState(false)

  async function load() {
    setBusy(true)
    try {
      setRows(await api<Admin[]>('/api/admins'))
      setError('')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0)
    return () => window.clearTimeout(timer)
  }, [])

  const visible = (rows ?? []).filter((admin) => {
    const term = query.trim().toLocaleLowerCase()
    return (
      (!term || admin.username.toLocaleLowerCase().includes(term)) &&
      (filter === 'all' ||
        (filter === 'enabled' ? admin.enabled : !admin.enabled))
    )
  })

  const dirty = useMemo(() => {
    if (!editing) return false
    const originalAll = editing.visibleMenus == null
    const originalMenus = originalAll
      ? catalogKeys
      : [...(editing.visibleMenus ?? [])]
    return (
      enabled !== editing.enabled ||
      allMenus !== originalAll ||
      (!allMenus &&
        JSON.stringify([...selectedMenus].sort()) !==
          JSON.stringify([...originalMenus].sort()))
    )
  }, [allMenus, editing, enabled, selectedMenus])

  function openEdit(admin: Admin) {
    setEditing(admin)
    setEnabled(admin.enabled)
    setAllMenus(admin.visibleMenus == null)
    setSelectedMenus(
      admin.visibleMenus == null ? [...catalogKeys] : [...admin.visibleMenus]
    )
    setSheetError('')
  }
  function requestCloseSheet() {
    if (saving) return
    if (dirty) {
      setLeaveOpen(true)
      return
    }
    setEditing(null)
  }
  async function saveEdit() {
    if (!editing || saving) return
    if (editing.enabled && !enabled && !canDisableAdmin(editing, rows ?? [])) {
      setSheetError('最后一个启用管理员不能停用。')
      return
    }
    setSaving(true)
    setSheetError('')
    try {
      const path = '/api/admins/' + encodeURIComponent(editing.username)
      if (enabled !== editing.enabled) await send('PUT', path, { enabled })
      const nextMenus = menusPayload(allMenus, selectedMenus)
      const original = editing.visibleMenus
      const menusChanged =
        (original == null) !== (nextMenus == null) ||
        (original != null &&
          nextMenus != null &&
          JSON.stringify([...original].sort()) !==
            JSON.stringify([...nextMenus].sort()))
      if (menusChanged) await send('PUT', path, { visibleMenus: nextMenus })
      toast.success(
        enabled !== editing.enabled
          ? '已保存。该账号的管理会话已立即失效。'
          : '已保存'
      )
      setEditing(null)
      await load()
    } catch (cause) {
      setSheetError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  async function createAdmin() {
    if (creating) return
    const usernameError = validateAdminUsername(createForm.username)
    const passwordError = validateAdminPassword(createForm.password)
    if (usernameError || passwordError) {
      setCreateError(usernameError || passwordError)
      return
    }
    setCreating(true)
    setCreateError('')
    try {
      await send('POST', '/api/admins', {
        username: createForm.username,
        password: createForm.password,
        visibleMenus: menusPayload(
          createForm.allMenus,
          createForm.visibleMenus
        ),
      })
      toast.success('管理员已创建')
      setCreateOpen(false)
      setCreateForm({
        username: '',
        password: '',
        allMenus: false,
        visibleMenus: [],
      })
      await load()
    } catch (cause) {
      setCreateError(errorText(cause))
    } finally {
      setCreating(false)
    }
  }

  async function resetPassword() {
    if (!resetUser || resetting) return
    setResetting(true)
    try {
      await send(
        'PUT',
        '/api/admins/' + encodeURIComponent(resetUser.username),
        { password: '111111' }
      )
      toast.success('密码已重置为 111111，该账号的管理会话已立即失效')
      setResetUser(null)
      await load()
    } catch (cause) {
      toast.error(errorText(cause))
    } finally {
      setResetting(false)
    }
  }

  return (
    <div className='space-y-5'>
      <PageHeader
        title='管理台账号'
        actions={
          <>
            <Button
              variant='outline'
              disabled={busy}
              onClick={() => void load()}
            >
              <RefreshCw className={busy ? 'animate-spin' : ''} />
              刷新
            </Button>
            <Button
              onClick={() => {
                setCreateForm({
                  username: '',
                  password: '',
                  allMenus: false,
                  visibleMenus: [],
                })
                setCreateError('')
                setCreateOpen(true)
              }}
            >
              新增管理员
            </Button>
          </>
        }
      />
      {error && (
        <p role='alert' className='text-sm text-destructive'>
          {error}
        </p>
      )}
      <Card className='gap-0 overflow-hidden py-0'>
        <CardContent className='space-y-0 px-0'>
          <div className='flex flex-wrap gap-2 border-b border-border px-4 py-3'>
            <Input
              className='max-w-xs'
              aria-label='搜索账号'
              placeholder='搜索账号'
              value={query}
              onChange={(event) => setQuery(event.target.value)}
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
                <TableHead className='text-end'>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((admin) => (
                <TableRow key={admin.username}>
                  <TableCell className='font-medium'>
                    {admin.username}
                  </TableCell>
                  <TableCell>
                    <StatusTag tone={admin.enabled ? 'success' : 'muted'}>
                      {admin.enabled ? '启用' : '停用'}
                    </StatusTag>
                  </TableCell>
                  <TableCell>{menusLabel(admin.visibleMenus)}</TableCell>
                  <TableCell className='text-end'>
                    <div className='flex flex-wrap justify-end gap-2'>
                      <Button
                        variant='outline'
                        size='sm'
                        onClick={() => openEdit(admin)}
                      >
                        编辑
                      </Button>
                      <Button
                        variant='outline'
                        size='sm'
                        onClick={() => setResetUser(admin)}
                      >
                        重置密码
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {busy && !rows ? (
            <p className='py-6 text-center text-sm text-muted-foreground'>
              正在读取管理员…
            </p>
          ) : !visible.length && !error ? (
            <p className='py-6 text-center text-sm text-muted-foreground'>
              {query || filter !== 'all' ? '没有匹配的账号' : '暂无管理员账号'}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Sheet
        open={!!editing}
        onOpenChange={(open) => {
          if (!open) requestCloseSheet()
        }}
      >
        <SheetContent
          side='right'
          className='flex w-full flex-col gap-0 p-0 sm:max-w-[560px]'
        >
          <SheetHeader className='border-b'>
            <SheetTitle>编辑 {editing?.username}</SheetTitle>
            <SheetDescription>停用后会话立即失效</SheetDescription>
          </SheetHeader>
          <div className='min-h-0 flex-1 space-y-4 overflow-y-auto p-4'>
            <label className='flex items-center justify-between gap-3 text-sm'>
              <span>启用账号</span>
              <Switch
                checked={enabled}
                disabled={
                  saving ||
                  (!!editing &&
                    editing.enabled &&
                    !canDisableAdmin(editing, rows ?? []))
                }
                onCheckedChange={setEnabled}
                aria-label='启用账号'
              />
            </label>
            {editing?.enabled && !canDisableAdmin(editing, rows ?? []) && (
              <p className='text-xs text-muted-foreground'>
                最后一个启用管理员不能停用。
              </p>
            )}
            <MenuPicker
              allMenus={allMenus}
              selected={selectedMenus}
              disabled={saving}
              onAllMenus={setAllMenus}
              onSelected={setSelectedMenus}
            />
            {sheetError && (
              <p role='alert' className='text-sm text-destructive'>
                {sheetError}
              </p>
            )}
          </div>
          <SheetFooter className='border-t sm:flex-row sm:justify-end'>
            <Button
              variant='outline'
              disabled={saving}
              onClick={requestCloseSheet}
            >
              取消
            </Button>
            <Button disabled={saving || !dirty} onClick={() => void saveEdit()}>
              {saving ? '保存中…' : '保存'}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <Dialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>离开未保存的修改？</DialogTitle>
            <DialogDescription>
              当前管理台账号尚未保存。离开后这些修改会丢失。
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
                setEditing(null)
              }}
            >
              放弃修改
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          if (!creating) setCreateOpen(open)
        }}
      >
        <DialogContent className='max-h-[90vh] overflow-y-auto'>
          <DialogHeader>
            <DialogTitle>新增管理员</DialogTitle>
            <DialogDescription className='sr-only'>
              新增管理员
            </DialogDescription>
          </DialogHeader>
          <div className='space-y-3'>
            <div className='space-y-2'>
              <Label htmlFor='admin-username'>账号</Label>
              <Input
                id='admin-username'
                autoComplete='off'
                value={createForm.username}
                disabled={creating}
                onChange={(event) =>
                  setCreateForm((previous) => ({
                    ...previous,
                    username: event.target.value,
                  }))
                }
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='admin-password'>密码</Label>
              <Input
                id='admin-password'
                type='password'
                autoComplete='new-password'
                value={createForm.password}
                disabled={creating}
                onChange={(event) =>
                  setCreateForm((previous) => ({
                    ...previous,
                    password: event.target.value,
                  }))
                }
              />
            </div>
            <MenuPicker
              allMenus={createForm.allMenus}
              selected={createForm.visibleMenus}
              disabled={creating}
              onAllMenus={(value) =>
                setCreateForm((previous) => ({ ...previous, allMenus: value }))
              }
              onSelected={(value) =>
                setCreateForm((previous) => ({
                  ...previous,
                  visibleMenus: value,
                  allMenus: false,
                }))
              }
            />
            {createError && (
              <p role='alert' className='text-sm text-destructive'>
                {createError}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              variant='outline'
              disabled={creating}
              onClick={() => setCreateOpen(false)}
            >
              取消
            </Button>
            <Button disabled={creating} onClick={() => void createAdmin()}>
              {creating ? '保存中…' : '创建管理员'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!resetUser}
        onOpenChange={(open) => {
          if (!open && !resetting) setResetUser(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>重置 {resetUser?.username} 的密码</DialogTitle>
            <DialogDescription>
              将 {resetUser?.username} 的密码重置为
              111111。该账号已有的管理会话会立即失效。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant='outline'
              disabled={resetting}
              onClick={() => setResetUser(null)}
            >
              取消
            </Button>
            <Button
              variant='destructive'
              disabled={resetting}
              onClick={() => void resetPassword()}
            >
              {resetting ? '处理中…' : '重置密码'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
