/** Read-only weekly conversation Credits estimator, state writer, and percentage-only tenant projection. */
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertAdmin } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import { atomicWrite } from './admin-models.ts'
import {
  readConversationSelection,
  readPublishedDefaultRoute,
  type ConversationModelSelection,
  type ConversationRoute,
} from './admin-model-selection.ts'
import type { GatewayConfig } from './config.ts'
import { loadUsers, type GatewayUser } from './users.ts'
import { financeHome, usageProjectionFile, usageScope } from './account-homes.ts'
import { hasPendingHomeRemoval, readHomeOwner } from './tenant-template.ts'
import { isDeleting } from './tenant-lifecycle.ts'

export interface ModelCreditRate {
  inputPerM: number
  cacheReadPerM: number
  cacheWritePerM: number
  outputPerM: number
  /** True when the upstream provider includes reasoning tokens inside output_tokens. */
  reasoningIncludedInOutput: boolean
}

export interface ModelCreditRatesFile {
  version: 1
  calibrationFactor: number
  models: Record<string, ModelCreditRate>
}

export interface TenantModelUsage {
  model: string
  provider: string
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  estimatedCredits: number
  sharePercent: number
}

export interface TenantUsageSnapshot {
  weekStart: string
  resetAt: string
  usedCredits: number
  weeklyCredits: number | null
  usedPercent: number | null
  remainingPercent: number | null
  exceeded: boolean
  visible: boolean
  fallbackModel: ConversationRoute | null
  byModel: TenantModelUsage[]
  scanError?: string
}

export interface ConversationUsageStateFile {
  version: 1
  weekStart: string
  resetAt: string
  updatedAt: string
  calibrationFactor: number
  poolEstimatedCredits: number
  unpricedModels: string[]
  scanErrors: { tenant: string; message: string }[]
  tenants: Record<string, TenantUsageSnapshot>
}

export type WeeklyUsageClientView =
  | { readonly visible: false }
  | {
    readonly visible: true
    readonly usedPercent: number
    readonly remainingPercent: number
    readonly resetAt: string
    readonly degraded: boolean
  }

const MANAGED_PROVIDERS = new Set(['baoluo-qianwen', 'baoluo-qianwen-plan', 'baoluo-openai'])
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS
const SCAN_INTERVAL_MS = 60_000
const inflightScans = new Map<string, Promise<ConversationUsageStateFile>>()

/** Editable credit rate config file stored beside console settings. */
export function modelCreditRatesFile(config: GatewayConfig): string {
  return join(dirname(config.consoleSettingsFile), 'model-credit-rates.json')
}

/** Gateway-only aggregate. DSH receives a separate decision file scoped to one account. */
export function conversationUsageStateFile(config: GatewayConfig): string {
  return join(dirname(config.consoleSettingsFile), 'conversation-usage-state.json')
}

/** Compute the current natural week window in Asia/Shanghai (Monday 00:00 -> next Monday 00:00). */
export function currentShanghaiWeekWindow(nowMs = Date.now()): { weekStartMs: number; resetMs: number; weekStart: string; resetAt: string } {
  const shifted = new Date(nowMs + SHANGHAI_OFFSET_MS)
  const day = shifted.getUTCDay() // 0 = Sun, 1 = Mon, ...
  const daysSinceMonday = (day + 6) % 7
  const mondayShiftedMs = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate() - daysSinceMonday,
    0, 0, 0, 0,
  )
  const weekStartMs = mondayShiftedMs - SHANGHAI_OFFSET_MS
  const resetMs = weekStartMs + WEEK_MS
  return {
    weekStartMs,
    resetMs,
    weekStart: new Date(weekStartMs).toISOString(),
    resetAt: new Date(resetMs).toISOString(),
  }
}

/**
 * Editable baseline rate table (1 Credit ~= 0.01 CNY standard pay-as-you-go reference).
 * Operators must reconcile with Bailian Token Plan actual usage via calibrationFactor.
 */
