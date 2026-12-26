import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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
} from '../src/conversation-usage.ts'
import { conversationSelectionFile } from '../src/admin-model-selection.ts'
import type { GatewayConfig } from '../src/config.ts'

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
    '    password: "x"',
    '  - name: bob',
    '    password: "x"',
    '  - name: carol',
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

function seedTenantDb(tenantRoot: string, user: string, rows: { time: number; provider: string; model: string; input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number }[]): void {
  const sessionsDir = join(tenantRoot, user, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const db = new DatabaseSync(join(sessionsDir, 'sessions.sqlite'))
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
      reasoning_tokens INTEGER
    );
  `)
  const insert = db.prepare('INSERT INTO llm_calls VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?)')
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
      global: [{ provider: 'qianwen-plan', model: 'qwen4-max' }, { provider: 'qianwen-plan', model: 'qwen3.8-flash' }],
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
      // Outside window & unmanaged provider ignored
      { time: window.weekStartMs - 1000, provider: 'baoluo-qianwen-plan', model: 'qwen4-max', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000, reasoning: 0 },
      { time: window.weekStartMs + 4000, provider: 'deepseek-official', model: 'deepseek-chat', input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000, reasoning: 0 },
    ])

    seedTenantDb(config.tenantRoot, 'carol', [
      { time: window.weekStartMs + 1000, provider: 'baoluo-qianwen-plan', model: 'qwen4-max', input: 800_000, cacheRead: 0, cacheWrite: 0, output: 300_000, reasoning: 0 },
    ])

    const snapshot = scanConversationUsage(config, now)
    expect(snapshot.unpricedModels).toEqual(['mystery-model'])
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
