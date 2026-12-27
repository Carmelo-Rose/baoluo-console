import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError } from '@/baoluo/core'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { conflictRefreshMessage, isConflictStatus } from './platform-logic'
import {
  storageAreas,
  confirmedStorageActions,
  storageBytes,
  storageLabel,
  storageMetric,
  storagePercent,
  storageTime,
  type StorageArea,
  type StorageConfig,
  type StorageSnapshot,
} from './storage-logic'

type ActionRequest = {
  revision: string
  requestId: string
  action: string
  target: string
  config?: unknown
  title: string
  consequence: string
  expectedRevision?: number
}
type ConfirmRequest = ActionRequest | null
const emptyConfig: StorageConfig = {
  redisHost: '127.0.0.1',
  redisPort: 6379,
  redisMaxBytes: 0,
  quotaBytes: 0,
  diskQuotaBytes: 0,
  publicQuotaBytes: 0,
  ttlSeconds: 0,
  cleanupSeconds: 0,
  watch: false,
  reconcileSeconds: 0,
  concurrency: 1,
  migrationBatchSize: 100,
  retrySeconds: 0,
}
const configFields: {
  key: keyof StorageConfig
  label: string
  unit: string
  kind?: 'text' | 'boolean'
}[] = [
  {
    key: 'redisHost',
    label: 'Redis 主机',
    unit: '仅允许本机地址',
    kind: 'text',
  },
  { key: 'redisPort', label: 'Redis 端口', unit: '1–65535' },
  { key: 'redisMaxBytes', label: 'Redis 上限', unit: '字节' },
  { key: 'quotaBytes', label: '默认租户缓存额度', unit: '字节' },
  { key: 'diskQuotaBytes', label: '默认租户磁盘额度', unit: '字节' },
  { key: 'publicQuotaBytes', label: '公共缓存额度', unit: '字节' },
  { key: 'ttlSeconds', label: '缓存有效期', unit: '秒' },
  { key: 'cleanupSeconds', label: '过期清理间隔', unit: '秒' },
  { key: 'watch', label: '监听文件变化', unit: '保存后生效', kind: 'boolean' },
  { key: 'reconcileSeconds', label: '目录校准周期', unit: '秒' },
  { key: 'concurrency', label: '后台并发数', unit: '任务' },
  { key: 'migrationBatchSize', label: '迁移批次大小', unit: '条' },
  { key: 'retrySeconds', label: '失败重试间隔', unit: '秒' },
]
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : '存储操作失败'
function requestId() {
  // The LAN Console also runs on HTTP, where randomUUID may be unavailable.
  const value = crypto.getRandomValues(new Uint8Array(16))
  value[6] = (value[6]! & 15) | 64
  value[8] = (value[8]! & 63) | 128
  const hex = Array.from(value, (n) => n.toString(16).padStart(2, '0')).join('')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}