export function defaultModelCreditRates(): ModelCreditRatesFile {
  return {
    version: 1,
    calibrationFactor: 1,
    models: {
      'qwen4-max': { inputPerM: 1000, cacheReadPerM: 200, cacheWritePerM: 1250, outputPerM: 3000, reasoningIncludedInOutput: true },
      'qwen3.8-max': { inputPerM: 400, cacheReadPerM: 80, cacheWritePerM: 500, outputPerM: 1200, reasoningIncludedInOutput: true },
      'qwen3.8-flash': { inputPerM: 15, cacheReadPerM: 3, cacheWritePerM: 19, outputPerM: 150, reasoningIncludedInOutput: true },
      'deepseek-v4.1-flash-1214': { inputPerM: 100, cacheReadPerM: 20, cacheWritePerM: 125, outputPerM: 200, reasoningIncludedInOutput: true },
      'glm-5.4': { inputPerM: 400, cacheReadPerM: 80, cacheWritePerM: 500, outputPerM: 1600, reasoningIncludedInOutput: true },
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonNegativeNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} 必须是非负有限数字`)
  }
  return value
}

function parseCreditRates(raw: unknown): ModelCreditRatesFile {
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.models)) {
    throw new Error('Credits 折算表格式无效')
  }
  const calibrationFactor = nonNegativeNumber(raw.calibrationFactor, 'calibrationFactor')
  if (calibrationFactor <= 0) throw new Error('calibrationFactor 必须大于 0')
  const models: Record<string, ModelCreditRate> = Object.create(null) as Record<string, ModelCreditRate>
  for (const [modelId, value] of Object.entries(raw.models)) {
    if (!modelId.trim() || !isRecord(value) || typeof value.reasoningIncludedInOutput !== 'boolean') {
      throw new Error(`模型 ${JSON.stringify(modelId)} 的折算配置无效`)
    }
    models[modelId] = {
      inputPerM: nonNegativeNumber(value.inputPerM, `${modelId}.inputPerM`),
      cacheReadPerM: nonNegativeNumber(value.cacheReadPerM, `${modelId}.cacheReadPerM`),
      cacheWritePerM: nonNegativeNumber(value.cacheWritePerM, `${modelId}.cacheWritePerM`),
      outputPerM: nonNegativeNumber(value.outputPerM, `${modelId}.outputPerM`),
      reasoningIncludedInOutput: value.reasoningIncludedInOutput,
    }
  }
  return { version: 1, calibrationFactor, models }
}

/** Read the active Credit rate table, falling back to editable baseline defaults before first save. */
export function readModelCreditRates(config: GatewayConfig): ModelCreditRatesFile {
  const file = modelCreditRatesFile(config)
  if (!existsSync(file)) return defaultModelCreditRates()
  return parseCreditRates(JSON.parse(readFileSync(file, 'utf8')))
}

/** Validate and save the Credit rate table atomically. */
export function setModelCreditRates(config: GatewayConfig, actor: string, value: unknown): ModelCreditRatesFile {
  assertAdmin(config, actor)
  const parsed = parseCreditRates(value)
  atomicWrite(modelCreditRatesFile(config), JSON.stringify(parsed, null, 2) + '\n')
  appendAudit(config, {
    actor,
    action: 'models.credit-rates',
    target: 'all',
    summary: `updated model credit rates (${String(Object.keys(parsed.models).length)} models, calibration=${String(parsed.calibrationFactor)})`,
  })
  return parsed
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function usagePercent(used: number, limit: number): number {
  const percent = round1((used / limit) * 100)
  // A rounded display must not imply enforcement before the actual limit.
  return used < limit ? Math.min(99.9, percent) : percent
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function estimateCredits(
  row: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number; reasoningTokens: number },
  rate: ModelCreditRate,
  calibrationFactor: number,
): number {
  const billedOutput = rate.reasoningIncludedInOutput
    ? row.outputTokens
    : row.outputTokens + row.reasoningTokens
  const uncachedInput = Math.max(0, row.inputTokens)
  const credits = (
    (uncachedInput * rate.inputPerM)
    + (row.cacheReadTokens * rate.cacheReadPerM)
    + (row.cacheWriteTokens * rate.cacheWritePerM)
    + (billedOutput * rate.outputPerM)
  ) / 1_000_000
  return credits * calibrationFactor
}

interface RawSqlRow {
  provider: string
  model: string
  input_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  output_tokens: number
  reasoning_tokens: number
}

// No enumeration of finance homes: only the current incarnation's deterministic path.
// Reject redirects before opening a DB. In particular a reused login is not ownership.
function sessionDb(root: string, home: string, principal: string | undefined, finance: boolean) {
  let folder = root
  for (const part of ['', ...relative(root, home).split(sep), 'sessions']) {
    folder = join(folder, part)
    const stat = lstatSync(folder, { throwIfNoEntry: false })
    if (!stat) return undefined
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Untrusted usage directory')
  }
  const path = join(folder, 'sessions.sqlite')
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!file) return undefined
  if (!file.isFile() || file.nlink !== 1n) throw new Error('Untrusted session database')
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1)) throw new Error('Untrusted SQLite sidecar')
  }
  const owner = readHomeOwner(home)
  // Existing finance installations are bound by the account-derived path.
  // The ordinary path is a reusable login and requires a matching UUID stamp.
  if (!(finance && owner === 'missing') && (!principal || owner !== principal)) throw new Error('Unverified home owner')
  return { path, id: String(file.dev) + ':' + String(file.ino) }
}

function usageDatabases(config: GatewayConfig, account: GatewayUser) {
  if (!usageScope(config, account) || isDeleting(account.name) || hasPendingHomeRemoval(config.tenantRoot, account.name)) {
    throw new Error('Unverified account')
  }
  const normal = sessionDb(config.tenantRoot, join(config.tenantRoot, account.name), account.sessionPrincipalId, false)
  const finance = config.financeRoot
    ? sessionDb(config.financeRoot, financeHome(config.financeRoot, account), account.sessionPrincipalId, true)
    : undefined
  if (normal && finance && normal.id === finance.id) throw new Error('Aliased usage databases')
  return [normal, finance].filter(db => db !== undefined)
}

function queryTenantCalls(dbPath: string, weekStartMs: number, resetMs: number, segments?: Set<string>): RawSqlRow[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'llm_calls' LIMIT 1").get()
    if (!hasTable) throw new Error('Missing usage table')
    db.exec('BEGIN')
    if (segments) {
      // SQLite's integer segment_id is local to each DB. A repeated segment_uuid
      // instead indicates overlapping histories, e.g. a copied database.
      const providerPlaceholders = [...MANAGED_PROVIDERS].map(() => '?').join(', ')
      const ids = db.prepare(`SELECT DISTINCT s.segment_uuid FROM llm_calls c
        LEFT JOIN segments s ON s.segment_id = c.segment_id
        WHERE c.time >= ? AND c.time < ? AND c.provider IN (${providerPlaceholders})`).iterate(weekStartMs, resetMs, ...MANAGED_PROVIDERS)
      for (const row of ids) {
        const id = row.segment_uuid
        if (typeof id !== 'string' || !id || segments.has(id)) throw new Error('Ambiguous segment ownership')
        segments.add(id)
      }
    }
    const rows = db.prepare(`
      SELECT
        provider,
        model,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens
      FROM llm_calls
      WHERE time >= ? AND time < ?
      GROUP BY provider, model
    `).all(weekStartMs, resetMs) as unknown as RawSqlRow[]
    return rows.filter(row => MANAGED_PROVIDERS.has(row.provider))
  } finally {
    db.close()
  }
}

function accountCalls(config: GatewayConfig, account: GatewayUser, weekStartMs: number, resetMs: number) {
  const files = usageDatabases(config, account)
  const segments = files.length > 1 ? new Set<string>() : undefined
  const totals = new Map<string, RawSqlRow>()
  for (const file of files) {
    for (const row of queryTenantCalls(file.path, weekStartMs, resetMs, segments)) {
      const key = JSON.stringify([row.provider, row.model])
      const previous = totals.get(key)
      if (!previous) totals.set(key, row)
      else {
        for (const field of ['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens'] as const) {
          previous[field] += row[field]
        }
      }
    }
  }
  if (JSON.stringify(files) !== JSON.stringify(usageDatabases(config, account))) throw new Error('Usage source changed')
  return [...totals.values()]
}

function tenantHasConversationSelection(selection: ConversationModelSelection, tenant: string): boolean {
  if (!Object.hasOwn(selection.tenants, tenant)) return false
  const entry = selection.tenants[tenant]
  if (!entry) return false
  const routes = entry.models ?? selection.global
  return routes.length > 0
}

function effectiveQuotaConfig(
  selection: ConversationModelSelection,
  publishedDefault: ConversationRoute | null,
  tenant: string,
): { visible: boolean; weeklyCredits: number | null; fallbackModel: ConversationRoute | null } {
  if (!tenantHasConversationSelection(selection, tenant)) {
    return { visible: false, weeklyCredits: null, fallbackModel: null }
  }
  const entry = selection.tenants[tenant]
  const defaults = selection.quotaDefaults ?? { visible: false, weeklyCredits: null, fallbackModel: null }
  const visible = entry?.quota?.visible ?? defaults.visible
  const weeklyCredits = entry?.quota?.weeklyCredits !== undefined ? entry.quota.weeklyCredits : defaults.weeklyCredits
  const fallbackModel = entry?.fallbackModel
    ?? entry?.quota?.fallbackModel
    ?? selection.fallbackModel
    ?? defaults.fallbackModel
    ?? publishedDefault
    ?? entry?.defaultModel
    ?? null
  return { visible, weeklyCredits, fallbackModel }
}

type StoredUsage = ConversationUsageStateFile & { scopes: Record<string, string | null> }

function readPersistedUsageState(config: GatewayConfig): StoredUsage | undefined {
  const file = conversationUsageStateFile(config)
  if (!existsSync(file)) return undefined
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
  // Pre-upgrade snapshots were keyed only by login. Never reuse them.
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.tenants) || !isRecord(parsed.scopes)) return undefined
  return parsed as unknown as StoredUsage
}

function accountScopes(config: GatewayConfig, users: ReadonlyMap<string, GatewayUser>) {
  return Object.fromEntries([...users].map(([name, account]) => [name, usageScope(config, account) ?? null]))
}

/** Preserve the DSH v1 contract without granting the child access to the aggregate via its environment. */
function publishDecision(config: GatewayConfig, account: GatewayUser, entry?: TenantUsageSnapshot): void {
  const file = usageProjectionFile(config, account)
  if (!file) return
  const tenants = entry && entry.weeklyCredits !== null ? {
    [account.name]: { weekStart: entry.weekStart, resetAt: entry.resetAt, exceeded: entry.exceeded, fallbackModel: entry.fallbackModel },
  } : {}
  const data = JSON.stringify({ version: 1, tenants }) + '\n'
  if (existsSync(file)) {
    if (readFileSync(file, 'utf8') === data) return
  } else if (!Object.keys(tenants).length) return
  atomicWrite(file, data)
}

/** Run one read-only scan over all tenant SQLite databases and write atomic state. */
export function scanConversationUsage(config: GatewayConfig, nowMs = Date.now()): ConversationUsageStateFile {
  const window = currentShanghaiWeekWindow(nowMs)
  const rates = readModelCreditRates(config)
  const selection = readConversationSelection(config)
  const publishedDefault = readPublishedDefaultRoute(config)
  const users = loadUsers(config.usersFile)
  const tenants: Record<string, TenantUsageSnapshot> = Object.create(null) as Record<string, TenantUsageSnapshot>
  const unpriced = new Set<string>()
  const scanErrors: { tenant: string; message: string }[] = []
  let poolEstimatedCredits = 0

  const scopes = accountScopes(config, users)
  for (const [user, account] of users) {
    const quota = effectiveQuotaConfig(selection, publishedDefault, user)
    let rows: RawSqlRow[]
    try {
      rows = accountCalls(config, account, window.weekStartMs, window.resetMs)
    } catch {
      // Neither zero nor an incomplete sum is a valid estimate.
      scanErrors.push({ tenant: user, message: '本周用量不可得，请核对账号归属和会话数据库' })
      continue
    }
    let totalCredits = 0
    const modelEntries: TenantModelUsage[] = rows.map((row) => {
      const rate = Object.hasOwn(rates.models, row.model) ? rates.models[row.model] : undefined
      if (!rate) unpriced.add(row.model)
      const credits = rate
        ? estimateCredits({
          inputTokens: Number(row.input_tokens) || 0,
          cacheReadTokens: Number(row.cache_read_tokens) || 0,
          cacheWriteTokens: Number(row.cache_write_tokens) || 0,
          outputTokens: Number(row.output_tokens) || 0,
          reasoningTokens: Number(row.reasoning_tokens) || 0,
        }, rate, rates.calibrationFactor)
        : 0
      totalCredits += credits
      return {
        model: row.model,
        provider: row.provider,
        inputTokens: Number(row.input_tokens) || 0,
        cacheReadTokens: Number(row.cache_read_tokens) || 0,
        cacheWriteTokens: Number(row.cache_write_tokens) || 0,
        outputTokens: Number(row.output_tokens) || 0,
        reasoningTokens: Number(row.reasoning_tokens) || 0,
        estimatedCredits: credits,
        sharePercent: 0,
      }
    })
    for (const entry of modelEntries) {
      entry.sharePercent = totalCredits > 0 ? round1((entry.estimatedCredits / totalCredits) * 100) : 0
      entry.estimatedCredits = round2(entry.estimatedCredits)
    }
    modelEntries.sort((left, right) => right.estimatedCredits - left.estimatedCredits || right.outputTokens - left.outputTokens)
    poolEstimatedCredits += totalCredits
    const weeklyCredits = quota.weeklyCredits
    const usedPercent = weeklyCredits !== null && weeklyCredits > 0 ? usagePercent(totalCredits, weeklyCredits) : null
    const remainingPercent = usedPercent !== null ? round1(Math.max(0, 100 - usedPercent)) : null
    const exceeded = weeklyCredits !== null && totalCredits >= weeklyCredits
    tenants[user] = {
      weekStart: window.weekStart,
      resetAt: window.resetAt,
      usedCredits: totalCredits,
      weeklyCredits,
      usedPercent,
      remainingPercent,
      exceeded,
      visible: quota.visible,
      fallbackModel: quota.fallbackModel,
      byModel: modelEntries,
    }
  }

  if (JSON.stringify(scopes) !== JSON.stringify(accountScopes(config, loadUsers(config.usersFile)))) {
    throw new Error('账号已变更，请重新刷新本周用量')
  }
  for (const [name, account] of users) {
    try { publishDecision(config, account, tenants[name]) }
    catch {
      const message = '额度状态写入失败，运行中的后端可能仍使用上次结果'
      scanErrors.push({ tenant: name, message })
      if (tenants[name]) tenants[name].scanError = message
    }
  }
  const snapshot: ConversationUsageStateFile = {
    version: 1,
    weekStart: window.weekStart,
    resetAt: window.resetAt,
    updatedAt: new Date(nowMs).toISOString(),
    calibrationFactor: rates.calibrationFactor,
    poolEstimatedCredits: round2(poolEstimatedCredits),
    unpricedModels: [...unpriced].sort(),
    scanErrors,
    tenants,
  }
  atomicWrite(conversationUsageStateFile(config), JSON.stringify({ ...snapshot, scopes }) + '\n')
  return snapshot
}

/** Single-flight async wrapper around scanConversationUsage. */
export function refreshConversationUsage(config: GatewayConfig): Promise<ConversationUsageStateFile> {
  const key = conversationUsageStateFile(config)
  const existing = inflightScans.get(key)
  if (existing) return existing
  const job = Promise.resolve().then(() => scanConversationUsage(config)).finally(() => {
    if (inflightScans.get(key) === job) inflightScans.delete(key)
  })
  inflightScans.set(key, job)
  return job
}

/** Admin payload with full estimated Credits, pool summary, scan errors, and rates. */
export function usageAdminPayload(config: GatewayConfig): ConversationUsageStateFile {
  const persisted = readPersistedUsageState(config)
  const window = currentShanghaiWeekWindow()
  if (persisted && persisted.weekStart === window.weekStart
    && JSON.stringify(persisted.scopes) === JSON.stringify(accountScopes(config, loadUsers(config.usersFile)))) {
    const { scopes: _scopes, ...snapshot } = persisted
    return snapshot
  }
  return scanConversationUsage(config)
}

/** Strictly percentage-only view served to a tenant browser via `GET /__gw/usage/weekly`. */
export function tenantWeeklyUsageView(config: GatewayConfig, subject: string | GatewayUser, nowMs = Date.now()): WeeklyUsageClientView {
  const user = typeof subject === 'string' ? subject : subject.name
  const account = loadUsers(config.usersFile).get(user)
  if (!account || isDeleting(user) || hasPendingHomeRemoval(config.tenantRoot, user)) return { visible: false }
  const scope = usageScope(config, account)
  if (!scope || (typeof subject !== 'string' && usageScope(config, subject) !== scope)) return { visible: false }
  const window = currentShanghaiWeekWindow(nowMs)
  const selection = readConversationSelection(config)
  const publishedDefault = readPublishedDefaultRoute(config)
  const quota = effectiveQuotaConfig(selection, publishedDefault, user)
  if (!quota.visible || quota.weeklyCredits === null || quota.weeklyCredits <= 0) {
    return { visible: false }
  }
  const persisted = readPersistedUsageState(config)
  const entry = persisted && persisted.weekStart === window.weekStart && Object.hasOwn(persisted.tenants, user)
    ? persisted.tenants[user] : undefined
  if (!entry || persisted?.scopes[user] !== scope || entry.scanError) return { visible: false }
  const usedCredits = entry.usedCredits
  // Reuse the scanner's unrounded decision when the limit is unchanged.
  const sameLimit = entry.weeklyCredits === quota.weeklyCredits
  const degraded = sameLimit ? entry.exceeded : usedCredits >= quota.weeklyCredits
  const usedPercent = sameLimit && entry.usedPercent !== null
    ? (degraded ? entry.usedPercent : Math.min(99.9, entry.usedPercent))
    : usagePercent(usedCredits, quota.weeklyCredits)
  const remainingPercent = round1(Math.max(0, 100 - usedPercent))
  return {
    visible: true,
    usedPercent,
    remainingPercent,
    resetAt: window.resetAt,
    degraded,
  }
}

/** Periodic background scanner owned by the Gateway process lifetime. */
export class ConversationUsageScheduler {
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(private readonly config: GatewayConfig) {}

  start(): void {
    if (this.timer !== undefined) return
    void refreshConversationUsage(this.config).catch(() => undefined)
    this.timer = setInterval(() => {
      void refreshConversationUsage(this.config).catch(() => undefined)
    }, SCAN_INTERVAL_MS)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }
}
