import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  conversationUsageStateFile,
  currentShanghaiWeekWindow,
  defaultModelCreditRates,
  scanConversationUsage,
  tenantWeeklyUsageView,
  usageAdminPayload,
} from '../src/conversation-usage.ts'
import { conversationSelectionFile } from '../src/admin-model-selection.ts'
import type { GatewayConfig } from '../src/config.ts'

import { financeHome, usageProjectionFile } from '../src/account-homes.ts'
import { markLoginDeleted } from '../src/tenant-template.ts'

const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const carol = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function makeConfig(): GatewayConfig {
  const root = mkdtempSync(join(tmpdir(), 'bc-usage-'))
  dirs.push(root)
  const stateDir = join(root, 'state')
  const tenantRoot = join(root, 'tenants')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(tenantRoot, { recursive: true })
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, [
    'users:',
    '  - name: alice',
    '    sessionPrincipalId: ' + principal,
    '    password: "x"',
    '  - name: bob',
    '    sessionPrincipalId: ' + other,
    '    password: "x"',
    '  - name: carol',
    '    sessionPrincipalId: ' + carol,
    '    password: "x"',
  ].join('\n') + '\n')
  return {
    usersFile,
    tenantRoot,
    consoleSettingsFile: join(stateDir, 'console-settings.yaml'),
    consoleStateFile: join(stateDir, 'console-state.yaml'),
    consoleOverlayDir: join(stateDir, 'overlays'),
    loginLinksFile: join(stateDir, 'login-links.json'),
    publishedDir: join(stateDir, 'published'),
    repoRoot: root,
    admin: { roles: ['admin'] },
    defaultRole: 'member',
    listenHost: '127.0.0.1',
    listenPort: 0,
    sessionMaxAgeMs: 60_000,
    tempRoot: '',
  } as unknown as GatewayConfig
}