function PreviewProgressCards({ snapshot }: { snapshot: StorageSnapshot }) {
  const cache = snapshot.previewCache
  const noQuota =
    cache?.maintenanceStatus === 'no-quota' ||
    snapshot.config.publicQuotaBytes === 0 ||
    snapshot.config.redisMaxBytes === 0
  return (
    <Card>
      <CardHeader>
        <CardTitle>商品套图预热</CardTitle>
        <CardDescription>
          扫描进度只反映本地预览。Redis 在线且额度充足时，系统会定期续期并补回缺失的图片。命中数只统计本次服务启动后的用户读图请求。
        </CardDescription>
        {noQuota && (
          <p className='text-sm text-destructive'>
            公共缓存额度为 0，已暂停图片缓存。调高额度后会自动补回。
          </p>
        )}
        <div className='flex flex-wrap gap-x-6 gap-y-1 pt-2 text-sm tabular-nums'>
          <span>
            Redis 公共命中 {storageMetric(cache?.publicHits)}
          </span>
          <span>
            租户命中 {storageMetric(cache?.tenantHits)}
          </span>
          <span>未命中 {storageMetric(cache?.misses)}</span>
        </div>
        {cache?.tracked != null && (
          <div className='flex flex-wrap gap-x-6 gap-y-1 text-sm tabular-nums text-muted-foreground'>
            <span>纳入维护 {storageMetric(cache.tracked)} 张</span>
            <span>累计续期 {storageMetric(cache.renewed)} 次</span>
            <span>累计补回 {storageMetric(cache.refilled)} 次</span>
            <span>累计暂缓 {storageMetric(cache.deferred)} 次</span>
            <span>
              {snapshot.overview.redis === 'offline'
                ? 'Redis 离线，等待恢复'
                : cache.lastMaintenanceAt
                ? '最近维护 ' + storageTime(cache.lastMaintenanceAt)
                : '暂无维护记录'}
            </span>
          </div>
        )}
      </CardHeader>
      <CardContent className='grid gap-4 lg:grid-cols-2'>
        {(['cover', 'gallery'] as const).map((id) => {
          const row = snapshot.previews?.find((item) => item.id === id)
          return (
            <section key={id} className='rounded-lg border p-4'>
              <div className='flex items-center justify-between gap-2'>
                <h3 className='font-medium'>
                  {id === 'cover' ? '货号封面' : '图库缩略图和展示图'}
                </h3>
                <span className='text-sm text-muted-foreground'>
                  {row?.status === 'completed' ? '扫描完成' : storageLabel(row?.status)}
                </span>
              </div>
              {!row ? (
                <p className='mt-3 text-sm text-muted-foreground'>
                  服务未返回预热信息
                </p>
              ) : (
                row.status !== 'disabled' && (
                  <>
                    <dl className='my-4 grid grid-cols-3 gap-3 text-sm'>
                      {[
                        ['已扫目录', storageMetric(row.visited)],
                        ['生成图片', storageMetric(row.generated)],
                        ['复用图片', storageMetric(row.reused)],
                        ['失败目录', storageMetric(row.failed)],
                        ['跳过图片', storageMetric(row.skipped)],
                        ['容量上限', storageBytes(row.maxBytes)],
                      ].map(([label, value]) => (
                        <div key={label}>
                          <dt className='text-xs text-muted-foreground'>
                            {label}
                          </dt>
                          <dd className='mt-1 font-medium tabular-nums'>
                            {value}
                          </dd>
                        </div>
                      ))}
                    </dl>
                    <p className='text-xs text-muted-foreground'>
                      {row.finishedAt
                        ? '本轮结束 ' + storageTime(row.finishedAt)
                        : row.startedAt
                          ? '开始于 ' + storageTime(row.startedAt)
                          : '尚无扫描时间'}
                    </p>
                  </>
                )
              )}
            </section>
          )
        })}
      </CardContent>
    </Card>
  )
}

