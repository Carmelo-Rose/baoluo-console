import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AddressInfo } from 'node:net'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { getLuopanBackfill, previewLuopanBackfill, startLuopanBackfill } from '../src/luopan-backfill.ts'
import { postToBackend } from '../src/luopan-deliveries.ts'
import { readLuopanHolds, recoverLuopanHold } from '../src/luopan-holds.ts'
import { appendRecoveryAudit } from '../src/admin-audit.ts'
import { Supervisor, type TenantBackend } from '../src/supervisor.ts'

const roots: string[] = [], servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()))
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'backfill-')); roots.push(root)
  const dbPath = join(root, 'compass.db'), tokenFile = join(root, 'token'), usersFile = join(root, 'users.yaml')
  writeFileSync(tokenFile, 'secret')
  writeFileSync(usersFile, 'users:\n  - name: admin\n    role: admin\n  - name: new\n  - name: other\n')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE report_delivery (batch_id TEXT, lane TEXT, beijing_time TEXT)')
  const insert = db.prepare('INSERT INTO report_delivery VALUES (?, ?, ?)')
  insert.run('old', 'main', '2026-10-30T23:59:59+08:00')
  insert.run('old-malformed', 'main', '2020-bad-time')
  insert.run('first', 'main', '2026-10-31T00:00:00+08:00')
  insert.run('second', 'main', '2026-11-01T08:30:00+08:00')
  insert.run('last', 'main', '2026-11-01T23:59:59+08:00')
  insert.run('future', 'main', '2026-11-02T00:00:00+08:00')
  insert.run('acc', 'acc', '2026-11-01T08:30:00+08:00')
  db.close()
  const config = { tenantRoot: join(root, 'tenants'), usersFile, defaultRole: 'member', adminRoles: ['admin'], auditFile: join(root, 'audit.jsonl'), consoleSettingsFile: join(root, 'settings.yaml'),
    luopan: { dbPath, tokenFile, lanes: { main: { scopePrefixes: ['video_order'], recipients: [{ user: 'new', workspace: 'workspace-new' }, { user: 'other', workspace: 'workspace-other' }] } } } } as GatewayConfig
  return { root, config }
}
async function backend(abort = false): Promise<{ backend: TenantBackend; payloads: Record<string, unknown>[] }> {
  const root = mkdtempSync(join(tmpdir(), 'backfill-backend-')); roots.push(root)
  const payloads: Record<string, unknown>[] = []
  const server = createServer((req, res) => {
    let raw = ''; req.on('data', c => { raw += String(c) }); req.on('end', () => {
      const payload = JSON.parse(raw) as Record<string, unknown>; payloads.push(payload)
      if (payload.batchId === 'last') {
        if (abort) { res.writeHead(200); res.flushHeaders(); res.destroy(); return }
        res.writeHead(500); res.end('broken'); return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ reportId: '1', sessionId: 'daily', duplicate: payload.batchId === 'second' }))
    })
  })
  servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { payloads, backend: { user: 'new', home: join(root, 'new'), child: {} as ChildProcess, port: (server.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true } }
}
class FakeSupervisor extends Supervisor {
  asked: string[] = []
  constructor(config: GatewayConfig, private readonly fake: TenantBackend) { super(config) }
  override async ensureReady(user: string): Promise<TenantBackend> { this.asked.push(user); return this.fake }
}
async function wait(job: ReturnType<typeof startLuopanBackfill>) {
  for (let i = 0; i < 100 && job.status !== 'completed'; i++) await new Promise(resolve => setTimeout(resolve, 10))
  expect(job.status).toBe('completed')
}
function start(config: GatewayConfig, supervisor: Supervisor, actor: string, lane: string, user: string, now = Date.now()) {
  const preview = previewLuopanBackfill(config, actor, lane, user, now)
  return startLuopanBackfill(config, supervisor, actor, lane, user, preview.fingerprint, now)
}

