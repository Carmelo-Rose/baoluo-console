/**
 * Deletion, delivery, and process exit share one gate. These cases pause on
 * that gate, delete, then show the old home is not written again.
 */

import { EventEmitter } from 'node:events'
import { type ChildProcess } from 'node:child_process'
import { createServer, IncomingMessage, type Server, ServerResponse } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Socket, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleAdminRequest } from '../src/admin-routes.ts'
import type { GatewayConfig } from '../src/config.ts'
import { handleReportShare, REPORT_SHARES_PATH } from '../src/report-shares.ts'
import { issueShareToken } from '../src/share-token.ts'
import { setKillTreeForTests, setSupervisorPlatformForTests, Supervisor, type TenantBackend } from '../src/supervisor.ts'
import { resetTenantLifecycleForTests } from '../src/tenant-lifecycle.ts'
import { loadUsers } from '../src/users.ts'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: spawnMock,
}))

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const HOST = 'lan.example:9090'
const roots: string[] = []
const servers: Server[] = []

afterEach(async () => {
  setSupervisorPlatformForTests(undefined)
  setKillTreeForTests(undefined)
  resetTenantLifecycleForTests()
  spawnMock.mockReset()
  for (const server of servers.splice(0)) {
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  }
  for (const root of roots.splice(0)) {
    try { chmodSync(root, 0o755) } catch { /* the temp root stays writable */ }
    rmSync(root, { recursive: true, force: true })
  }
})

beforeEach(() => {
  spawnMock.mockImplementation(() => {
    const child = new EventEmitter()
    queueMicrotask(() => { child.emit('exit', 1, null) })
    return child
  })
})

function deployment(yaml: string): GatewayConfig {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-life-'))
  roots.push(root)
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, yaml)
  return {
    usersFile,
    tenantRoot: join(root, 'tenants'),
    consoleSettingsFile: join(root, 'console-settings.yaml'),
    auditFile: join(root, 'audit.jsonl'),
    loginLinksFile: join(root, 'login-links.json'),
    consoleStateFile: join(root, 'console-state.yaml'),
    publishedDir: join(root, 'published'),
    tenantTemplate: '',
    patches: [],
    rolePatches: {},
    defaultRole: 'member',
    adminRoles: ['admin'],
    listenHost: '127.0.0.1',
    listenPort: 9090,
    basePort: 34000,
    portSpan: 32,
    startupTimeoutMs: 1000,
    idleTimeoutMs: 0,
    maxActiveBackends: 4,
    repoRoot: root,
    nodeExecutable: process.execPath,
    sessionMaxAgeMs: 86_400_000,
    tempRoot: '',
    loginLinkTtlMs: 3_600_000,
    secretFile: join(root, '.secret'),
    consoleOverlayDir: '',
    entitlementCatalogFile: join(root, 'catalog.json'),
    featureCatalogFile: join(root, 'features.yaml'),
  } as GatewayConfig
}

const PEOPLE = `users:
  - name: ann
    role: admin
  - name: mina
  - name: nils
`

class Recorder extends ServerResponse {
  status = 0
  body = ''
  constructor() { super(new IncomingMessage(new Socket())) }
  override writeHead(status: number): this { this.status = status; return this }
  json(): Record<string, unknown> { return JSON.parse(this.body) as Record<string, unknown> }
  override end(chunk?: unknown): this {
    if (typeof chunk === 'string') this.body += chunk
    else if (Buffer.isBuffer(chunk)) this.body += chunk.toString('utf8')
    return this
  }
}

function adminDelete(config: GatewayConfig, supervisor: Supervisor, name: string): Promise<Recorder> {
  const req = new IncomingMessage(new Socket())
  req.method = 'DELETE'
  req.url = `/__gw/admin/api/users/${name}`
  req.headers = { host: HOST, origin: `http://${HOST}` }
  req.push(null)
  const res = new Recorder()
  return handleAdminRequest(req, res, { config, supervisor, user: 'ann' }).then(() => res)
}