function seedTenantDb(tenantRoot: string, user: string, rows: { time: number; provider: string; model: string; input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number }[], owner: string | null = user === 'alice' ? principal : carol, segment = 'ordinary'): void {
  const sessionsDir = join(tenantRoot, user, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  if (owner) writeFileSync(join(tenantRoot, user, '.gateway-home-owner'), owner)
  const db = new DatabaseSync(join(sessionsDir, 'sessions.sqlite'))
  db.exec('CREATE TABLE segments(segment_id INTEGER PRIMARY KEY, segment_uuid TEXT NOT NULL)')
  db.prepare('INSERT INTO segments VALUES(1, ?)').run(segment)
  db.exec(`
    CREATE TABLE llm_calls (
      time INTEGER NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      turn INTEGER,
      step INTEGER,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      reasoning_tokens INTEGER,
      segment_id INTEGER
    );
  `)
  const insert = db.prepare('INSERT INTO llm_calls VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?, 1)')
  for (const row of rows) {
    insert.run(row.time, row.provider, row.model, row.input, row.output, row.cacheRead, row.cacheWrite, row.reasoning)
  }
  db.close()
}

describe('currentShanghaiWeekWindow', () => {
  it('switches weeks at Monday 00:00 Asia/Shanghai', () => {
    const sundayEnd = Date.parse('2026-12-27T15:59:59.000Z') // Mon 00:00 - 1s CST
    const mondayStart = Date.parse('2026-12-27T16:00:00.000Z') // Mon 00:00:00 CST
    expect(currentShanghaiWeekWindow(sundayEnd).resetAt).toBe('2026-12-27T16:00:00.000Z')
    expect(currentShanghaiWeekWindow(mondayStart).weekStart).toBe('2026-12-27T16:00:00.000Z')
    expect(currentShanghaiWeekWindow(mondayStart).resetAt).toBe('2027-01-03T16:00:00.000Z')
  })
})

describe('scanConversationUsage & tenantWeeklyUsageView', () => {
  it.each([
    [996, 99.6, false],
    [999, 99.9, false],
    [1000, 100, true],
    [1001, 100.1, true],
  ] as const)('keeps tenant and routing decisions aligned at %i input tokens', (input, percent, degraded) => {
    const config = makeConfig()
    const now = Date.parse('2026-12-25T12:00:00.000Z')
    writeFileSync(conversationSelectionFile(config), JSON.stringify({
      version: 2,
      global: [{ provider: 'qianwen-plan', model: 'qwen4-max' }],
      quotaDefaults: { visible: true, weeklyCredits: 1, fallbackModel: null },
      tenants: { alice: { models: null, defaultModel: null } },
    }))
    seedTenantDb(config.tenantRoot, 'alice', [{
      time: now, provider: 'baoluo-qianwen-plan', model: 'qwen4-max', input,
      cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0,
    }])
    const snapshot = scanConversationUsage(config, now)
    expect(snapshot.tenants.alice).toMatchObject({ exceeded: degraded, usedPercent: percent })
    expect(snapshot.tenants.alice?.byModel[0]?.sharePercent).toBe(100)
    expect(tenantWeeklyUsageView(config, 'alice', now)).toEqual({
      visible: true, usedPercent: percent, remainingPercent: Math.max(0, (1000 - input) / 10),
      resetAt: '2026-12-27T16:00:00.000Z', degraded,
    })
  })

  it('estimates Credits from llm_calls, marks unpriced models, and serves percentage-only tenant views', () => {
    const config = makeConfig()
    const now = Date.parse('2026-12-25T12:00:00.000Z')
    const window = currentShanghaiWeekWindow(now)
    const rates = defaultModelCreditRates()
    rates.models['unincluded'] = { inputPerM: 100, cacheReadPerM: 0, cacheWritePerM: 0, outputPerM: 1000, reasoningIncludedInOutput: false }
    writeFileSync(join(config.consoleSettingsFile, '..', 'model-credit-rates.json'), JSON.stringify(rates))
    writeFileSync(conversationSelectionFile(config), JSON.stringify({
      version: 2,
      global: [{ provider: 'qianwen-plan', model: 'qwen4-max' }, { provider: 'qianwen-plan', model: 'qwen3.8-flash' }, { provider: 'openai', model: 'gpt-6-luna' }],
      quotaDefaults: { visible: true, weeklyCredits: 1000, fallbackModel: { provider: 'qianwen-plan', model: 'qwen3.8-flash' } },
      tenants: {
        alice: { models: null, defaultModel: null },
        bob: { models: null, defaultModel: null, quota: { visible: false } },
      },
    }))
    seedTenantDb(config.tenantRoot, 'alice', [
      // Inside window
      { time: window.weekStartMs + 1000, provider: 'baoluo-qianwen-plan', model: 'qwen4-max', input: 500_000, cacheRead: 0, cacheWrite: 0, output: 200_000, reasoning: 100_000 },
      { time: window.weekStartMs + 2000, provider: 'baoluo-qianwen-plan', model: 'unincluded', input: 0, cacheRead: 0, cacheWrite: 0, output: 100_000, reasoning: 50_000 },
      { time: window.weekStartMs + 3000, provider: 'baoluo-qianwen-plan', model: 'mystery-model', input: 10_000, cacheRead: 0, cacheWrite: 0, output: 5_000, reasoning: 0 },
      // OpenAI usage is recognized under its own provider namespace, but remains unpriced until its billing basis is approved.
      { time: window.weekStartMs + 3500, provider: 'baoluo-openai', model: 'gpt-6-luna', input: 10_000, cacheRead: 0, cacheWrite: 0, output: 5_000, reasoning: 0 },
      // Outside window & unmanaged provider ignored
      { time: window.weekStartMs - 1000, provider: 'baoluo-qianwen-plan', model: 'qwen4-max', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000, reasoning: 0 },
      { time: window.weekStartMs + 4000, provider: 'deepseek-official', model: 'deepseek-chat', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000, reasoning: 0 },
    ])

    seedTenantDb(config.tenantRoot, 'carol', [
      { time: window.weekStartMs + 1000, provider: 'baoluo-qianwen-plan', model: 'qwen4-max', input: 800_000, cacheRead: 0, cacheWrite: 0, output: 300_000, reasoning: 0 },
    ])

    const snapshot = scanConversationUsage(config, now)
    expect(snapshot.unpricedModels).toEqual(['gpt-6-luna', 'mystery-model'])
    expect(snapshot.tenants.alice?.byModel).toContainEqual(expect.objectContaining({ provider: 'baoluo-openai', model: 'gpt-6-luna', estimatedCredits: 0 }))
    // qwen4-max: (0.5*1000 + 0.2*3000) = 1100; unincluded: (0.1 + 0.05)*1000 = 150 -> total 1250
    expect(snapshot.tenants.alice?.usedCredits).toBe(1250)
    expect(snapshot.tenants.alice?.exceeded).toBe(true)
    expect(snapshot.tenants.alice?.fallbackModel).toEqual({ provider: 'qianwen-plan', model: 'qwen3.8-flash' })
    expect(snapshot.tenants.carol?.visible).toBe(false)
    expect(snapshot.tenants.carol?.weeklyCredits).toBeNull()
    expect(snapshot.tenants.carol?.exceeded).toBe(false)
    expect(snapshot.tenants.carol?.fallbackModel).toBeNull()
    expect(conversationUsageStateFile(config)).toContain('conversation-usage-state.json')

    const aliceView = tenantWeeklyUsageView(config, 'alice', now)
    expect(aliceView).toMatchObject({ visible: true, usedPercent: 125, remainingPercent: 0, degraded: true })
    expect(JSON.stringify(aliceView)).not.toMatch(/Credits|1250|1000|calibration/i)
    expect(tenantWeeklyUsageView(config, 'bob', now)).toEqual({ visible: false })
    expect(tenantWeeklyUsageView(config, 'carol', now)).toEqual({ visible: false })
  })
})

describe('weekly quota follows verified account incarnations across homes', () => {
  const account = { name: 'alice', sessionPrincipalId: principal }
  function fixture() {
    const config = makeConfig()
    config.financeRoot = join(config.repoRoot, 'finance')
    const now = Date.now()
    const finance = join(financeHome(config.financeRoot, account), '..')
    const writeUser = (id: string, role: string) => writeFileSync(config.usersFile, JSON.stringify({
      users: [{ name: 'alice', sessionPrincipalId: id, role }],
    }))
    writeUser(principal, 'finance')
    const call = (input: number) => ({ time: now, provider: 'baoluo-qianwen-plan', model: 'qwen4-max',
      input, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 })
    writeFileSync(conversationSelectionFile(config), JSON.stringify({
      version: 2, global: [{ provider: 'qianwen-plan', model: 'qwen4-max' }],
      quotaDefaults: { visible: true, weeklyCredits: 1, fallbackModel: { provider: 'qianwen-plan', model: 'qwen3.8-flash' } },
      tenants: { alice: { models: null, defaultModel: null } },
    }))
    const decision = () => JSON.parse(readFileSync(usageProjectionFile(config, account)!, 'utf8'))
    return { config, finance, now, call, writeUser, decision }
  }

  it('includes disjoint finance and ordinary calls once, with a private decision independent of role', () => {
    const { config, finance, now, call, writeUser, decision } = fixture()
    seedTenantDb(finance, 'alice', [call(600)], null, 'finance')
    expect(scanConversationUsage(config, now).tenants.alice?.usedPercent).toBe(60)
    expect(decision().tenants.alice.exceeded).toBe(false)
    seedTenantDb(config.tenantRoot, 'alice', [call(500)])
    const snapshot = scanConversationUsage(config, now)
    expect(snapshot.tenants.alice).toMatchObject({ usedPercent: 110, exceeded: true })
    expect(snapshot.tenants.alice?.byModel).toHaveLength(1)
    expect(snapshot.tenants.alice?.byModel[0]?.inputTokens).toBe(1100)
    expect(decision().tenants.alice).toMatchObject({ exceeded: true, fallbackModel: { model: 'qwen3.8-flash' } })
    expect(JSON.stringify(decision())).not.toMatch(/usedCredits|byModel|weeklyCredits|scopes|inputTokens|bob/u)
    writeUser(principal, 'member')
    expect(scanConversationUsage(config, now).tenants.alice?.usedPercent).toBe(110)
    expect(tenantWeeklyUsageView(config, 'alice', now)).toMatchObject({ visible: true, degraded: true })
    expect(usageAdminPayload(config)).not.toHaveProperty('scopes')
  })

  it('never reuses an old name-only snapshot or the previous finance home after recreation', () => {
    const { config, finance, now, call, writeUser } = fixture()
    seedTenantDb(finance, 'alice', [call(2000)], null)
    const old = scanConversationUsage(config, now)
    expect(old.tenants.alice?.exceeded).toBe(true)
    writeFileSync(conversationUsageStateFile(config), JSON.stringify(old))
    expect(tenantWeeklyUsageView(config, 'alice', now)).toEqual({ visible: false })
    scanConversationUsage(config, now)
    writeUser(other, 'finance')
    expect(tenantWeeklyUsageView(config, account, now)).toEqual({ visible: false })
    expect(tenantWeeklyUsageView(config, 'alice', now)).toEqual({ visible: false })
    const next = { name: 'alice', sessionPrincipalId: other }
    expect(usageProjectionFile(config, next)).not.toBe(usageProjectionFile(config, account))
    expect(usageAdminPayload(config).tenants.alice).toMatchObject({ usedCredits: 0, exceeded: false })
    expect(tenantWeeklyUsageView(config, account, now)).toEqual({ visible: false })
  })

  it.each(['unstamped', 'foreign', 'overlap', 'pending', 'damaged'])('excludes %s data and clears prior degradation', reason => {
    const { config, finance, now, call, decision } = fixture()
    seedTenantDb(finance, 'alice', [call(1500)], null, 'finance')
    scanConversationUsage(config, now)
    expect(decision().tenants.alice.exceeded).toBe(true)
    seedTenantDb(config.tenantRoot, 'alice', [call(400)], reason === 'unstamped' ? null : reason === 'foreign' ? other : principal,
      reason === 'overlap' ? 'finance' : 'ordinary')
    if (reason === 'pending') markLoginDeleted(config.tenantRoot, 'alice')
    if (reason === 'damaged') writeFileSync(join(config.tenantRoot, 'alice', 'sessions', 'sessions.sqlite'), 'invalid')
    const usage = scanConversationUsage(config, now)
    expect(usage.scanErrors).toEqual([{ tenant: 'alice', message: expect.stringContaining('不可得') }])
    expect(usage.tenants.alice).toBeUndefined()
    expect(usage.poolEstimatedCredits).toBe(0)
    expect(tenantWeeklyUsageView(config, 'alice', now)).toEqual({ visible: false })
    expect(decision()).toEqual({ version: 1, tenants: {} })
    if (reason === 'unstamped') expect(existsSync(join(config.tenantRoot, 'alice', '.gateway-home-owner'))).toBe(false)
  })

  it('does not claim a legacy database by username', () => {
    const { config, now, call } = fixture()
    writeFileSync(config.usersFile, 'users:\n  - name: alice\n')
    seedTenantDb(config.tenantRoot, 'alice', [call(2500)], null)
    expect(scanConversationUsage(config, now).scanErrors).toHaveLength(1)
    expect(usageProjectionFile(config, { name: 'alice' })).toBeUndefined()
  })
})