describe('targeted Luopan backfill', () => {
  it('rejects picks preview and start before opening the report ledger or starting a job', () => {
    const { config } = setup()
    config.luopan!.dbPath = join(tmpdir(), 'missing-picks-report-ledger.db')
    const supervisor = new FakeSupervisor(config, { user: 'new', home: '', port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true })
    expect(() => previewLuopanBackfill(config, 'admin', 'picks', 'new')).toThrow('AI 选品不支持罗盘历史报告补发')
    expect(() => startLuopanBackfill(config, supervisor, 'admin', 'picks', 'new', 'fingerprint')).toThrow('AI 选品不支持罗盘历史报告补发')
    expect(supervisor.asked).toEqual([])
  })

  it('selects Beijing today and yesterday in order, targets only the requested user, and audits partial results', async () => {
    const { config } = setup(), fake = await backend(), supervisor = new FakeSupervisor(config, fake.backend)
    const now = Date.parse('2026-11-01T05:00:00Z')
    expect(previewLuopanBackfill(config, 'admin', 'main', 'new', now)).toMatchObject({ user: 'new', lane: 'main', startDate: '2026-10-31', endDate: '2026-11-01', total: 3 })
    const job = start(config, supervisor, 'admin', 'main', 'new', now)
    expect([job.startDate, job.endDate, job.total]).toEqual(['2026-10-31', '2026-11-01', 3])
    await wait(job)
    expect(fake.payloads.map(p => p.batchId)).toEqual(['first', 'second', 'last'])
    expect(fake.payloads.every(p => p.user === 'new' && p.workspace === 'workspace-new' && JSON.stringify(p.scopePrefixes) === '["video_order"]')).toBe(true)
    expect(supervisor.asked).toEqual(['new', 'new', 'new'])
    expect(job.counts).toEqual({ delivered: 1, duplicate: 1, failed: 1 })
    expect(job.results[2]?.error).toContain('500')
    expect(getLuopanBackfill(config, 'admin', job.id)).toBe(job)
    const audit = readFileSync(config.auditFile, 'utf8')
    expect(audit).toContain('lane=main dates=2026-10-31..2026-11-01 delivered=1 duplicate=1 failed=1')
  })
  it('refuses unauthorized actors, non-recipients, missing users, and missing databases', async () => {
    const { config } = setup(), fake = await backend(), supervisor = new FakeSupervisor(config, fake.backend)
    expect(() => previewLuopanBackfill(config, 'new', 'main', 'new')).toThrow()
    expect(() => start(config, supervisor, 'new', 'main', 'new')).toThrow()
    expect(() => start(config, supervisor, 'admin', 'main', 'admin')).toThrow('收件人')
    expect(() => start(config, supervisor, 'admin', 'main', 'missing')).toThrow('没有用户')
    config.luopan!.dbPath = join(tmpdir(), 'missing-compass-backfill-test.db')
    expect(() => start(config, supervisor, 'admin', 'main', 'new')).toThrow()
    expect(fake.payloads).toEqual([])
  })
  it('requires verification after a 500 before retrying the same batches', async () => {
    const { config } = setup(), fake = await backend(), supervisor = new FakeSupervisor(config, fake.backend)
    const now = Date.parse('2026-11-01T05:00:00Z')
    const first = start(config, supervisor, 'admin', 'main', 'new', now)
    expect(startLuopanBackfill(config, supervisor, 'admin', 'main', 'new', 'obsolete', now)).toBe(first)
    await wait(first)
    const blocked = start(config, supervisor, 'admin', 'main', 'new', now)
    await wait(blocked)
    expect(fake.payloads).toHaveLength(3)
    expect(blocked.counts.failed).toBe(3)
    const root = dirname(fake.backend.home)
    const hold = readLuopanHolds(root)[0]!
    recoverLuopanHold(root, 'new', hold.version, () => appendRecoveryAudit(config, { actor: 'admin', action: 'luopan.recovery', target: 'new', summary: 'test verified stopped fake backend and absent batch' }))
    const retry = start(config, supervisor, 'admin', 'main', 'new', now)
    await wait(retry)
    expect(fake.payloads).toHaveLength(6)
  })
  it('terminates with a failed result when the backend aborts after response headers', async () => {
    const { config } = setup(), fake = await backend(true), supervisor = new FakeSupervisor(config, fake.backend)
    const job = start(config, supervisor, 'admin', 'main', 'new', Date.parse('2026-11-01T05:00:00Z'))
    await wait(job)
    expect(job.counts.failed).toBe(1)
    expect(fake.backend.activeSockets).toBe(0)
    expect(job.results[2]?.error).toMatch(/abort|closed|reset/i)
  })
  it('includes a UTC timestamp across the Beijing midnight boundary', async () => {
    const { config } = setup(), fake = await backend(), supervisor = new FakeSupervisor(config, fake.backend)
    const db = new DatabaseSync(config.luopan!.dbPath!)
    db.prepare('INSERT INTO report_delivery VALUES (?, ?, ?)').run('utc-midnight', 'main', '2026-10-30T16:00:00Z')
    db.close()
    const job = start(config, supervisor, 'admin', 'main', 'new', Date.parse('2026-11-01T05:00:00Z'))
    await wait(job)
    expect(job.results.map(row => row.batchId)).toEqual(['first', 'utc-midnight', 'second', 'last'])
  })
  it('rejects a stale preview after new batches arrive or the Beijing date changes', async () => {
    const { config } = setup(), fake = await backend(), supervisor = new FakeSupervisor(config, fake.backend)
    const now = Date.parse('2026-11-01T05:00:00Z')
    const preview = previewLuopanBackfill(config, 'admin', 'main', 'new', now)
    const db = new DatabaseSync(config.luopan!.dbPath!)
    db.prepare('INSERT INTO report_delivery VALUES (?, ?, ?)').run('added', 'main', '2026-11-01T09:00:00+08:00')
    db.close()
    expect(() => startLuopanBackfill(config, supervisor, 'admin', 'main', 'new', preview.fingerprint, now)).toThrow('预览已失效')
    const updated = previewLuopanBackfill(config, 'admin', 'main', 'new', now)
    expect(() => startLuopanBackfill(config, supervisor, 'admin', 'main', 'new', updated.fingerprint, now + 86_400_000)).toThrow('预览已失效')
    expect(fake.payloads).toEqual([])
  })
  it('holds and releases the backend activity counter even when its response aborts', async () => {
    let release: (() => void) | undefined
    const ready = Promise.withResolvers<void>()
    const server = createServer((_req, res) => {
      res.writeHead(200); res.flushHeaders()
      release = () => res.destroy()
      ready.resolve()
    })
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const root = mkdtempSync(join(tmpdir(), 'backfill-backend-')); roots.push(root)
    const backend: TenantBackend = { user: 'new', home: join(root, 'new'), child: {} as ChildProcess, port: (server.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true }
    const response = postToBackend(backend, 'token', '{}')
    await ready.promise
    expect(backend.activeSockets).toBe(1)
    release!()
    await expect(response).rejects.toThrow()
    expect(backend.activeSockets).toBe(0)
  })
})