function shareRequest(body: string, token: string): IncomingMessage {
  const socket = new Socket()
  Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' })
  const req = new IncomingMessage(socket)
  req.method = 'POST'
  req.url = REPORT_SHARES_PATH
  req.headers = { authorization: `Bearer ${token}` }
  req.push(Buffer.from(body))
  req.push(null)
  return req
}

function deferred(): { promise: Promise<void>, release: () => void } {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

function signal(): { promise: Promise<void>, arrive: () => void } {
  let arrive!: () => void
  const promise = new Promise<void>(resolve => { arrive = resolve })
  return { promise, arrive }
}

function within<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`${label} timed out`)) }, 2000)
    promise.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}

class DeliveryPool extends Supervisor {
  readonly seen: string[] = []
  backend: TenantBackend = {
    user: 'nils', home: '', port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true,
  }
  override async ensureReady(user: string): Promise<TenantBackend> {
    this.seen.push(user)
    return this.backend
  }
}

function legacyBody(): string {
  return JSON.stringify({
    recipients: ['nils'],
    report: { id: 'report-1', title: 't', payload: { note: 'old-copy' } },
  })
}

function chunkBody(): string {
  return JSON.stringify({
    kind: 'attachment-chunk',
    protocol: 2,
    shareId: ADA,
    recipients: ['nils'],
    reportId: 'report-1',
    attachmentId: 'pic-1',
    index: 0,
    total: 1,
    dataB64: Buffer.from('png-bytes').toString('base64'),
  })
}

