import { useState } from 'react'
import { send, useConsole } from '@/baoluo/core'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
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
import { Textarea } from '@/components/ui/textarea'
import { PageHeader } from '@/components/page-header'
import { StatusTag } from '@/components/status-tag'
import type {
  HeroEffectsSettings,
  ModelProvider,
  ReasoningEffort,
  Settings,
} from '../../../shared/baoluo/types'
import {
  isReasoningEffort,
  maskSavedSecret,
  providerPayload,
  validateProviderForm,
} from './platform-logic'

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
const effortLabels: Record<ReasoningEffort, string> = {
  off: '关闭 off',
  low: '低 low',
  high: '高 high（默认）',
  max: '最高 max',
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请重试。'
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

const emptyProvider = {
  name: '',
  api: 'openai-completions' as ModelProvider['api'],
  baseURL: '',
  models: '',
  apiKey: '',
}

export function SettingsPage() {
  const { settings, errors, loading, refresh } = useConsole()
  const s: Settings | null = settings
  const [path, setPath] = useState('')
  const [baseline, setBaseline] = useState('')
  const [templateBusy, setTemplateBusy] = useState(false)
  const [effort, setEffort] = useState<ReasoningEffort>('high')
  const [effortSeed, setEffortSeed] = useState('')
  const [effortBusy, setEffortBusy] = useState(false)
  const [heroDraft, setHeroDraft] = useState<HeroEffectsSettings | null>(null)
  const [heroBusy, setHeroBusy] = useState(false)
  const [heroSeed, setHeroSeed] = useState('')
  const heroKey = s?.heroEffects ? JSON.stringify(s.heroEffects) : ''
  if (heroKey && heroKey !== heroSeed && s?.heroEffects) {
    const { source: _source, ...fields } = s.heroEffects
    setHeroSeed(heroKey)
    setHeroDraft(fields)
  }
  async function saveHeroEffects(reset = false) {
    if (!reset && !heroDraft) return
    setHeroBusy(true)
    try {
      await send(
        'PUT',
        '/api/baoluo/settings/hero-effects',
        reset ? { reset: true } : heroDraft
      )
      await refresh()
      toast.success(
        reset
          ? '已恢复默认首页特效设置（已启用热重载的成员即时生效）'
          : '首页特效已保存，已启用热重载的成员即时生效'
      )
    } catch (cause) {
      toast.error(errorText(cause))
    } finally {
      setHeroBusy(false)
    }
  }
  const [providerOpen, setProviderOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [providerForm, setProviderForm] = useState(emptyProvider)
  const [providerError, setProviderError] = useState('')
  const [providerBusy, setProviderBusy] = useState(false)
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [deleting, setDeleting] = useState<ModelProvider | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [disableOpen, setDisableOpen] = useState(false)
  const [providerSeed, setProviderSeed] = useState('')

  const templatePath = s?.template.path ?? ''
  if (s && path === baseline && baseline !== templatePath) {
    setPath(templatePath)
    setBaseline(templatePath)
  }
  const savedEffort = s?.reasoning?.effort ?? ''
  if (savedEffort && savedEffort !== effortSeed) {
    setEffortSeed(savedEffort)
    setEffort(savedEffort)
  }

  const runtime = Object.entries(s?.runtime ?? {})
    .filter(([key]) => key in runtimeLabels)
    .map(([key, value]) => [runtimeLabels[key], runtimeText(value)] as const)

  function openProvider(provider?: ModelProvider) {
    setEditingId(provider?.id ?? null)
    const next = provider
      ? {
          name: provider.name,
          api: provider.api,
          baseURL: provider.baseURL,
          models: provider.models.join('\n'),
          apiKey: '',
        }
      : emptyProvider
    setProviderForm(next)
    setProviderSeed(JSON.stringify(next))
    setProviderError('')
    setProviderOpen(true)
  }
  const providerDirty = JSON.stringify(providerForm) !== providerSeed
  function requestCloseProvider() {
    if (providerBusy) return
    if (providerDirty) {
      setLeaveOpen(true)
      return
    }
    setProviderOpen(false)
  }
  async function saveProvider() {
    if (providerBusy) return
    const payload = providerPayload(providerForm)
    const invalid = validateProviderForm({
      ...payload,
      editing: !!editingId,
    })
    if (invalid) {
      setProviderError(invalid)
      return
    }
    setProviderBusy(true)
    setProviderError('')
    try {
      await send(
        editingId ? 'PUT' : 'POST',
        '/api/baoluo/settings/model-providers' +
          (editingId ? '/' + encodeURIComponent(editingId) : ''),
        payload
      )
      await refresh()
      toast.success('模型供应商已保存，在线成员重启后生效')
      setProviderOpen(false)
    } catch (cause) {
      setProviderError(errorText(cause))
    } finally {
      setProviderBusy(false)
    }
  }
  async function removeProvider() {
    if (!deleting || deleteBusy) return
    setDeleteBusy(true)
    try {
      await send(
        'DELETE',
        '/api/baoluo/settings/model-providers/' +
          encodeURIComponent(deleting.id)
      )
      await refresh()
      toast.success('供应商已删除，在线成员重启后生效')
      setDeleting(null)
    } catch (cause) {
      toast.error(errorText(cause))
    } finally {
      setDeleteBusy(false)
    }
  }
  async function saveTemplate(value: string | null) {
    if (templateBusy) return
    setTemplateBusy(true)
    try {
      await send('PUT', '/api/baoluo/settings/template', { path: value })
      await refresh()
      toast.success('模板设置已保存，只影响之后新建的个人目录')
    } catch (cause) {
      toast.error(errorText(cause))
    } finally {
      setTemplateBusy(false)
      setDisableOpen(false)
    }
  }
  async function saveEffort(value: ReasoningEffort | null) {
    if (effortBusy) return
    setEffortBusy(true)
    try {
      const result = await send<{ restart: string[] }>(
        'PUT',
        '/api/baoluo/settings/reasoning',
        { effort: value }
      )
      await refresh()
      toast.success(
        result.restart.length
          ? '思考档位已保存，' +
              result.restart.length +
              ' 个在线成员重启后端后生效'
          : '思考档位已保存，成员下次启动后端时生效'
      )
    } catch (cause) {
      toast.error(errorText(cause))
    } finally {
      setEffortBusy(false)
    }
  }

  return (
    <div className='space-y-5'>
      <PageHeader
        title='系统设置'
        actions={
          <Button
            variant='outline'
            disabled={loading}
            onClick={() => void refresh()}
          >
            <RefreshCw className={loading ? 'animate-spin' : ''} />
            刷新
          </Button>
        }
      />
      {errors.settings && (
        <p role='alert' className='text-sm text-destructive'>
          {errors.settings}
        </p>
      )}
      {!s && (
        <p className='text-sm text-muted-foreground'>
          {loading ? '正在读取系统设置…' : '暂无系统设置'}
        </p>
      )}
      {s && (
        <>
          <Card>
            <CardHeader className='flex flex-row items-center justify-between gap-3'>
              <CardTitle>模型供应商</CardTitle>
              <Button size='sm' onClick={() => openProvider()}>
                新增供应商
              </Button>
            </CardHeader>
            <CardContent className='space-y-3'>
              <p className='text-sm text-muted-foreground'>
                与模型管理凭据独立；保存后需重启
              </p>
              {!(s.modelProviders ?? []).length ? (
                <p className='text-sm text-muted-foreground'>
                  尚未配置模型供应商
                </p>
              ) : (
                <div className='divide-y divide-border'>
                {(s.modelProviders ?? []).map((provider) => (
                  <div
                    key={provider.id}
                    className='flex flex-wrap items-center justify-between gap-3 py-3'
                  >
                    <div className='min-w-0'>
                      <div className='font-medium'>{provider.name}</div>
                      <p className='text-xs break-all text-muted-foreground'>
                        {provider.baseURL} · {provider.models.join('、')} · 密钥
                        {maskSavedSecret(provider.hasKey)}
                      </p>
                    </div>
                    <div className='flex gap-2'>
                      <Button
                        size='sm'
                        variant='outline'
                        onClick={() => openProvider(provider)}
                      >
                        编辑
                      </Button>
                      <Button
                        size='sm'
                        variant='destructiveOutline'
                        onClick={() => setDeleting(provider)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className='flex flex-row items-center justify-between gap-3'>
              <CardTitle>新员工模板</CardTitle>
              <StatusTag tone='muted'>
                {s.template.source === 'console' ? '管理台设置' : '配置文件'}
              </StatusTag>
            </CardHeader>
            <CardContent className='space-y-3'>
              <p className='text-sm text-muted-foreground'>
                仅影响新成员首次登录
              </p>
              {s.template.summary && !s.template.summary.exists && (
                <p role='alert' className='text-sm text-destructive'>
                  模板目录不存在，请修正路径或停用模板。
                </p>
              )}
              <div className='space-y-2'>
                <Label htmlFor='template-path'>服务机上的绝对目录</Label>
                <Input
                  id='template-path'
                  className='font-mono'
                  value={path}
                  disabled={templateBusy}
                  onChange={(event) => setPath(event.target.value)}
                  placeholder='/workspace/baoluo-lab/template'
                />
              </div>
              <div className='flex flex-wrap gap-2'>
                <Button
                  disabled={templateBusy}
                  onClick={() => void saveTemplate(path)}
                >
                  {templateBusy ? '保存中…' : '保存模板'}
                </Button>
                <Button
                  variant='destructiveOutline'
                  disabled={templateBusy}
                  onClick={() => setDisableOpen(true)}
                >
                  停用模板
                </Button>
                {s.template.source === 'console' && (
                  <Button
                    variant='outline'
                    disabled={templateBusy}
                    onClick={() => void saveTemplate(null)}
                  >
                    恢复默认
                  </Button>
                )}
              </div>
              {s.template.summary && (
                <div className='rounded-md bg-surface-sunken p-3 text-xs text-muted-foreground'>
                  <p>
                    会复制：{s.template.summary.copied.join('、') || '空目录'}
                  </p>
                  {s.template.summary.skipped.length > 0 && (
                    <p>
                      跳过运行时数据：{s.template.summary.skipped.join('、')}
                    </p>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {s.reasoning && (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between gap-3'>
                <CardTitle>思考档位</CardTitle>
                <StatusTag tone='muted'>
                  {s.reasoning.source === 'console' ? '管理台设置' : '默认'}
                </StatusTag>
              </CardHeader>
              <CardContent className='space-y-3'>
                <p className='text-sm text-muted-foreground'>
                  非管理员成员；重启后生效
                </p>
                <Select
                  value={effort}
                  onValueChange={(value) => {
                    if (isReasoningEffort(value)) setEffort(value)
                  }}
                >
                  <SelectTrigger aria-label='思考档位'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {s.reasoning.choices.map((choice) => (
                      <SelectItem key={choice} value={choice}>
                        {effortLabels[choice]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className='flex flex-wrap gap-2'>
                  <Button
                    disabled={effortBusy || effort === s.reasoning.effort}
                    onClick={() => void saveEffort(effort)}
                  >
                    {effortBusy ? '保存中…' : '保存档位'}
                  </Button>
                  {s.reasoning.source === 'console' && (
                    <Button
                      variant='outline'
                      disabled={effortBusy}
                      onClick={() => void saveEffort(null)}
                    >
                      恢复默认
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          {s.heroEffects && heroDraft && (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between gap-3'>
                <CardTitle>首页特效（热生效）</CardTitle>
                <StatusTag tone='muted'>
                  {s.heroEffects.source === 'console' ? '管理台设置' : '默认'}
                </StatusTag>
              </CardHeader>
              <CardContent className='space-y-4'>
                <p className='text-sm text-muted-foreground'>
                  实时写入 hero-effects.cordis.patch.yml，由租户端 dsh-hmr 热推送生效，无需重启或刷新页面。已运行的旧成员进程需重启一次以挂载该配置文件。关闭总开关后完全不加载 3D 插件代码与素材。
                </p>
                {(
                  [
                    [
                      'enabled',
                      '启用插件（总开关）',
                      '关闭后租户端不加载 3D 插件，首页恢复默认 BL 标题。',
                    ],
                    ...(heroDraft.enabled
                      ? [
                          [
                            'showWordmark',
                            '3D 字母 Logo',
                            '替换空白首页默认 BL 图标与标题。',
                          ],
                          [
                            'showGlow',
                            '背景光晕',
                            '空白首页背后的柔和节日径向光晕。',
                          ],
                          [
                            'showGarland',
                            '顶部彩灯挂饰',
                            '空白首页顶部的圣诞彩灯挂饰。',
                          ],
                          [
                            'showSnow',
                            '输入框飘雪与角霜',
                            '输入框顶沿飘雪、积雪与角落霜雾。',
                          ],
                          [
                            'randomLogoMode',
                            '刷新随机交互模式',
                            '开启后每次刷新页面随机切换常态 3D 或悬停弹出。',
                          ],
                          [
                            'randomLogoSkin',
                            '刷新随机 3D 皮肤',
                            '开启后每次刷新页面随机切换圣诞 3D 或波普 3D。',
                          ],
                          [
                            'locked',
                            '锁定成员设置',
                            '开启后禁止普通成员在插件页本地覆盖。',
                          ],
                        ]
                      : []),
                  ] as [keyof HeroEffectsSettings, string, string][]
                ).map(([key, label, desc]) => (
                  <div
                    key={key}
                    className='flex items-center justify-between gap-4'
                  >
                    <div className='min-w-0'>
                      <div className='text-sm font-medium'>{label}</div>
                      <p className='text-xs text-muted-foreground'>{desc}</p>
                    </div>
                    <Switch
                      checked={Boolean(heroDraft[key])}
                      disabled={heroBusy}
                      aria-label={label}
                      onCheckedChange={(checked) =>
                        setHeroDraft((prev) =>
                          prev ? { ...prev, [key]: checked } : prev
                        )
                      }
                    />
                  </div>
                ))}
                {heroDraft.enabled && (
                  <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
                    <div className='space-y-1.5'>
                      <div className='text-xs font-medium text-muted-foreground'>
                        词标形态
                      </div>
                      <Select
                        value={heroDraft.logoMode}
                        disabled={heroBusy || heroDraft.randomLogoMode}
                        onValueChange={(value) =>
                          setHeroDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  logoMode:
                                    value as HeroEffectsSettings['logoMode'],
                                }
                              : prev
                          )
                        }
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value='always3d'>常态 3D</SelectItem>
                          <SelectItem value='hoverpop'>悬停弹出</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className='space-y-1.5'>
                      <div className='text-xs font-medium text-muted-foreground'>
                        3D 皮肤
                      </div>
                      <Select
                        value={heroDraft.logoSkin}
                        disabled={heroBusy || heroDraft.randomLogoSkin}
                        onValueChange={(value) =>
                          setHeroDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  logoSkin:
                                    value as HeroEffectsSettings['logoSkin'],
                                }
                              : prev
                          )
                        }
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value='christmas3d'>圣诞 3D</SelectItem>
                          <SelectItem value='pop3d'>波普 3D</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className='space-y-1.5'>
                      <div className='text-xs font-medium text-muted-foreground'>
                        光晕强度
                      </div>
                      <Select
                        value={heroDraft.ambience}
                        onValueChange={(value) =>
                          setHeroDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  ambience:
                                    value as HeroEffectsSettings['ambience'],
                                }
                              : prev
                          )
                        }
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value='subtle'>精致</SelectItem>
                          <SelectItem value='festive'>浓厚</SelectItem>
                          <SelectItem value='winter'>冬日</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className='space-y-1.5'>
                      <div className='text-xs font-medium text-muted-foreground'>
                        渲染引擎
                      </div>
                      <Select
                        value={heroDraft.renderEngine}
                        onValueChange={(value) =>
                          setHeroDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  renderEngine:
                                    value as HeroEffectsSettings['renderEngine'],
                                }
                              : prev
                          )
                        }
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value='auto'>自动检测</SelectItem>
                          <SelectItem value='force3d'>强制 3D</SelectItem>
                          <SelectItem value='fallback'>静态精灵</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                )}
                <div className='flex flex-wrap gap-2'>
                  <Button
                    disabled={heroBusy}
                    onClick={() => void saveHeroEffects(false)}
                  >
                    保存并立即生效
                  </Button>
                  {s.heroEffects.source === 'console' && (
                    <Button
                      variant='outline'
                      disabled={heroBusy}
                      onClick={() => void saveHeroEffects(true)}
                    >
                      恢复默认
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader className='flex flex-row items-center justify-between gap-3'>
              <CardTitle>运行参数</CardTitle>
              <StatusTag tone='muted'>只读（改配置并重启生效）</StatusTag>
            </CardHeader>
            <CardContent className='space-y-3'>
              <p className='text-sm text-muted-foreground'>
                只读（改配置并重启生效）
              </p>
              {runtime.length ? (
                <dl className='divide-y'>
                  {runtime.map(([label, value]) => (
                    <div
                      key={label}
                      className='grid gap-1 px-3 py-2 text-sm sm:grid-cols-[9rem_1fr]'
                    >
                      <dt className='text-muted-foreground'>{label}</dt>
                      <dd className='min-w-0 break-words whitespace-pre-wrap'>
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className='text-sm text-muted-foreground'>
                  暂无可显示的运行参数
                </p>
              )}
            </CardContent>
          </Card>
        </>
      )}

      <Sheet
        open={providerOpen}
        onOpenChange={(open) => {
          if (!open) requestCloseProvider()
        }}
      >
        <SheetContent
          side='right'
          className='flex w-full flex-col gap-0 p-0 sm:max-w-[560px]'
        >
          <SheetHeader className='border-b'>
            <SheetTitle>
              {editingId ? '编辑模型供应商' : '新增模型供应商'}
            </SheetTitle>
            <SheetDescription>
              留空保留原密钥
            </SheetDescription>
          </SheetHeader>
          <div className='min-h-0 flex-1 space-y-3 overflow-y-auto p-4'>
            <div className='space-y-2'>
              <Label htmlFor='provider-name'>供应商名称</Label>
              <Input
                id='provider-name'
                value={providerForm.name}
                disabled={providerBusy}
                onChange={(event) =>
                  setProviderForm((previous) => ({
                    ...previous,
                    name: event.target.value,
                  }))
                }
              />
            </div>
            <div className='space-y-2'>
              <Label>接口协议</Label>
              <Select
                value={providerForm.api}
                disabled={providerBusy}
                onValueChange={(value) =>
                  setProviderForm((previous) => ({
                    ...previous,
                    api: value as ModelProvider['api'],
                  }))
                }
              >
                <SelectTrigger aria-label='接口协议'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='openai-completions'>
                    OpenAI Chat Completions
                  </SelectItem>
                  <SelectItem value='openai-responses'>
                    OpenAI Responses
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className='space-y-2'>
              <Label htmlFor='provider-url'>API 地址</Label>
              <Input
                id='provider-url'
                value={providerForm.baseURL}
                disabled={providerBusy}
                placeholder='https://api.example.com/v1'
                onChange={(event) =>
                  setProviderForm((previous) => ({
                    ...previous,
                    baseURL: event.target.value,
                  }))
                }
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='provider-models'>可用模型 ID（每行一个）</Label>
              <Textarea
                id='provider-models'
                value={providerForm.models}
                disabled={providerBusy}
                onChange={(event) =>
                  setProviderForm((previous) => ({
                    ...previous,
                    models: event.target.value,
                  }))
                }
              />
            </div>
            <div className='space-y-2'>
              <Label htmlFor='provider-key'>
                {editingId ? '替换 API 密钥（留空保留原密钥）' : 'API 密钥'}
              </Label>
              <Input
                id='provider-key'
                type='password'
                autoComplete='new-password'
                value={providerForm.apiKey}
                disabled={providerBusy}
                placeholder={
                  editingId ? '留空保留原密钥，不回显' : '不回显'
                }
                onChange={(event) =>
                  setProviderForm((previous) => ({
                    ...previous,
                    apiKey: event.target.value,
                  }))
                }
              />
            </div>
            {providerError && (
              <p role='alert' className='text-sm text-destructive'>
                {providerError}
              </p>
            )}
          </div>
          <SheetFooter className='border-t sm:flex-row sm:justify-end'>
            <Button
              variant='outline'
              disabled={providerBusy}
              onClick={requestCloseProvider}
            >
              取消
            </Button>
            <Button disabled={providerBusy} onClick={() => void saveProvider()}>
              {providerBusy ? '保存中…' : '保存'}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <Dialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>离开未保存的修改？</DialogTitle>
            <DialogDescription>
              当前供应商配置尚未保存。离开后这些修改会丢失。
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
                setProviderOpen(false)
              }}
            >
              放弃修改
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!deleting}
        onOpenChange={(open) => {
          if (!open && !deleteBusy) setDeleting(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除模型供应商 {deleting?.name}</DialogTitle>
            <DialogDescription>
              删除 {deleting?.name} 后，该供应商在成员后端重启后不可用。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant='outline'
              disabled={deleteBusy}
              onClick={() => setDeleting(null)}
            >
              取消
            </Button>
            <Button
              variant='destructive'
              disabled={deleteBusy}
              onClick={() => void removeProvider()}
            >
              {deleteBusy ? '处理中…' : '删除供应商'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={disableOpen} onOpenChange={setDisableOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>停用新员工模板</DialogTitle>
            <DialogDescription>
              之后新成员将从空目录开始，已有个人目录不受影响。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='outline' onClick={() => setDisableOpen(false)}>
              取消
            </Button>
            <Button
              variant='destructive'
              disabled={templateBusy}
              onClick={() => void saveTemplate('')}
            >
              停用模板
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