export function StoragePage() {
  const [snapshot, setSnapshot] = useState<StorageSnapshot | null>(null)
  const [area, setArea] = useState<StorageArea>('运行概览')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [config, setConfig] = useState<StorageConfig>(emptyConfig)
  const [configDirty, setConfigDirty] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmRequest>(null)
  const [quotaTenant, setQuotaTenant] = useState('')
  const [quotaBytes, setQuotaBytes] = useState(0)
  const [diskQuotaBytes, setDiskQuotaBytes] = useState(0)
  const [migrationTenant, setMigrationTenant] = useState('')
  const [migrationDataset, setMigrationDataset] = useState('media')
  const [search, setSearch] = useState('')
  const revision = useRef<string | null>(null)
  const generation = useRef(0)
  const suspended = configDirty || !!confirm || !!quotaTenant || busy
  const invalidateLoad = useCallback(() => {
    generation.current++
  }, [])
  const load = useCallback(async (discardDraft = false) => {
    const ticket = ++generation.current
    try {
      let tag: string | null = null
      const data = await api<StorageSnapshot>('/api/baoluo/storage', {
        onRevision: (value) => {
          tag = value
        },
      })
      if (generation.current !== ticket) return
      revision.current = tag
      setSnapshot(data)
      setConfig(data.config)
      setError('')
      if (discardDraft) setConfigDirty(false)
    } catch (cause) {
      if (generation.current !== ticket) return
      revision.current = null
      setError(errorText(cause))
    } finally {
      if (generation.current === ticket) setLoading(false)
    }
  }, [])
  useEffect(() => {
    if (suspended) return
    void load()
    const timer = window.setInterval(() => {
      if (
        ['运行概览', '公共索引', '数据迁移', '缓存管理'].includes(area) &&
        !document.hidden
      )
        void load()
    }, 15000)
    return () => {
      invalidateLoad()
      window.clearInterval(timer)
    }
  }, [area, invalidateLoad, load, suspended])
  const tenantRows = useMemo(
    () =>
      (snapshot?.tenants ?? []).filter((row) =>
        row.id.toLowerCase().includes(search.toLowerCase())
      ),
    [snapshot, search]
  )
  function ask(
    action: string,
    target: string,
    title: string,
    consequence: string,
    payload?: { config?: unknown; expectedRevision?: number }
  ) {
    if (!revision.current) {
      toast.error('请先刷新存储状态，取得有效版本')
      return
    }
    setConfirm({
      action,
      target,
      title,
      consequence,
      revision: revision.current,
      requestId: requestId(),
      ...payload,
    })
  }
  async function execute(request: ActionRequest) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await api<{ taskId?: string | null; status?: string }>(
        '/api/baoluo/storage/actions',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'if-match': request.revision,
          },
          body: JSON.stringify({
            action: request.action,
            target: request.target,
            ...(request.expectedRevision == null
              ? {}
              : { expectedRevision: request.expectedRevision }),
            ...(request.config ? { config: request.config } : {}),
            requestId: request.requestId,
            ...(confirmedStorageActions.has(request.action)
              ? { confirmed: true }
              : {}),
          }),
        }
      )
      toast.success(
        `请求已受理${result.status ? ` · ${result.status}` : ''}${result.taskId ? ` · 任务 ${result.taskId}` : ''}`
      )
      if (request.action === 'config.update') {
        revision.current = null
        setConfigDirty(false)
      }
    } catch (cause) {
      const conflict = cause instanceof ApiError && isConflictStatus(cause.status)
      if (conflict) revision.current = null
      const message = conflict ? conflictRefreshMessage() : errorText(cause)
      setError(message)
      toast.error(message)
    } finally {
      setBusy(false)
      setConfirm(null)
    }
  }
  function setConfigValue(key: keyof StorageConfig, value: string | boolean) {
    invalidateLoad()
    setLoading(false)
    setConfig((current) => ({
      ...current,
      [key]:
        key === 'redisHost'
          ? (value as string)
          : key === 'watch'
            ? (value as boolean)
            : Number(value),
    }))
    setConfigDirty(true)
  }
  function saveConfig() {
    const numbers = configFields
      .filter((field) => field.kind !== 'text' && field.kind !== 'boolean')
      .map((field) => config[field.key])
    if (
      !config.redisHost.trim() ||
      !['127.0.0.1', 'localhost', '::1'].includes(config.redisHost.trim()) ||
      !Number.isSafeInteger(config.redisPort) ||
      config.redisPort < 1 ||
      config.redisPort > 65535 ||
      numbers.some(
        (value) =>
          typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0
      )
    ) {
      toast.error('请检查本机 Redis 地址、端口和非负整数配置')
      return
    }
    if (!snapshot) return
    ask(
      'config.update',
      'system',
      '确认保存存储配置',
      '完整配置将应用于公共服务和后续租户请求。保存会使用当前版本号，冲突时需刷新后重新确认。',
      { config, expectedRevision: snapshot.revision }
    )
  }
  function quotaSave() {
    if (!snapshot || !quotaTenant) return
    if (
      ![quotaBytes, diskQuotaBytes].every(
        (value) => Number.isSafeInteger(value) && value >= 0
      )
    ) {
      toast.error('额度必须是非负整数')
      return
    }
    ask(
      'tenant.quota.set',
      quotaTenant,
      '确认调整租户额度',
      '新的缓存和磁盘上限会影响此租户后续的存储写入。',
      {
        config: { quotaBytes, diskQuotaBytes },
        expectedRevision: snapshot.revision,
      }
    )
    setQuotaTenant('')
  }
  const actionButton = (
    label: string,
    action: string,
    target: string,
    title: string,
    consequence: string,
    variant: 'default' | 'outline' | 'destructive' = 'outline'
  ) => (
    <Button
      size='sm'
      variant={variant}
      disabled={busy}
      onClick={() =>
        ask(action, target, title, consequence, {
          expectedRevision: snapshot?.revision,
        })
      }
    >
      {label}
    </Button>
  )
  return (
    <div className='space-y-5 p-4 md:p-6'>
      <header className='flex flex-wrap items-start justify-between gap-3'>
        <div>
          <h1 className='text-2xl font-semibold'>统一存储管理</h1>
          <p className='mt-1 text-sm text-muted-foreground'>
            指标只显示存储服务最近返回的采样值。未采样项目显示“未知”，写操作受版本校验和权限控制。
          </p>
        </div>
        <Button
          variant='outline'
          disabled={loading || busy}
          onClick={() => {
            if (
              configDirty &&
              !window.confirm('刷新会丢弃未保存的存储配置修改。继续吗？')
            )
              return
            setLoading(true)
            setError('')
            void load(configDirty)
          }}
        >
          <RefreshCw className={loading ? 'animate-spin' : ''} />
          刷新
        </Button>
      </header>
      <nav aria-label='存储管理区域' className='flex flex-wrap gap-2'>
        {storageAreas.map((item) => (
          <Button
            key={item}
            variant={area === item ? 'default' : 'outline'}
            size='sm'
            onClick={() => setArea(item)}
          >
            {item}
          </Button>
        ))}
      </nav>
      {error && (
        <div
          role='alert'
          className='rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm'
        >
          存储状态或操作未成功：{error}。请检查 Gateway
          与统一存储服务状态。页面不会用本地数据代替实时结果。
        </div>
      )}
      {!snapshot && (
        <Card>
          <CardContent className='p-6 text-sm text-muted-foreground'>
            {loading ? '正在读取存储服务状态…' : '存储状态暂不可用。'}
          </CardContent>
        </Card>
      )}
      {snapshot && area === '运行概览' && (
        <div className='space-y-4'>
          <Card>
            <CardHeader>
              <CardTitle>运行概览</CardTitle>
              <CardDescription>
                最近采样：{storageTime(snapshot.sampledAt)} · 版本{' '}
                {snapshot.revision} ·{' '}
                {snapshot.overview.degraded == null
                  ? '降级状态未知'
                  : snapshot.overview.degraded
                    ? '正在降级'
                    : '未降级'}
              </CardDescription>
            </CardHeader>
            <CardContent className='grid gap-3 sm:grid-cols-2 xl:grid-cols-4'>
              {[
                ['存储服务', storageLabel(snapshot.overview.status)],
                ['Redis', storageLabel(snapshot.overview.redis)],
                ['SQLite 占用', storageBytes(snapshot.overview.sqliteBytes)],
                ['磁盘剩余', storageBytes(snapshot.overview.freeBytes)],
                ['缓存命中率', storagePercent(snapshot.overview.hitRate)],
                [
                  '查询耗时',
                  snapshot.overview.queryMs == null
                    ? '未知'
                    : `${snapshot.overview.queryMs} ms`,
                ],
                [
                  '公共索引',
                  storageMetric(
                    snapshot.publicIndexes.length &&
                      snapshot.publicIndexes.every((row) => row.count != null)
                      ? snapshot.publicIndexes.reduce(
                          (sum, row) => sum + (row.count ?? 0),
                          0
                        )
                      : null
                  ),
                ],
                ['租户数', String(snapshot.tenants.length)],
              ].map(([label, value]) => (
                <div key={label} className='rounded-lg border p-3'>
                  <p className='text-xs text-muted-foreground'>{label}</p>
                  <p className='mt-1 text-lg font-semibold'>{value}</p>
                </div>
              ))}
            </CardContent>
          </Card>
          <PreviewProgressCards snapshot={snapshot} />
          <Card>
            <CardHeader>
              <CardTitle>近期异常</CardTitle>
              <CardDescription>服务端返回的异常摘要</CardDescription>
            </CardHeader>
            <CardContent>
              {snapshot.overview.errors.length ? (
                <ul className='list-disc space-y-1 pl-5 text-sm'>
                  {snapshot.overview.errors.map((item, index) => (
                    <li key={`${index}-${item}`}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p className='text-sm text-muted-foreground'>
                  没有返回异常记录
                </p>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>存储操作记录</CardTitle>
              <CardDescription>操作者、动作、对象和服务端结果</CardDescription>
            </CardHeader>
            <CardContent className='overflow-auto'>
              <table className='w-full min-w-[640px] text-left text-sm'>
                <thead>
                  <tr>
                    <th className='p-2'>时间</th>
                    <th>操作人</th>
                    <th>动作</th>
                    <th>对象</th>
                    <th>结果</th>
                  </tr>
                </thead>
                <tbody>
                  {(snapshot.operations ?? []).map((row, index) => (
                    <tr
                      key={`${row.taskId ?? row.ts ?? row.started}-${index}`}
                      className='border-t'
                    >
                      <td className='p-2'>
                        {storageTime(row.started ?? row.ts)}
                      </td>
                      <td>{row.actor}</td>
                      <td>{row.action}</td>
                      <td>{row.target}</td>
                      <td>{row.summary ?? row.status ?? '未知'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!snapshot.operations?.length && (
                <p className='py-3 text-sm text-muted-foreground'>
                  没有存储操作记录
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      )}
      {snapshot && area === '公共索引' && (
        <Card>
          <CardHeader>
            <CardTitle>公共索引</CardTitle>
            <CardDescription>数量、状态和进度来自存储服务。</CardDescription>
          </CardHeader>
          <CardContent className='overflow-auto'>
            <table className='w-full min-w-[880px] text-left text-sm'>
              <thead>
                <tr>
                  <th className='p-2'>来源</th>
                  <th>数量</th>
                  <th>状态</th>
                  <th>进度</th>
                  <th>更新时间</th>
                  <th>任务</th>
                  <th>错误</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.publicIndexes.map((row) => (
                  <tr key={row.id} className='border-t'>
                    <td className='p-2'>{row.id}</td>
                    <td>{storageMetric(row.count)}</td>
                    <td>{storageLabel(row.status)}</td>
                    <td>
                      {row.progress == null ? '未知' : `${row.progress}%`}
                    </td>
                    <td>{storageTime(row.updatedAt)}</td>
                    <td>{storageMetric(row.taskId)}</td>
                    <td>{storageMetric(row.error)}</td>
                    <td className='space-x-1'>
                      {actionButton(
                        '增量刷新',
                        'index.refresh',
                        row.id,
                        '确认增量刷新公共索引',
                        '扫描指定来源的变更并更新索引。'
                      )}
                      {actionButton(
                        '完整重建',
                        'index.rebuild',
                        row.id,
                        '确认完整重建公共索引',
                        '会重新生成指定来源索引，任务可能持续一段时间。',
                        'destructive'
                      )}
                      {row.taskId &&
                        row.status === 'running' &&
                        actionButton(
                          '暂停',
                          'task.pause',
                          row.taskId,
                          '确认暂停索引任务',
                          '任务将在持久化断点处暂停。'
                        )}
                      {row.taskId &&
                        row.status === 'paused' &&
                        actionButton(
                          '继续',
                          'task.resume',
                          row.taskId,
                          '确认继续索引任务',
                          '任务将从持久化断点继续。'
                        )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!snapshot.publicIndexes.length && (
              <p className='py-4 text-sm text-muted-foreground'>
                存储服务尚未返回公共索引来源
              </p>
            )}
          </CardContent>
        </Card>
      )}
      {snapshot && area === '租户存储' && (
        <Card>
          <CardHeader>
            <CardTitle>租户使用与授权额度</CardTitle>
            <CardDescription>
              额度修改仅作用于选定租户。缓存清理会保留原件和迁移记录。
            </CardDescription>
            <Input
              aria-label='筛选租户'
              placeholder='按租户 ID 筛选'
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </CardHeader>
          <CardContent className='overflow-auto'>
            <table className='w-full min-w-[1050px] text-left text-sm'>
              <thead>
                <tr>
                  <th className='p-2'>租户</th>
                  <th>素材</th>
                  <th>任务</th>
                  <th>SQLite</th>
                  <th>缓存使用 / 额度</th>
                  <th>磁盘使用 / 额度</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {tenantRows.map((row) => (
                  <tr key={row.id} className='border-t'>
                    <td className='p-2'>{row.id}</td>
                    <td>{storageMetric(row.mediaCount)}</td>
                    <td>{storageMetric(row.jobCount)}</td>
                    <td>{storageBytes(row.sqliteBytes)}</td>
                    <td>
                      {storageBytes(row.cacheBytes)} /{' '}
                      {storageBytes(row.quotaBytes)}
                    </td>
                    <td>
                      {storageBytes(row.diskCacheBytes)} /{' '}
                      {storageBytes(row.diskQuotaBytes)}
                    </td>
                    <td className='space-x-1'>
                      <Button
                        size='sm'
                        variant='outline'
                        disabled={busy}
                        onClick={() => {
                          setQuotaTenant(row.id)
                          setQuotaBytes(
                            row.quotaBytes ?? snapshot.config.quotaBytes
                          )
                          setDiskQuotaBytes(
                            row.diskQuotaBytes ?? snapshot.config.diskQuotaBytes
                          )
                        }}
                      >
                        调整额度
                      </Button>
                      {actionButton(
                        '恢复默认',
                        'tenant.quota.reset',
                        row.id,
                        '确认恢复默认额度',
                        '租户将使用系统配置的默认缓存与磁盘额度。'
                      )}
                      {actionButton(
                        '清理缓存',
                        'tenant.cache.clear',
                        row.id,
                        '确认清理租户缓存',
                        '清理此租户的 Redis 查询缓存与专用媒体预览，保留原件、迁移记录，不影响其他租户。',
                        'destructive'
                      )}
                      {actionButton(
                        '重建索引',
                        'tenant.index.rebuild',
                        row.id,
                        '确认重建租户索引',
                        '完整重建该租户的衍生索引，可能持续一段时间。'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}
      {snapshot && area === '缓存管理' && (
        <div className='space-y-4'>
          <Card>
            <CardHeader>
              <CardTitle>缓存状态与使用</CardTitle>
              <CardDescription>
                清理请求由服务端处理并记录任务，不代表清理已完成。
              </CardDescription>
            </CardHeader>
            <CardContent className='overflow-auto'>
              <table className='w-full min-w-[700px] text-left text-sm'>
                <thead>
                  <tr>
                    <th className='p-2'>范围</th>
                    <th>状态</th>
                    <th>占用</th>
                    <th>命中</th>
                    <th>未命中</th>
                    <th>淘汰</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.cache.map((row) => (
                    <tr key={row.id} className='border-t'>
                      <td className='p-2'>{row.id}</td>
                      <td>{storageLabel(row.status)}</td>
                      <td>{storageBytes(row.bytes)}</td>
                      <td>{storageMetric(row.hits)}</td>
                      <td>{storageMetric(row.misses)}</td>
                      <td>{storageMetric(row.evictions)}</td>
                      <td>
                        {actionButton(
                          '清理此范围',
                          'cache.scope.clear',
                          row.id,
                          '确认按范围清理缓存',
                          `清理 ${row.id} 范围中的缓存条目。权威数据不会删除。`,
                          'destructive'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!snapshot.cache.length && (
                <p className='py-4 text-sm text-muted-foreground'>
                  没有缓存采样
                </p>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>全局缓存操作</CardTitle>
              <CardDescription>操作受权限校验和二次确认保护</CardDescription>
            </CardHeader>
            <CardContent>
              {actionButton(
                '清理全局过期项',
                'cache.expired.clear',
                'global',
                '确认清理已过期缓存',
                '删除已经过期的缓存条目，不触及权威数据或操作记录。',
                'destructive'
              )}{' '}
              <span className='ml-3 text-sm text-muted-foreground'>
                只提交清理请求，完成状态以服务端任务记录为准。
              </span>
            </CardContent>
          </Card>
        </div>
      )}
      {snapshot && area === '数据迁移' && (
        <div className='space-y-4'>
          <Card>
            <CardHeader>
              <CardTitle>开始迁移</CardTitle>
              <CardDescription>
                复制和核对完成后仍需单独确认切换。
              </CardDescription>
            </CardHeader>
            <CardContent className='flex flex-wrap gap-2'>
              <select
                aria-label='选择租户'
                className='h-9 rounded-md border bg-background px-3'
                value={migrationTenant}
                onChange={(event) => setMigrationTenant(event.target.value)}
              >
                <option value=''>选择租户</option>
                {snapshot.tenants.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.id}
                  </option>
                ))}
              </select>
              <select
                aria-label='选择数据集'
                className='h-9 rounded-md border bg-background px-3'
                value={migrationDataset}
                onChange={(event) => setMigrationDataset(event.target.value)}
              >
                <option value='media'>个人素材元数据</option>
                <option value='jobs'>商品套图任务历史</option>
              </select>
              <Button
                disabled={!migrationTenant || busy}
                onClick={() =>
                  ask(
                    'migration.start',
                    `${migrationTenant}:${migrationDataset}`,
                    '确认开始数据迁移',
                    `为 ${migrationTenant} 复制 ${migrationDataset} 数据集。旧存储继续服务，切换需单独确认。`
                  )
                }
              >
                开始迁移
              </Button>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>迁移任务</CardTitle>
            </CardHeader>
            <CardContent className='overflow-auto'>
              <table className='w-full min-w-[950px] text-left text-sm'>
                <thead>
                  <tr>
                    <th className='p-2'>任务</th>
                    <th>租户</th>
                    <th>数据集</th>
                    <th>状态</th>
                    <th>进度</th>
                    <th>断点</th>
                    <th>备份</th>
                    <th>可回退</th>
                    <th>错误</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.migrations.map((row) => (
                    <tr key={row.id} className='border-t'>
                      <td className='p-2'>{row.id}</td>
                      <td>{row.tenantId}</td>
                      <td>{row.dataset}</td>
                      <td>{storageLabel(row.status)}</td>
                      <td>
                        {row.progress == null ? '未知' : `${row.progress}%`}
                      </td>
                      <td>{storageMetric(row.checkpoint)}</td>
                      <td>{storageMetric(row.backup)}</td>
                      <td>{storageMetric(row.rollbackReady)}</td>
                      <td>{storageMetric(row.error)}</td>
                      <td className='space-x-1'>
                        {row.status === 'running' &&
                          actionButton(
                            '暂停',
                            'migration.pause',
                            row.id,
                            '确认暂停迁移',
                            '持久化当前断点并暂停复制。'
                          )}
                        {row.status === 'paused' &&
                          actionButton(
                            '继续',
                            'migration.resume',
                            row.id,
                            '确认继续迁移',
                            '从持久化断点继续复制。'
                          )}
                        {row.status === 'failed' &&
                          actionButton(
                            '重试',
                            'migration.retry',
                            row.id,
                            '确认重试迁移',
                            '重试可能清空尚未启用的迁移副本并从头复制。要从断点继续，请选择“继续”。'
                          )}
                        {actionButton(
                          '重新验证',
                          'migration.verify',
                          row.id,
                          '确认重新验证迁移',
                          '重新核对指定迁移的数据与附件状态。'
                        )}
                        {row.verified &&
                          actionButton(
                            '切换',
                            'migration.switch',
                            row.id,
                            '确认切换到新存储',
                            '切换受影响业务写入目标。服务端会检查验证及写入保护条件。',
                            'destructive'
                          )}
                        {row.rollbackReady &&
                          actionButton(
                            '回退',
                            'migration.rollback',
                            row.id,
                            '确认回退到旧存储',
                            '请求受保护的回退。服务端将检查回写、并发变更及备份条件。',
                            'destructive'
                          )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!snapshot.migrations.length && (
                <p className='py-4 text-sm text-muted-foreground'>
                  没有迁移任务
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      )}
      {snapshot && area === '系统配置' && (
        <Card>
          <CardHeader>
            <CardTitle>系统配置</CardTitle>
            <CardDescription>
              保存时提交完整 13 项配置，并使用快照版本进行冲突校验。Redis
              仅允许本机地址。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className='grid gap-4 sm:grid-cols-2 xl:grid-cols-3'>
              {configFields.map((field) => (
                <label key={field.key} className='grid gap-1.5 text-sm'>
                  <span>
                    {field.label}{' '}
                    <span className='text-xs text-muted-foreground'>
                      {field.unit}
                    </span>
                  </span>
                  {field.kind === 'boolean' ? (
                    <input
                      type='checkbox'
                      disabled={busy || loading}
                      checked={config.watch}
                      onChange={(event) =>
                        setConfigValue('watch', event.target.checked)
                      }
                      className='h-4 w-4'
                    />
                  ) : (
                    <Input
                      type={field.kind === 'text' ? 'text' : 'number'}
                      disabled={busy || loading}
                      min={0}
                      max={field.key === 'redisPort' ? 65535 : undefined}
                      value={config[field.key] as string | number}
                      onChange={(event) =>
                        setConfigValue(field.key, event.target.value)
                      }
                    />
                  )}
                </label>
              ))}
            </div>
            <div className='mt-5 flex items-center gap-3'>
              <Button disabled={busy || !configDirty} onClick={saveConfig}>
                保存配置
              </Button>
              <span className='text-xs text-muted-foreground'>
                并发、额度、重试和迁移批次参数会影响后台负载。
              </span>
            </div>
          </CardContent>
        </Card>
      )}
      {quotaTenant && (
        <div
          role='dialog'
          aria-modal='true'
          aria-label='调整租户额度'
          className='fixed inset-0 z-50 grid place-items-center bg-black/50 p-4'
        >
          <Card className='w-full max-w-md'>
            <CardHeader>
              <CardTitle>调整租户额度</CardTitle>
              <CardDescription>
                租户 {quotaTenant}。数值以字节计。
              </CardDescription>
            </CardHeader>
            <CardContent className='space-y-3'>
              <label className='grid gap-1 text-sm'>
                缓存额度
                <Input
                  type='number'
                  min={0}
                  value={quotaBytes}
                  onChange={(event) =>
                    setQuotaBytes(Number(event.target.value))
                  }
                />
              </label>
              <label className='grid gap-1 text-sm'>
                磁盘额度
                <Input
                  type='number'
                  min={0}
                  value={diskQuotaBytes}
                  onChange={(event) =>
                    setDiskQuotaBytes(Number(event.target.value))
                  }
                />
              </label>
              <div className='flex justify-end gap-2'>
                <Button variant='outline' onClick={() => setQuotaTenant('')}>
                  取消
                </Button>
                <Button onClick={quotaSave}>继续确认</Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
      {confirm && (
        <div
          role='dialog'
          aria-modal='true'
          aria-label={confirm.title}
          className='fixed inset-0 z-[60] grid place-items-center bg-black/50 p-4'
        >
          <Card className='w-full max-w-lg'>
            <CardHeader>
              <CardTitle>{confirm.title}</CardTitle>
              <CardDescription>{confirm.consequence}</CardDescription>
            </CardHeader>
            <CardContent>
              <p className='mb-4 text-sm'>
                对象：<code>{confirm.target}</code> · revision：
                {confirm.expectedRevision ?? snapshot?.revision ?? '未采样'}
              </p>
              <div className='flex justify-end gap-2'>
                <Button
                  variant='outline'
                  disabled={busy}
                  onClick={() => setConfirm(null)}
                >
                  取消
                </Button>
                <Button
                  variant={
                    confirmedStorageActions.has(confirm.action)
                      ? 'destructive'
                      : 'default'
                  }
                  disabled={busy}
                  onClick={() =>
                    void execute({
                      ...confirm,
                      expectedRevision:
                        confirm.expectedRevision ?? snapshot?.revision,
                    })
                  }
                >
                  {busy ? '提交中…' : '确认提交请求'}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  )
}
