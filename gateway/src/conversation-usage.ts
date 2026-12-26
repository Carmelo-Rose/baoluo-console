/** Read-only weekly conversation Credits estimator, state writer, and percentage-only tenant projection. */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
import { loadUsers } from './users.ts'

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

const MANAGED_PROVIDERS = new Set(['baoluo-qianwen', 'baoluo-qianwen-plan'])
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS
const SCAN_INTERVAL_MS = 60_000
const inflightScans = new Map<string, Promise<ConversationUsageStateFile>>()

/** Editable credit rate config file stored beside console settings. */
export function modelCreditRatesFile(config: GatewayConfig): string {
  return join(dirname(config.consoleSettingsFile), 'model-credit-rates.json')
}

/** Atomic usage state file read live by DSH tenant processes and Gateway endpoints. */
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

function queryTenantCalls(dbPath: string, weekStartMs: number, resetMs: number): RawSqlRow[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'llm_calls' LIMIT 1").get()
    if (!hasTable) return []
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

function readPersistedUsageState(config: GatewayConfig): ConversationUsageStateFile | undefined {
  const file = conversationUsageStateFile(config)
  if (!existsSync(file)) return undefined
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.tenants)) return undefined
  return parsed as unknown as ConversationUsageStateFile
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

  for (const user of users.keys()) {
    const quota = effectiveQuotaConfig(selection, publishedDefault, user)
    const dbPath = join(config.tenantRoot, user, 'sessions', 'sessions.sqlite')
    let rows: RawSqlRow[] = []
    let scanError: string | undefined
    if (existsSync(dbPath)) {
      try {
        rows = queryTenantCalls(dbPath, window.weekStartMs, window.resetMs)
      } catch (error) {
        scanError = error instanceof Error ? error.message : String(error)
        scanErrors.push({ tenant: user, message: scanError })
      }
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
      ...(scanError === undefined ? {} : { scanError }),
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
  atomicWrite(conversationUsageStateFile(config), JSON.stringify(snapshot) + '\n')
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
  if (persisted && persisted.weekStart === window.weekStart) return persisted
  return scanConversationUsage(config)
}

/** Strictly percentage-only view served to a tenant browser via `GET /__gw/usage/weekly`. */
export function tenantWeeklyUsageView(config: GatewayConfig, user: string, nowMs = Date.now()): WeeklyUsageClientView {
  const window = currentShanghaiWeekWindow(nowMs)
  const selection = readConversationSelection(config)
  const publishedDefault = readPublishedDefaultRoute(config)
  const quota = effectiveQuotaConfig(selection, publishedDefault, user)
  if (!quota.visible || quota.weeklyCredits === null || quota.weeklyCredits <= 0) {
    return { visible: false }
  }
  const persisted = readPersistedUsageState(config)
  const entry = persisted && persisted.weekStart === window.weekStart ? persisted.tenants[user] : undefined
  const usedCredits = entry?.usedCredits ?? 0
  // Older snapshots rounded credits before persistence. Reuse the scanner's
  // decision when the limit is unchanged, including during rolling upgrades.
  const sameLimit = entry?.weeklyCredits === quota.weeklyCredits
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