describe('delivery and deletion share one gate', () => {
  async function setup(): Promise<{ config: GatewayConfig, pool: DeliveryPool, posts: string[], closed: Promise<void> }> {
    const config = deployment(PEOPLE)
    const posts: string[] = []
    let markClosed!: () => void
    const closed = new Promise<void>(resolve => { markClosed = resolve })
    const server = createServer((req, res) => {
      req.once('aborted', markClosed)
      req.once('close', markClosed)
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
      req.once('end', () => {
        posts.push(body)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end('{}')
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const pool = new DeliveryPool(config)
    pool.backend = { ...pool.backend, port: (server.address() as AddressInfo).port }
    issueShareToken('mina', undefined)
    issueShareToken('nils', undefined)
    return { config, pool, posts, closed }
  }

  it('does not start a backend paused before ensureReady', async () => {
    const { config, pool, posts } = await setup()
    const token = issueShareToken('mina', undefined)
    const gate = deferred()
    const hit = signal()
    const response = new Recorder()
    const share = handleReportShare(shareRequest(legacyBody(), token), response, {
      config, supervisor: pool, hooks: { beforeReady: async () => { hit.arrive(); await gate.promise } },
    })
    await hit.promise
    const deleted = adminDelete(config, pool, 'nils')
    await within(share, 'share')
    const removal = await within(deleted, 'delete')
    gate.release()
    expect(pool.seen).toEqual([])
    expect(posts).toEqual([])
    expect(JSON.parse(response.body)).toEqual({ results: [{ name: 'nils', ok: false, reason: 'recipient_unavailable' }] })
    expect(removal.status).toBe(200)
    expect(loadUsers(config.usersFile).has('nils')).toBe(false)
    pool.shutdown()
  })

  it('does not post after the backend is ready or after the token is taken', async () => {
    for (const hook of ['afterReady', 'afterToken'] as const) {
      resetTenantLifecycleForTests()
      const { config, pool, posts } = await setup()
      const token = issueShareToken('mina', undefined)
      const gate = deferred()
      const hit = signal()
      const response = new Recorder()
      const share = handleReportShare(shareRequest(hook === 'afterToken' ? chunkBody() : legacyBody(), token), response, {
        config,
        supervisor: pool,
        hooks: { [hook]: async () => { hit.arrive(); await gate.promise } },
      })
      await hit.promise
      const deleted = adminDelete(config, pool, 'nils')
      await within(share, hook)
      await within(deleted, 'delete')
      gate.release()
      expect(pool.seen).toEqual(['nils'])
      expect(posts).toEqual([])
      expect(JSON.parse(response.body).results[0].ok).toBe(false)
      pool.shutdown()
    }
  })

  it('does not let a sender keep delivering on the old grant', async () => {
    const { config, pool, posts } = await setup()
    const token = issueShareToken('mina', undefined)
    const gate = deferred()
    const hit = signal()
    const response = new Recorder()
    const share = handleReportShare(shareRequest(legacyBody(), token), response, {
      config, supervisor: pool, hooks: { afterToken: async () => { hit.arrive(); await gate.promise } },
    })
    await hit.promise
    const deleted = adminDelete(config, pool, 'mina')
    await within(share, 'sender')
    await within(deleted, 'delete mina')
    gate.release()
    expect(posts).toEqual([])
    expect(JSON.parse(response.body)).toEqual({ results: [{ name: 'nils', ok: false, reason: 'internal' }] })
    const stale = new Recorder()
    await handleReportShare(shareRequest(legacyBody(), token), stale, { config, supervisor: pool })
    expect(stale.status).toBe(401)
    pool.shutdown()
  })

  it('aborts an in-flight body before a write and between two writes', async () => {
    const cases: Array<{ stage: 'before' | 'between', body: string }> = [
      { stage: 'before', body: legacyBody() },
      { stage: 'before', body: chunkBody() },
      { stage: 'between', body: legacyBody() },
      { stage: 'between', body: chunkBody() },
    ]
    for (const item of cases) {
      resetTenantLifecycleForTests()
      const config = deployment(PEOPLE)
      const home = join(config.tenantRoot, 'nils')
      mkdirSync(home, { recursive: true })
      const report = join(home, 'report.json')
      const delivery = join(home, 'delivery.json')
      const gate = deferred()
      const hit = signal()
      let dropped = false
      const server = createServer((req, res) => {
        req.socket?.once('close', () => { dropped = true })
        let raw = ''
        req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8') })
        req.once('end', () => {
          void (async () => {
            if (item.stage === 'between') {
              mkdirSync(home, { recursive: true })
              writeFileSync(report, raw)
            }
            hit.arrive()
            await gate.promise
            if (dropped || req.socket?.destroyed === true) { res.end(); return }
            mkdirSync(home, { recursive: true })
            writeFileSync(item.stage === 'between' ? delivery : report, raw)
            res.end('{}')
          })()
        })
      })
      servers.push(server)
      await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
      const pool = new DeliveryPool(config)
      pool.backend = { ...pool.backend, port: (server.address() as AddressInfo).port }
      const token = issueShareToken('mina', undefined)
      issueShareToken('nils', undefined)
      const share = handleReportShare(shareRequest(item.body, token), new Recorder(), { config, supervisor: pool })
      await within(hit.promise, item.stage)
      const deleted = adminDelete(config, pool, 'nils')
      await within(share, 'share')
      const removal = await within(deleted, 'delete')
      expect(removal.status).toBe(200)
      await within(new Promise<void>(resolve => {
        const timer = setInterval(() => {
          if (!dropped) return
          clearInterval(timer)
          resolve()
        }, 5)
      }), 'socket abort')
      gate.release()
      await new Promise<void>(resolve => { setImmediate(resolve) })
      expect(existsSync(report)).toBe(false)
      expect(existsSync(delivery)).toBe(false)
      pool.shutdown()
    }
  })

  it('removes a copy that landed before deletion, including after a same-name recreate', async () => {
    const { config, pool, posts } = await setup()
    const home = join(config.tenantRoot, 'nils')
    mkdirSync(home, { recursive: true })
    const copy = join(home, 'report.json')
    const server = servers.at(-1)
    if (server === undefined) throw new Error('missing server')
    server.removeAllListeners('request')
    server.on('request', (req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
      req.once('end', () => {
        writeFileSync(copy, body)
        posts.push(body)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end('{}')
      })
    })
    const token = issueShareToken('mina', undefined)
    const stale = issueShareToken('nils', undefined)
    const share = new Recorder()
    await handleReportShare(shareRequest(legacyBody(), token), share, { config, supervisor: pool })
    expect(JSON.parse(share.body)).toEqual({ results: [{ name: 'nils', ok: true }] })
    expect(readFileSync(copy, 'utf8')).toContain('old-copy')
    const removed = await adminDelete(config, pool, 'nils')
    expect(removed.status).toBe(200)
    expect(removed.json().ok).toBe(true)
    expect(existsSync(copy)).toBe(false)
    const again = new Recorder()
    await handleReportShare(shareRequest(legacyBody(), stale), again, { config, supervisor: pool })
    expect(again.status).toBe(401)
    const created = new IncomingMessage(new Socket())
    created.method = 'POST'
    created.url = '/__gw/admin/api/users'
    created.headers = { host: HOST, origin: `http://${HOST}` }
    created.push(Buffer.from(JSON.stringify({ users: [{ name: 'nils' }] })))
    created.push(null)
    const createdRes = new Recorder()
    await handleAdminRequest(created, createdRes, { config, supervisor: pool, user: 'ann' })
    expect(createdRes.status).toBe(200)
    expect((createdRes.json().results as Array<{ ok: boolean }>)[0]?.ok).toBe(true)
    expect(existsSync(copy)).toBe(false)
    pool.shutdown()
  })
})

describe('process exit and home ownership', () => {
  function plant(supervisor: Supervisor, user: string, child: ChildProcess): void {
    const home = join(supervisor['config'].tenantRoot, user)
    supervisor['backends'].set(user, {
      user, home, port: 1, cookies: new Map(), activeSockets: 0, lastActivity: Date.now(), ready: true, child,
    })
  }

  function childOf(onKill: () => void, exit: boolean, proved = true): ChildProcess {
    const emitter = new EventEmitter()
    const child = emitter as unknown as ChildProcess
    Object.defineProperty(child, 'pid', { value: 424242 })
    child.kill = () => {
      onKill()
      if (exit) setImmediate(() => {
        if (proved) emitter.emit('message', { type: 'tenant-tree-exit', ok: true, code: 0, graceful: true })
        emitter.emit('exit', 0, 'SIGTERM')
      })
      return true
    }
    return child
  }

  class FastExit extends Supervisor {
    protected override backendExitWaitMs(): number { return 50 }
  }

  it('deletes the home only after the backend has exited', async () => {
    const config = deployment(PEOPLE)
    const home = join(config.tenantRoot, 'nils')
    const copy = join(home, 'report.json')
    mkdirSync(home, { recursive: true })
    writeFileSync(copy, 'old-copy')
    const pool = new FastExit(config)
    let homeAtSignal = false
    plant(pool, 'nils', childOf(() => { homeAtSignal = existsSync(copy) }, true))
    const removed = await adminDelete(config, pool, 'nils')
    expect(removed.status).toBe(200)
    expect(homeAtSignal).toBe(true)
    expect(existsSync(home)).toBe(false)
    pool.shutdown()
  })

  it('does not treat the wrapper exiting as the tenant exiting', async () => {
    const config = deployment(PEOPLE)
    const home = join(config.tenantRoot, 'nils')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'report.json'), 'old-copy')
    const pool = new FastExit(config)
    plant(pool, 'nils', childOf(() => undefined, true, false))
    const removed = await adminDelete(config, pool, 'nils')
    expect(removed.json().ok).toBe(false)
    expect((removed.json().warnings as string[]).join('\n')).toMatch(/后端未退出/u)
    expect(existsSync(join(home, 'report.json'))).toBe(true)
    expect(existsSync(join(config.tenantRoot, '.home-delete-failed-nils'))).toBe(true)
    expect(existsSync(join(config.tenantRoot, '.login-deleted-nils'))).toBe(true)
    pool.shutdown()
  })

  it('keeps the home blocked when the backend ignores SIGTERM', async () => {
    const config = deployment(PEOPLE)
    const home = join(config.tenantRoot, 'nils')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'report.json'), 'old-copy')
    const pool = new FastExit(config)
    plant(pool, 'nils', childOf(() => undefined, false))
    const removed = await adminDelete(config, pool, 'nils')
    expect(removed.json().ok).toBe(false)
    expect((removed.json().warnings as string[]).join('\n')).toMatch(/后端未退出/u)
    expect(existsSync(join(home, 'report.json'))).toBe(true)
    expect(existsSync(join(config.tenantRoot, '.home-delete-failed-nils'))).toBe(true)
    await expect(pool.ensureReady('nils')).rejects.toThrow(/deletion in progress|previous home could not be deleted/u)
    pool.shutdown()
    resetTenantLifecycleForTests()
    const restarted = new Supervisor(config)
    try {
      await expect(restarted.ensureReady('nils')).rejects.toThrow(/previous home could not be deleted/u)
    } finally {
      restarted.shutdown()
    }
    expect(readFileSync(join(home, 'report.json'), 'utf8')).toBe('old-copy')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('stamps a legacy home before spawn and will not spawn a mismatched one', async () => {
    const config = deployment(`users:
  - name: bob
    sessionPrincipalId: ${ADA}
`)
    const home = join(config.tenantRoot, 'bob')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'report.json'), 'old-copy')
    const pool = new Supervisor(config)
    try {
      await expect(pool.ensureReady('bob')).rejects.toThrow(/exited/u)
      expect(readFileSync(join(home, '.gateway-home-owner'), 'utf8').trim()).toBe(ADA)
      expect(readFileSync(join(home, 'report.json'), 'utf8')).toBe('old-copy')
      expect(spawnMock).toHaveBeenCalled()
    } finally {
      pool.shutdown()
    }
    writeFileSync(config.usersFile, `users:\n  - name: bob\n    sessionPrincipalId: ${BOB}\n`)
    spawnMock.mockClear()
    const other = new Supervisor(config)
    try {
      await expect(other.ensureReady('bob')).rejects.toThrow(/not owned by the current account/u)
      expect(spawnMock).not.toHaveBeenCalled()
      expect(readFileSync(join(home, 'report.json'), 'utf8')).toBe('old-copy')
    } finally {
      other.shutdown()
    }
  })

  it('returns a ready backend for its own legacy home and stops a foreign one', async () => {
    const config = deployment(`users:
  - name: bob
    sessionPrincipalId: ${ADA}
`)
    const home = join(config.tenantRoot, 'bob')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'report.json'), 'old-copy')
    const pool = new Supervisor(config)
    const child = new EventEmitter() as unknown as ChildProcess
    plant(pool, 'bob', child)
    try {
      const ready = await pool.ensureReady('bob')
      expect(ready.user).toBe('bob')
      expect(readFileSync(join(home, '.gateway-home-owner'), 'utf8').trim()).toBe(ADA)
      expect(readFileSync(join(home, 'report.json'), 'utf8')).toBe('old-copy')
      expect(spawnMock).not.toHaveBeenCalled()
      writeFileSync(config.usersFile, `users:\n  - name: bob\n    sessionPrincipalId: ${BOB}\n`)
      await expect(pool.ensureReady('bob')).rejects.toThrow(/not owned by the current account/u)
      expect(readFileSync(join(home, 'report.json'), 'utf8')).toBe('old-copy')
    } finally {
      pool.shutdown()
    }
  })
})

