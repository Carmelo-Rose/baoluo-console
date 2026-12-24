import { useState } from 'react'
import { api, useConsole } from '@/baoluo/core'
import {
  displayedLoginPassword,
  loginCredentialsBatchMessage,
  loginCredentialsMessage,
  type LoginCredentials,
} from '@/login-credentials'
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
import { Textarea } from '@/components/ui/textarea'

export type MemberAction =
  | 'import'
  | 'rename'
  | 'password'
  | 'reset'
  | 'delete'
  | 'restart'
  | 'role'
  | 'links'
export type ActionRequest = {
  kind: MemberAction
  names: string[]
  value?: string
}
type LoginLink = LoginCredentials

const titles: Record<MemberAction, string> = {
  import: '导入成员',
  rename: '修改姓名',
  password: '设置密码',
  reset: '重置密码',
  delete: '删除成员',
  restart: '重启后端',
  role: '修改角色',
  links: '生成登录链接',
}
function errorText(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请重试。'
}
async function write<T>(path: string, method: string, body?: unknown) {
  return api<T>(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}
async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value)
    toast.success('已复制')
  } catch {
    toast.error('复制失败，请选中链接手动复制。')
  }
}

export function MemberActionDialog({
  request,
  onClose,
}: {
  request: ActionRequest | null
  onClose: () => void
}) {
  const { roles, refresh } = useConsole()
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [links, setLinks] = useState<LoginLink[] | null>(null)
  const kind = request?.kind
  const names = request?.names ?? []
  const name = names[0] ?? ''
  const member = roles?.users.find((item) => item.name === name)
  const label = member?.displayName || name
  function close() {
    if (busy) return
    setInput('')
    setError('')
    setLinks(null)
    onClose()
  }
  async function submit() {
    if (!request || busy) return
    setError('')
    setBusy(true)
    try {
      const path = '/api/baoluo/users/' + encodeURIComponent(name)
      if (kind === 'import') {
        const users = input
          .split(/\r?\n/)
          .map((row) => row.trim())
          .filter((row) => row && !row.startsWith('#'))
          .map((row) => {
            const [login = '', displayName = '', role = ''] = row
              .split(/[\t,，]+|\s+/)
              .map((cell) => cell.trim())
            return {
              name: login.toLowerCase(),
              displayName,
              ...(role ? { role } : {}),
            }
          })
        if (!users.length) throw new Error('请填写成员名单。')
        const result = await write<{
          results: { name: string; ok: boolean; error?: string }[]
        }>('/api/baoluo/users', 'POST', { users })
        refresh()
        const failed = result.results.filter((row) => !row.ok)
        if (failed.length) {
          setInput(
            users
              .filter((user) => failed.some((row) => row.name === user.name))
              .map((user) =>
                [user.name, user.displayName, user.role || ''].join(' ').trim()
              )
              .join('\n')
          )
          throw new Error(
            `已导入 ${result.results.length - failed.length} 人。剩余：` +
              failed
                .map((row) => `${row.name}：${row.error || '失败'}`)
                .join('；')
          )
        }
      } else if (kind === 'rename') {
        if (!input.trim()) throw new Error('姓名不能为空。')
        await write(path, 'PUT', { displayName: input.trim() })
      } else if (kind === 'password') {
        if (input.length < 8) throw new Error('密码至少 8 位。')
        await write(path, 'PUT', { password: input })
      } else if (kind === 'reset') {
        await write(path, 'PUT', { resetDefaultPassword: true })
      } else if (kind === 'delete') {
        if (input.trim() !== name) throw new Error('请输入一致的登录名。')
        const result = await write<{ warnings?: string[] }>(path, 'DELETE')
        if (result?.warnings?.length) toast.warning(result.warnings.join('；'))
      } else if (kind === 'restart') {
        await write('/api/baoluo/restart', 'POST', { names })
      } else if (kind === 'role') {
        const failed: string[] = []
        for (const login of names) {
          try {
            await write(
              '/api/baoluo/users/' + encodeURIComponent(login),
              'PUT',
              { role: request.value }
            )
          } catch (cause) {
            failed.push(login + '：' + errorText(cause))
          }
        }
        if (failed.length) {
          refresh()
          throw new Error('部分成员更新失败：' + failed.join('；'))
        }
      } else if (kind === 'links') {
        const result = await write<{ links: LoginLink[] }>(
          '/api/baoluo/login-links',
          'POST',
          { names }
        )
        setLinks(result.links)
        refresh()
        return
      }
      refresh()
      toast.success(
        kind === 'restart' ? '后端已停止，下次操作时重新启动' : '操作已完成'
      )
      setInput('')
      setError('')
      onClose()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }
  const description =
    kind === 'import'
      ? '每行：登录名 姓名 [角色]'
      : kind === 'delete'
        ? '此操作不可恢复。个人工作区、脚本、会话记录和登录凭据将被永久删除。'
        : kind === 'restart'
          ? `将重启 ${names.length} 位成员的后端：${names.join('、')}。会中断正在进行的对话，下次操作时按最新配置启动。`
          : kind === 'role'
            ? `将 ${names.length} 位成员的角色改为 ${request?.value}。保存后可在本页重启在线成员使配置生效。`
            : kind === 'links'
              ? '生成一次性链接会使旧的未使用链接失效。无密码账号将设置初始密码 111111。'
              : kind === 'reset'
                ? `将 ${label}（${name}）的密码重置为 111111。已有登录会话继续有效。`
                : kind === 'password'
                  ? '密码至少 8 位。已有登录会话继续有效。'
                  : ''
  return (
    <Dialog
      open={!!request}
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent className='max-h-[90vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>
            {links
              ? '登录链接与账号'
              : kind
                ? titles[kind] +
                  (names.length === 1
                    ? ' · ' + label
                    : names.length > 1
                      ? ' · ' + names.length + ' 位成员'
                      : '')
                : ''}
          </DialogTitle>
          <DialogDescription className={description || links ? undefined : 'sr-only'}>
            {links
              ? '无密码账号初始密码 111111；链接一次性'
              : description || '成员操作'}
          </DialogDescription>
        </DialogHeader>
        {links ? (
          <div className='space-y-3'>
            {links.map((link) => (
              <div key={link.name} className='space-y-2 rounded-lg border p-3'>
                <div className='font-medium'>
                  {link.displayName || link.name}{' '}
                  <span className='text-xs text-muted-foreground'>
                    {link.name}
                  </span>
                </div>
                <Input
                  value={link.url}
                  readOnly
                  aria-label={link.name + ' 的登录链接'}
                />
                <p className='text-xs text-muted-foreground'>
                  账户名：{link.name} · 密码：{displayedLoginPassword(link)} ·
                  有效至 {new Date(link.expiresAt).toLocaleString('zh-CN')}
                </p>
                <Button
                  variant='outline'
                  size='sm'
                  onClick={() => void copy(loginCredentialsMessage(link))}
                >
                  复制
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <>
            {kind === 'import' && (
              <div className='space-y-2'>
                <Label htmlFor='member-action-input'>成员名单</Label>
                <Textarea
                  id='member-action-input'
                  rows={8}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder={'zhangsan 张三\nlisi 李四 member'}
                />
                <p className='text-xs text-muted-foreground'>
                  未填写角色时使用 {roles?.defaultRole || '默认角色'}
                  ，已有登录名将跳过。
                </p>
              </div>
            )}
            {['rename', 'password', 'delete'].includes(kind || '') && (
              <div className='space-y-2'>
                <Label htmlFor='member-action-input'>
                  {kind === 'rename'
                    ? '显示姓名'
                    : kind === 'password'
                      ? '新密码'
                      : '输入登录名 ' + name + ' 确认'}
                </Label>
                <Input
                  id='member-action-input'
                  type={kind === 'password' ? 'password' : 'text'}
                  autoComplete={kind === 'password' ? 'new-password' : 'off'}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder={
                    kind === 'rename' ? member?.displayName || name : undefined
                  }
                />
              </div>
            )}
            {error && (
              <p role='alert' className='text-sm text-destructive'>
                {error}
              </p>
            )}
          </>
        )}
        <DialogFooter>
          {links && (
            <Button
              disabled={busy}
              onClick={() => void copy(loginCredentialsBatchMessage(links))}
            >
              复制全部
            </Button>
          )}
          <Button variant='outline' disabled={busy} onClick={close}>
            {links ? '完成' : '取消'}
          </Button>
          {!links && (
            <Button
              variant={kind === 'delete' ? 'destructive' : 'default'}
              disabled={busy}
              onClick={() => void submit()}
            >
              {busy
                ? '处理中…'
                : kind === 'delete'
                  ? '永久删除'
                  : kind === 'reset'
                    ? '重置密码'
                    : kind === 'restart'
                      ? '重启后端'
                      : '确认'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
