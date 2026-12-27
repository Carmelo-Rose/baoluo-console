/** Signed Console requests are the sole admin client of the independent publisher. */
import { readFileSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import { appendAudit } from './admin-audit.ts'
import { isConsoleAdmin } from './admin-principal.ts'
import { storageEndpoint, type GatewayConfig } from './config.ts'
import { isSessionPrincipalId } from './users.ts'

export class UnifiedStorageError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

type Fields = Record<string, unknown>
const MAX_RESPONSE = 2 * 1024 * 1024
const actions = new Set([
  'index.refresh', 'index.rebuild', 'task.pause', 'task.resume',
  'tenant.quota.set', 'tenant.quota.reset', 'tenant.cache.clear', 'tenant.index.rebuild',
  'cache.expired.clear', 'cache.scope.clear', 'migration.start', 'migration.pause', 'migration.resume',
  'migration.retry', 'migration.verify', 'migration.switch', 'migration.rollback', 'config.update',
])
const withoutConfirmation = new Set(['index.refresh', 'task.pause', 'task.resume', 'migration.verify',
  'migration.pause', 'migration.resume', 'migration.retry'])
const quotas = ['quotaBytes', 'diskQuotaBytes']
const tuning = ['redisHost', 'redisPort', 'redisMaxBytes', ...quotas, 'publicQuotaBytes', 'ttlSeconds',
  'cleanupSeconds', 'watch', 'reconcileSeconds', 'concurrency', 'migrationBatchSize', 'retrySeconds']

function record(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

// Partial settings would cause DSH to reset the omitted fields to defaults.
function validConfig(value: unknown, quotaOnly: boolean): boolean {
  const fields = quotaOnly ? quotas : tuning
  if (!record(value) || Object.keys(value).length !== fields.length) return false
  return fields.every(key => {
    const item = value[key]
    if (key === 'watch') return typeof item === 'boolean'
    if (key === 'redisHost') return item === '127.0.0.1' || item === 'localhost' || item === '::1'
    if (key === 'redisPort') return integer(item, 1, 65535)
    if (key === 'concurrency') return integer(item, 1, 16)
    if (key === 'migrationBatchSize') return integer(item, 1, 5000)
    if (key.endsWith('Seconds')) return integer(item, 1, 86400 * 30)
    return integer(item)
  })
}

function command(raw: Fields | undefined, actor: string) {
  const { action, target, expectedRevision, config, requestId, confirmed } = raw ?? {}
  if (typeof action !== 'string' || !actions.has(action) || typeof target !== 'string'
    || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}(?::(?:media|jobs))?$/u.test(target)
    || action.startsWith('migration.') !== target.includes(':')
    || (action === 'config.update' && target !== 'system')) {
    throw new UnifiedStorageError(400, '存储操作或目标无效')
  }
  if ((action === 'config.update' || action.startsWith('tenant.quota.')) && expectedRevision === undefined) {
    throw new UnifiedStorageError(428, '请刷新存储配置后重试')
  }
  if ((expectedRevision !== undefined && !integer(expectedRevision))
    || (requestId !== undefined && (typeof requestId !== 'string' || !isSessionPrincipalId(requestId)))
    || (confirmed !== undefined && typeof confirmed !== 'boolean')) {
    throw new UnifiedStorageError(400, '存储版本号、请求标识或确认参数无效')
  }
  if (!withoutConfirmation.has(action) && confirmed !== true) throw new UnifiedStorageError(400, '此操作需要二次确认')
  if (action === 'config.update' || action === 'tenant.quota.set') {
    if (!validConfig(config, action === 'tenant.quota.set')) throw new UnifiedStorageError(400, '存储配置不完整或超出允许范围')
  } else if (config !== undefined) throw new UnifiedStorageError(400, '此操作不接受配置参数')
  return { action, target, actor, expectedRevision, config, requestId, confirmed }
}

function requireConsole(actor: string) {
  if (!isConsoleAdmin(actor)) throw new UnifiedStorageError(404, '未知管理操作')
}

const conflicts = new Map([
  ['Settings changed. Refresh before saving.', '存储配置已变更，请刷新后重试'],
  ['A verified rollback rehearsal is required before cutover', '切换前必须通过回退演练'],
  ['Dataset recovery prerequisites are incomplete', '请先确认备份、数据核验和回退条件'],
  ['Cache cleanup incomplete. Check Redis and preview storage before retrying.', '清理未完成，请检查 Redis 和预览缓存'],
  ['Request identifier already in use', '请求标识已用于其他操作'],
])

async function call(config: GatewayConfig, body?: ReturnType<typeof command>): Promise<Fields> {
  const storage = config.unifiedStorage
  if (!storage?.enabled) throw new UnifiedStorageError(503, '统一存储管理尚未启用')
  const endpoint = storageEndpoint(storage.url)
  let token: string
  try { token = readFileSync(storage.tokenFile, 'utf8').trim() }
  catch { throw new UnifiedStorageError(503, '统一存储管理凭据不可用') }
  if (!/^[!-~]{32,}$/u.test(token)) throw new UnifiedStorageError(503, '统一存储管理凭据无效')
  try {
    // One direct loopback connection. No ambient fetch dispatcher, proxies or redirects.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        agent: false, hostname: '127.0.0.1', port: endpoint.port || 80,
        method: body ? 'POST' : 'GET', path: body ? '/v1/storage/actions' : '/v1/storage',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
      }, resolve)
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response) {
      size += chunk.length
      if (size > MAX_RESPONSE) throw new UnifiedStorageError(502, '统一存储服务响应过大')
      chunks.push(chunk)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    if (text.includes(token)) throw new UnifiedStorageError(502, '统一存储服务响应无效')
    const data: unknown = JSON.parse(text)
    if (!record(data)) throw new UnifiedStorageError(502, '统一存储服务响应无效')
    if (response.statusCode === 409) throw new UnifiedStorageError(409,
      conflicts.get(typeof data.error === 'string' ? data.error : '') ?? '存储状态有变化，请刷新后核对操作条件')
    if (response.statusCode === 400) throw new UnifiedStorageError(400, '统一存储服务拒绝了此请求')
    if (response.statusCode === 503) throw new UnifiedStorageError(503, '统一存储服务暂不可用')
    if (response.statusCode !== 200) throw new UnifiedStorageError(502, '请检查统一存储服务地址和管理凭据')
    return data
  } catch (error) {
    if (error instanceof UnifiedStorageError) throw error
    if (error instanceof SyntaxError) throw new UnifiedStorageError(502, '统一存储服务响应无效')
    throw new UnifiedStorageError(503, '统一存储服务暂不可用，请刷新核对状态')
  }
}