describe('a share status matches the recipient store across drain', () => {
  function scriptedChild(): { child: ChildProcess, sent: unknown[], kills: string[] } {
    const sent: unknown[] = []
    const kills: string[] = []
    const emitter = new EventEmitter()
    const child = emitter as unknown as ChildProcess
    Object.defineProperty(child, 'pid', { value: 780_001 })
    child.send = (message: unknown) => { sent.push(message); return true }
    child.kill = ((code?: NodeJS.Signals | number) => {
      kills.push(typeof code === 'string' ? code : String(code ?? ''))
      return true
    }) as ChildProcess['kill']
    return { child, sent, kills }
  }

  function signals(platform: 'win32' | 'linux', sent: unknown[], kills: string[]): number {
    if (platform === 'win32') {
      return sent.filter(message => typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'tenant-stop').length
    }
    return kills.length
  }

  function body(reportId: string): string {
    return JSON.stringify({
      recipients: ['nils'],
      report: { id: reportId, title: 't', payload: { note: reportId } },
    })
  }

  for (const platform of ['win32', 'linux'] as const) {
    it(`returns success for a ${platform} commit already in flight when stop is requested`, async () => {
      setSupervisorPlatformForTests(platform)
      setKillTreeForTests(() => undefined)
      const config = deployment(PEOPLE)
      const reportId = `commit-${platform}`
      const copy = join(config.tenantRoot, 'nils', 'report.json')
      const gate = deferred()
      const hit = signal()
      const server = createServer((req, res) => {
        let raw = ''
        req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8') })
        req.once('end', () => {
          void (async () => {
            hit.arrive()
            await gate.promise
            mkdirSync(join(config.tenantRoot, 'nils'), { recursive: true })
            writeFileSync(copy, raw)
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            res.end('{}')
          })()
        })
      })
      servers.push(server)
      await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
      const pool = new DeliveryPool(config)
      const runner = scriptedChild()
      const port = (server.address() as AddressInfo).port
      pool.backend = { ...pool.backend, port, child: runner.child, ready: true, home: join(config.tenantRoot, 'nils') }
      pool['backends'].set('nils', pool.backend)
      const token = issueShareToken('mina', undefined)
      issueShareToken('nils', undefined)
      const response = new Recorder()
      const share = handleReportShare(shareRequest(body(reportId), token), response, { config, supervisor: pool })
      await within(hit.promise, 'commit')
      expect(pool.stopTenant('nils', 'restarted from the admin console by ann')).toBe(true)
      expect(signals(platform, runner.sent, runner.kills)).toBe(0)
      expect(existsSync(copy)).toBe(false)
      gate.release()
      await within(share, 'share')
      const result = (JSON.parse(response.body).results as { name: string, ok: boolean }[])[0]
      const stored = existsSync(copy) && readFileSync(copy, 'utf8').includes(reportId)
      expect(result).toEqual({ name: 'nils', ok: true })
      expect(stored).toBe(true)
      expect(result?.ok).toBe(stored)
      expect(signals(platform, runner.sent, runner.kills)).toBe(1)
      pool.shutdown()
    })

    it(`rejects a ${platform} share that starts after drain and does not write later`, async () => {
      setSupervisorPlatformForTests(platform)
      setKillTreeForTests(() => undefined)
      const config = deployment(PEOPLE)
      const reportId = `drain-${platform}`
      const copy = join(config.tenantRoot, 'nils', 'report.json')
      const gate = deferred()
      let entered = false
      const server = createServer((req, res) => {
        let raw = ''
        req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8') })
        req.once('end', () => {
          entered = true
          void (async () => {
            await gate.promise
            mkdirSync(join(config.tenantRoot, 'nils'), { recursive: true })
            writeFileSync(copy, raw)
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            res.end('{}')
          })()
        })
      })
      servers.push(server)
      await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
      const pool = new DeliveryPool(config)
      const runner = scriptedChild()
      const port = (server.address() as AddressInfo).port
      pool.backend = { ...pool.backend, port, child: runner.child, ready: true, home: join(config.tenantRoot, 'nils') }
      pool['backends'].set('nils', pool.backend)
      expect(pool.stopTenant('nils', 'restarted from the admin console by ann')).toBe(true)
      expect(signals(platform, runner.sent, runner.kills)).toBe(1)
      const token = issueShareToken('mina', undefined)
      issueShareToken('nils', undefined)
      const response = new Recorder()
      await within(handleReportShare(shareRequest(body(reportId), token), response, { config, supervisor: pool }), 'share')
      const result = (JSON.parse(response.body).results as { name: string, ok: boolean, reason?: string }[])[0]
      expect(result).toEqual({ name: 'nils', ok: false, reason: 'recipient_unavailable' })
      expect(entered).toBe(false)
      expect(signals(platform, runner.sent, runner.kills)).toBe(1)
      gate.release()
      await new Promise<void>(resolve => { setImmediate(resolve) })
      const stored = existsSync(copy) && readFileSync(copy, 'utf8').includes(reportId)
      expect(stored).toBe(false)
      expect(result?.ok).toBe(stored)
      pool.shutdown()
    })
  }
})
