export interface StorageOverview {
  status: string | null
  redis: string | null
  sqliteBytes: number | null
  freeBytes: number | null
  hitRate: number | null
  queryMs: number | null
  degraded: boolean | null
  errors: string[]
}
export interface PublicIndex {
  id: string
  count: number | null
  updatedAt: string | null
  status: string | null
  progress: number | null
  error: string | null
  taskId: string | null
}
export interface TenantStorage {
  id: string
  mediaCount: number | null
  jobCount: number | null
  sqliteBytes: number | null
  cacheBytes: number | null
  diskCacheBytes: number | null
  quotaBytes: number | null
  diskQuotaBytes: number | null
}
export interface StorageCache {
  id: string
  bytes: number | null
  hits: number | null
  misses: number | null
  evictions: number | null
  status: string | null
}
export interface StorageMigration {
  id: string
  tenantId: string
  dataset: string
  status: string | null
  checkpoint: string | null
  progress: number | null
  error: string | null
  verified: boolean | null
  backup: boolean | null
  rollbackReady: boolean | null
}
export interface StorageConfig {
  redisHost: string
  redisPort: number
  redisMaxBytes: number
  quotaBytes: number
  diskQuotaBytes: number
  publicQuotaBytes: number
  ttlSeconds: number
  cleanupSeconds: number
  watch: boolean
  reconcileSeconds: number
  concurrency: number
  migrationBatchSize: number
  retrySeconds: number
}
export interface StorageOperation {
  actor: string
  action: string
  target: string
  started?: number
  taskId?: string | null
  status?: string | null
  ts?: string
  summary?: string
}
export interface PreviewProgress {
  id: 'cover' | 'gallery'
  status: string
  visited?: number
  generated?: number
  reused?: number
  skipped?: number
  failed?: number
  maxBytes?: number
  startedAt?: string | null
  finishedAt?: string | null
}
export interface StorageSnapshot {
  revision: number
  sampledAt: string | null
  overview: StorageOverview
  publicIndexes: PublicIndex[]
  previews?: PreviewProgress[]
  previewCache?: {
    publicHits: number
    tenantHits: number
    misses: number
    maintenanceStatus?: 'no-quota' | 'offline' | 'idle' | 'tracking'
    tracked?: number
    renewed?: number
    refilled?: number
    deferred?: number
    lastMaintenanceAt?: string | null
  } | null
  tenants: TenantStorage[]
  cache: StorageCache[]
  migrations: StorageMigration[]
  config: StorageConfig
  operations?: StorageOperation[]
}
export const confirmedStorageActions = new Set([
  'index.rebuild',
  'tenant.quota.set',
  'tenant.quota.reset',
  'tenant.cache.clear',
  'tenant.index.rebuild',
  'cache.expired.clear',
  'cache.scope.clear',
  'migration.start',
  'migration.switch',
  'migration.rollback',
  'config.update',
])
export function storageBytes(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value < 0) return '未知'
  if (value < 1024) return `${value} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let amount = value,
    index = -1
  do {
    amount /= 1024
    index++
  } while (amount >= 1024 && index < units.length - 1)
  return `${amount.toFixed(amount >= 100 ? 0 : amount >= 10 ? 1 : 2)} ${units[index]}`
}
export function storagePercent(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value)
    ? '未知'
    : `${(value * 100).toFixed(1)}%`
}
export function storageTime(value: string | number | null | undefined): string {
  if (value == null || value === '') return '未知'
  const date = new Date(typeof value === 'number' ? value : value)
  return Number.isNaN(date.valueOf())
    ? '未知'
    : date.toLocaleString('zh-CN', { hour12: false })
}
export function storageLabel(value: string | null | undefined): string {
  if (!value) return '未知'
  const labels: Record<string, string> = {
    online: '在线',
    offline: '离线',
    connected: '已连接',
    disconnected: '未连接',
    queued: '排队中',
    disabled: '未开启',
    waiting: '等待索引',
    retrying: '等待重试',
    'no-sources': '暂无商品目录',
    running: '运行中',
    active: '运行中',
    copying: '正在复制',
    paused: '已暂停',
    interrupted: '已中断',
    failed: '失败',
    error: '异常',
    completed: '已完成',
    copied: '已复制',
    verified: '已核验',
    ready: '就绪',
    switched: '已切换',
    'rolled-back': '已回退',
    degraded: '降级',
    healthy: '正常',
  }
  return labels[value.toLowerCase()] ?? value
}
export function storageMetric(
  value: string | number | boolean | null | undefined
): string {
  if (value == null || (typeof value === 'number' && !Number.isFinite(value)))
    return '未知'
  return typeof value === 'boolean' ? (value ? '是' : '否') : String(value)
}
export const storageAreas = [
  '运行概览',
  '公共索引',
  '租户存储',
  '缓存管理',
  '数据迁移',
  '系统配置',
] as const
export type StorageArea = (typeof storageAreas)[number]