// Keep credentials, internal paths and new service-only fields out of the browser.
function pick(value: unknown, keys: string[]): Fields {
  if (!record(value)) throw new UnifiedStorageError(502, '统一存储服务响应无效')
  return Object.fromEntries(keys.map(key => [key, value[key]]).filter(([, item]) =>
    item === null || ['string', 'number', 'boolean'].includes(typeof item)))
}

function rows(value: unknown, keys: string[]): Fields[] {
  if (!Array.isArray(value)) throw new UnifiedStorageError(502, '统一存储服务响应无效')
  return value.map(row => pick(row, keys))
}

export async function readUnifiedStorage(config: GatewayConfig, actor: string) {
  requireConsole(actor)
  const data = await call(config)
  const overview = data.overview
  if (!integer(data.revision) || !record(overview) || !validConfig(data.config, false)) {
    throw new UnifiedStorageError(502, '统一存储服务配置响应无效')
  }
  return {
    ...pick(data, ['revision', 'sampledAt']),
    overview: {
      ...pick(overview, ['status', 'redis', 'sqliteBytes', 'freeBytes', 'hitRate', 'queryMs', 'degraded']),
      errors: Array.isArray(overview.errors) ? overview.errors.filter(item => typeof item === 'string') : [],
    },
    config: pick(data.config, tuning),
    previewCache: data.previewCache ? pick(data.previewCache, [
      'publicHits', 'tenantHits', 'misses', 'maintenanceStatus', 'tracked', 'renewed', 'refilled', 'deferred', 'lastMaintenanceAt',
    ]) : null,
    previews: rows(data.previews ?? [], ['id', 'status', 'maxBytes', 'startedAt', 'finishedAt',
      'visited', 'generated', 'reused', 'failed', 'skipped']),
    publicIndexes: rows(data.publicIndexes, ['id', 'count', 'updatedAt', 'status', 'progress', 'error', 'taskId']),
    tenants: rows(data.tenants, ['id', 'mediaCount', 'jobCount', 'sqliteBytes', 'cacheBytes', 'diskCacheBytes', ...quotas]),
    cache: rows(data.cache, ['id', 'bytes', 'hits', 'misses', 'evictions', 'status']),
    migrations: rows(data.migrations, ['id', 'tenantId', 'dataset', 'status', 'checkpoint', 'progress', 'count',
      'error', 'verified', 'backup', 'rollbackReady', 'taskId', 'sampledAt']),
    operations: rows(data.operations, ['ts', 'actor', 'action', 'target', 'started', 'taskId', 'status', 'summary']),
  }
}

export async function performUnifiedStorageAction(config: GatewayConfig, actor: string, raw: Fields | undefined) {
  requireConsole(actor)
  const input = command(raw, actor)
  const entry = { actor, action: 'storage.action' as const, target: input.target }
  try {
    const result = await call(config, input)
    const { status, taskId } = result
    if (typeof status !== 'string' || typeof taskId !== 'string' || !isSessionPrincipalId(taskId)
      || !/^[a-z-]{1,32}$/u.test(status)) throw new UnifiedStorageError(502, '存储操作响应无效，请刷新核对状态')
    appendAudit(config, { ...entry, summary: [input.action, status, taskId].join(' ') })
    return { taskId, status }
  } catch (error) {
    appendAudit(config, { ...entry, summary: input.action + ' failed' })
    throw error
  }
}
