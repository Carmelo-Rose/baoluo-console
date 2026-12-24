/**
 * Tests for the collector-facing luopan delivery endpoint.
 *
 * The properties that matter are the fences: no loopback, no token, no
 * configured lane — no delivery. And on the happy path the recipient's
 * backend must receive the lane's pinned mapping (user, workspace, scope
 * prefixes) rather than anything the collector asked for, because the
 * collector is never allowed to name a tenant.
 */

import { createServer, IncomingMessage, Server, ServerResponse, type OutgoingHttpHeader, type OutgoingHttpHeaders } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import type { ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { setLuopanRecipients } from '../src/console-settings.ts'
import {
  BACKEND_DELIVERIES_PATH, handleLuopanDelivery, LUOPAN_TOKEN_HEADER,
} from '../src/luopan-deliveries.ts'
import { proxyHttp } from '../src/proxy.ts'
import { Supervisor, type TenantBackend } from '../src/supervisor.ts'

const TOKEN = 'collector-shared-token'

const roots: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>(settle => { server.close(() => { settle() }) })
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function deployment(options: { lanes?: GatewayConfig['luopan'] extends infer T ? T : never, noTokenFile?: boolean, users?: string[] } = {}): GatewayConfig {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-luopan-'))
  roots.push(root)
  const tokenFile = join(root, 'token')
  writeFileSync(tokenFile, `${TOKEN}\n`)
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, `users:\n${(options.users ?? ['dashen', 'fupei', 'admin', 'jalen']).map(name => `  - name: ${name}\n`).join('')}`)
  return {
    usersFile,
    consoleSettingsFile: join(root, 'console-settings.yaml'),
    publishedDir: join(root, 'published'),
    tenantRoot: join(root, 'tenants'),
    tempRoot: '',
    luopan: options.noTokenFile === true
      ? { tokenFile: '', lanes: {} }
      : {
        tokenFile,
        lanes: options.lanes?.lanes ?? {
          main: { recipients: [{ user: 'dashen', workspace: 'luopan' }], scopePrefixes: ['video_order'] },
          acc: { recipients: [{ user: 'fupei', workspace: 'luopan' }], scopePrefixes: ['video_acc'] },
        },
      },
  } as GatewayConfig
}

function picksDeployment(): GatewayConfig {
  const config = deployment({ lanes: { tokenFile: '', dbPath: '', lanes: {
    picks: { recipients: [{ user: 'dashen', workspace: '' }, { user: 'fupei', workspace: '' }], scopePrefixes: [] },
    main: { recipients: [{ user: 'fupei', workspace: '' }], scopePrefixes: ['video_order'] },
  } } })
  const root = dirname(config.usersFile)
  const shared = join(root, 'shared.yaml')
  const base = join(root, 'base.yaml')
  const overlays = join(root, 'overlays')
  mkdirSync(overlays)
  writeFileSync(shared, '- insert:\n    - id: luopan-picks-access\n      name: access-plugin\n      disabled: true\n    - id: luopan-report\n      name: report-plugin\n    - id: ui-luopan-report\n      name: ui-plugin\n')
  writeFileSync(base, '[]\n')
  writeFileSync(config.usersFile, 'users:\n  - name: dashen\n    role: enabled-child\n  - name: fupei\n    role: member\n')
  writeFileSync(join(root, 'console-state.yaml'), 'roles:\n  - name: enabled-child\n    base: member\n')
  writeFileSync(join(overlays, 'enabled-child.cordis.patch.yml'), '- id: luopan-picks-access\n  disabled: false\n')
  return { ...config, patches: [shared], rolePatches: { member: [base] }, defaultRole: 'member', consoleOverlayDir: overlays, consoleStateFile: join(root, 'console-state.yaml') }
}

/**
 * A socket whose peer is the address the case names, which is the one fact the
 * loopback fence reads off the connection.
 */
function socketAt(remoteAddress: string): Socket {
  const socket = new Socket()
  Object.defineProperty(socket, 'remoteAddress', { value: remoteAddress })
  return socket
}

function request(
  method: string,
  body: unknown,
  options: {
    token?: string | undefined
    remoteAddress?: string | undefined
    raw?: string | undefined
    url?: string
    headers?: Record<string, string>
  } = {},
): IncomingMessage {
  const req = new IncomingMessage(socketAt(options.remoteAddress ?? '127.0.0.1'))
  req.method = method
  req.url = options.url ?? '/__gw/internal/luopan-deliveries'
  req.headers = options.headers ?? (options.token === undefined ? {} : { [LUOPAN_TOKEN_HEADER]: options.token })
  const payload = options.raw ?? JSON.stringify(body)
  if (payload !== '') req.push(Buffer.from(payload))
  req.push(null)
  // Node reports a request its parser never marked `complete` as `aborted` when
  // it auto-destroys after EOF, and `proxyHttp` destroys its upstream on `aborted`.
  req.complete = true
  return req
}

/**
 * A real `ServerResponse` over an unconnected socket, with the writes recorded
 * rather than serialized, so nothing reaches a wire. `completed` settles on
 * `end` because a fire-and-forget caller such as `proxyHttp` returns nothing.
 */
class Recorder extends ServerResponse {
  status = 0
  override headersSent = false
  headers: Record<string, string> = {}
  body = ''
  readonly completed = Promise.withResolvers<void>()

  constructor() {
    super(new IncomingMessage(new Socket()))
  }

  override writeHead(
    status: number,
    reasonOrHeaders?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
    headers?: OutgoingHttpHeaders | OutgoingHttpHeader[],
  ): this {
    this.status = status
    this.headersSent = true
    const record = typeof reasonOrHeaders === 'string' ? headers : reasonOrHeaders
    if (record !== undefined) Object.assign(this.headers, record)
    return this
  }

  override write(chunk: unknown): boolean {
    this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    return true
  }

  override end(chunk?: unknown): this {
    if (chunk !== undefined) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    this.completed.resolve()
    return this
  }
}

/**
 * A `Supervisor` handing out the backends the case prepared: nothing spawns,
 * and `asked` records the tenant names it was called with.
 */
class FakeSupervisor extends Supervisor {
  constructor(
    config: GatewayConfig,
    private readonly backendFor: (user: string) => TenantBackend,
    private readonly asked: string[] = [],
  ) {
    super(config)
  }

  override async ensureReady(user: string): Promise<TenantBackend> {
    this.asked.push(user)
    return this.backendFor(user)
  }
}

function supervisorFor(config: GatewayConfig, backend: TenantBackend, seen: string[] = []): Supervisor {
  return new FakeSupervisor(config, () => backend, seen)
}

interface CapturedDelivery {
  path: string | undefined
  token: string | undefined
  cookie: string | undefined
  body: string
}

/** A stand-in tenant backend: captures the forwarded delivery, replies 200. */
async function fakeBackend(replyStatus = 200, replyBody = '{"reportId":"r1","sessionId":"s1","url":"/s/s1?report=r1"}'): Promise<{ backend: TenantBackend, captured: CapturedDelivery }> {
  const captured: CapturedDelivery = { path: undefined, token: undefined, cookie: undefined, body: '' }
  const server = createServer((req, res) => {
    captured.path = req.url
    captured.token = req.headers[LUOPAN_TOKEN_HEADER] as string | undefined
    captured.cookie = req.headers.cookie
    req.on('data', (chunk: Buffer) => { captured.body += chunk.toString('utf8') })
    req.once('end', () => {
      res.writeHead(replyStatus, { 'content-type': 'application/json; charset=utf-8' })
      res.end(replyBody)
    })
  })
  servers.push(server)
  await new Promise<void>(settle => { server.listen(0, '127.0.0.1', settle) })
  const { port } = server.address() as AddressInfo
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-backend-'))
  roots.push(root)
  const backend: TenantBackend = {
    user: 'dashen',
    home: join(root, 'dashen'),
    child: {} as ChildProcess,
    port,
    cookies: new Map([['dsh-auth-x', 'backend-cookie']]),
    activeSockets: 0,
    lastActivity: 0,
    ready: true,
  }
  return { backend, captured }
}

describe('handleLuopanDelivery', () => {
  it('returns failure when a later recipient workspace changes while the first waits', async () => {
    const config = deployment()
    setLuopanRecipients(config, 'main', [{ user: 'admin', workspace: 'old-a' }, { user: 'jalen', workspace: 'old-b' }])
    const first = await fakeBackend(), second = await fakeBackend()
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    class WaitingSupervisor extends FakeSupervisor {
      override async ensureReady(user: string): Promise<TenantBackend> {
        if (user === 'admin') { entered.resolve(); await release.promise }
        return super.ensureReady(user)
      }
    }
    const pool = new WaitingSupervisor(config, user => user === 'admin' ? first.backend : second.backend)
    const res = new Recorder()
    try {
      const pending = handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'batch-one' }, { token: TOKEN }), res, { config, supervisor: pool })
      await entered.promise
      setLuopanRecipients(config, 'main', [{ user: 'admin', workspace: 'old-a' }, { user: 'jalen', workspace: 'new-b' }])
      release.resolve(); await pending
      expect(first.captured.body).not.toBe('')
      expect(second.captured.body).toBe('')
      expect(res.status).toBe(502)
      expect(res.body).toContain('workspace changed')
    } finally { release.resolve(); pool.shutdown() }
  })
  it('rechecks a later recipient grant after the first backend waits', async () => {
    const config = picksDeployment()
    writeFileSync(config.usersFile, 'users:\n  - name: dashen\n    role: enabled-child\n  - name: fupei\n    role: enabled-child\n')
    const first = await fakeBackend(), second = await fakeBackend()
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    class WaitingSupervisor extends FakeSupervisor {
      override async ensureReady(user: string): Promise<TenantBackend> {
        if (user === 'dashen') { entered.resolve(); await release.promise }
        return super.ensureReady(user)
      }
    }
    const pool = new WaitingSupervisor(config, user => user === 'dashen' ? first.backend : second.backend)
    const res = new Recorder()
    try {
      const pending = handleLuopanDelivery(request('POST', { version: 1, lane: 'picks', batchId: 'picks-one' }, { token: TOKEN }), res, { config, supervisor: pool })
      await entered.promise
      writeFileSync(config.usersFile, 'users:\n  - name: dashen\n    role: enabled-child\n  - name: fupei\n    role: member\n')
      release.resolve()
      await pending
      expect(res.status).toBe(200)
      expect(first.captured.body).not.toBe('')
      expect(second.captured.body).toBe('')
    } finally { release.resolve(); pool.shutdown() }
  })
  it.each(['main', 'acc'])('skips unauthorized recipients for %s algorithm picks without blocking later recipients', async lane => {
    const config = picksDeployment()
    config.luopan!.lanes[lane] = {
      recipients: [{ user: 'fupei', workspace: '' }, { user: 'dashen', workspace: '' }],
      scopePrefixes: [lane === 'main' ? 'video_order' : 'video_acc'],
    }
    const seen: string[] = []
    const { backend } = await fakeBackend()
    const supervisor = supervisorFor(config, backend, seen)
    const picks = new Recorder()
    await handleLuopanDelivery(request('POST', { version: 1, lane, batchId: 'picks-b1' }, { token: TOKEN }), picks, { config, supervisor })
    expect(picks.status).toBe(200)
    expect(seen).toEqual(['dashen'])

    seen.length = 0
    const report = new Recorder()
    await handleLuopanDelivery(request('POST', { version: 1, lane, batchId: 'report-b1' }, { token: TOKEN }), report, { config, supervisor })
    expect(report.status).toBe(200)
    expect(seen).toEqual(['fupei', 'dashen'])
  })

  it('delivers picks only to an enabled inherited role while leaving reports independent', async () => {
    const config = picksDeployment()
    const seen: string[] = []
    const { backend } = await fakeBackend()
    const supervisor = supervisorFor(config, backend, seen)
    const picks = new Recorder()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'picks', batchId: 'b1' }, { token: TOKEN }), picks, { config, supervisor })
    expect(picks.status).toBe(200)
    expect(seen).toEqual(['dashen'])
    const report = new Recorder()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b2' }, { token: TOKEN }), report, { config, supervisor })
    expect(report.status).toBe(200)
    expect(seen).toEqual(['dashen', 'fupei'])
  })

  it('drops picks when all registered recipients are denied', async () => {
    const config = picksDeployment()
    writeFileSync(join(config.consoleOverlayDir, 'enabled-child.cordis.patch.yml'), '- id: luopan-picks-access\n  disabled: true\n')
    const seen: string[] = []
    const { backend } = await fakeBackend()
    const res = new Recorder()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'picks', batchId: 'b1' }, { token: TOKEN }), res, { config, supervisor: supervisorFor(config, backend, seen) })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ skipped: true, reason: expect.stringContaining('no eligible recipient') })
    expect(JSON.parse(res.body).reason).toContain('without picks access: dashen, fupei')
    expect(JSON.parse(res.body).reason).not.toContain('unregistered')
    expect(seen).toEqual([])
  })

  it('distinguishes unregistered and unauthorized recipients when both are skipped', async () => {
    const config = picksDeployment()
    writeFileSync(config.usersFile, 'users:\n  - name: fupei\n    role: member\n')
    const seen: string[] = []
    const { backend } = await fakeBackend()
    const res = new Recorder()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'picks', batchId: 'b1' }, { token: TOKEN }), res, { config, supervisor: supervisorFor(config, backend, seen) })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body).reason).toContain('unregistered: dashen')
    expect(JSON.parse(res.body).reason).toContain('without picks access: fupei')
    expect(seen).toEqual([])
  })

  it('does not deliver picks when either report prerequisite is disabled', async () => {
    for (const id of ['luopan-report', 'ui-luopan-report']) {
      const config = picksDeployment()
      writeFileSync(join(config.consoleOverlayDir, 'enabled-child.cordis.patch.yml'), `- id: luopan-picks-access\n  disabled: false\n- id: ${id}\n  disabled: true\n`)
      const seen: string[] = []
      const { backend } = await fakeBackend()
      const res = new Recorder()
      await handleLuopanDelivery(request('POST', { version: 1, lane: 'picks', batchId: 'b1' }, { token: TOKEN }), res, { config, supervisor: supervisorFor(config, backend, seen) })
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body)).toMatchObject({ skipped: true })
      expect(seen).toEqual([])
    }
  })

  it('fails without delivering if a role is unknown or an access row is indeterminate', async () => {
    const config = picksDeployment()
    const seen: string[] = []
    const { backend } = await fakeBackend()
    const supervisor = supervisorFor(config, backend, seen)
    writeFileSync(config.usersFile, 'users:\n  - name: dashen\n    role: unknown\n  - name: fupei\n    role: member\n')
    const unknown = new Recorder()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'picks', batchId: 'b1' }, { token: TOKEN }), unknown, { config, supervisor })
    expect(unknown.status).toBe(503)
    expect(unknown.body).toContain('unknown')
    writeFileSync(config.usersFile, 'users:\n  - name: dashen\n    role: enabled-child\n  - name: fupei\n    role: member\n')
    writeFileSync(join(config.consoleOverlayDir, 'enabled-child.cordis.patch.yml'), '- id: luopan-picks-access\n  disabled: !!js process.env.FLAG\n')
    const indeterminate = new Recorder()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'picks', batchId: 'b1' }, { token: TOKEN }), indeterminate, { config, supervisor })
    expect(indeterminate.status).toBe(503)
    expect(seen).toEqual([])
  })

  it('rejects non-POST methods', async () => {
    const res = new Recorder()
    const seen: string[] = []
    const { backend } = await fakeBackend()
    const config = deployment()
    await handleLuopanDelivery(request('GET', {}, { token: TOKEN }), res, {
      config, supervisor: supervisorFor(config, backend, seen),
    })
    expect(res.status).toBe(405)
    expect(seen).toEqual([])
  })

  it('answers 404 when the endpoint is not configured', async () => {
    const res = new Recorder()
    const { backend } = await fakeBackend()
    const config = deployment({ noTokenFile: true })
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b1' }, { token: TOKEN }), res, {
      config, supervisor: supervisorFor(config, backend),
    })
    expect(res.status).toBe(404)
  })

  it('answers 404 to a non-loopback caller even with a valid token', async () => {
    const res = new Recorder()
    const { backend } = await fakeBackend()
    const config = deployment()
    await handleLuopanDelivery(
      request('POST', { version: 1, lane: 'main', batchId: 'b1' }, { token: TOKEN, remoteAddress: '203.0.113.66' }),
      res,
      { config, supervisor: supervisorFor(config, backend) },
    )
    expect(res.status).toBe(404)
  })

  it('answers 401 without a token, and to a wrong token, saying nothing more', async () => {
    const { backend } = await fakeBackend()
    const config = deployment()
    for (const token of [undefined, 'wrong-token']) {
      const res = new Recorder()
      await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b1' }, { token }), res, {
        config, supervisor: supervisorFor(config, backend),
      })
      expect(res.status).toBe(401)
      expect(res.body).toBe('{"error":"unauthorized"}')
    }
  })

  it('rejects malformed bodies, wrong versions, and bad batch ids', async () => {
    const { backend } = await fakeBackend()
    const config = deployment()
    const cases: Array<{ body?: unknown, raw?: string }> = [
      { raw: 'not json' },
      { body: { version: 2, lane: 'main', batchId: 'b1' } },
      { body: { version: 1, lane: 'main' } },
      { body: { version: 1, lane: 'main', batchId: 'has space' } },
      { body: { version: 1, lane: 'main', batchId: '' } },
      { body: ['version', 1] },
    ]
    for (const entry of cases) {
      const res = new Recorder()
      await handleLuopanDelivery(
        request('POST', entry.body, { token: TOKEN, raw: entry.raw }), res,
        { config, supervisor: supervisorFor(config, backend) },
      )
      expect(res.status).toBe(400)
    }
  })

  it('rejects a lane the config does not define', async () => {
    const res = new Recorder()
    const seen: string[] = []
    const { backend } = await fakeBackend()
    const config = deployment()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'root', batchId: 'b1' }, { token: TOKEN }), res, {
      config, supervisor: supervisorFor(config, backend, seen),
    })
    expect(res.status).toBe(400)
    expect(seen).toEqual([])
  })

  it('forwards the lane\u2019s pinned mapping to the recipient backend and relays the reply', async () => {
    const { backend, captured } = await fakeBackend()
    const seen: string[] = []
    const res = new Recorder()
    const config = deployment()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'main:run42:abc' }, { token: TOKEN }), res, {
      config, supervisor: supervisorFor(config, backend, seen),
    })
    expect(seen).toEqual(['dashen'])
    expect(captured.path).toBe(BACKEND_DELIVERIES_PATH)
    expect(captured.token).toBe(TOKEN)
    expect(captured.cookie).toBe('dsh-auth-x=backend-cookie')
    expect(JSON.parse(captured.body)).toEqual({
      version: 1,
      lane: 'main',
      batchId: 'main:run42:abc',
      user: 'dashen',
      workspace: 'luopan',
      scopePrefixes: ['video_order'],
    })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ reportId: 'r1', sessionId: 's1', url: '/s/s1?report=r1' })
  })

  it('routes the acc lane to its own recipient and scope', async () => {
    const { backend, captured } = await fakeBackend()
    const seen: string[] = []
    const res = new Recorder()
    const config = deployment()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'acc', batchId: 'b-acc' }, { token: TOKEN }), res, {
      config, supervisor: supervisorFor(config, backend, seen),
    })
    expect(res.status).toBe(200)
    expect(seen).toEqual(['fupei'])
    expect(JSON.parse(captured.body).scopePrefixes).toEqual(['video_acc'])
  })

  it('relays a backend failure status rather than inventing success', async () => {
    const { backend } = await fakeBackend(500, '{"error":"duplicate batch"}')
    const res = new Recorder()
    const config = deployment()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b1' }, { token: TOKEN }), res, {
      config, supervisor: supervisorFor(config, backend),
    })
    expect(res.status).toBe(500)
    expect(res.body).toBe('{"error":"duplicate batch"}')
  })

  it('delivers to every recipient of a lane, each with its own workspace, and relays the first reply', async () => {
    const first = await fakeBackend(200, '{"reportId":"1","sessionId":"luopan-main-2026-09-23","url":"/?session=luopan-main-2026-09-23&report=1"}')
    const second = await fakeBackend(200, '{"reportId":"4","sessionId":"luopan-main-2026-09-23","url":"/?session=luopan-main-2026-09-23&report=4"}')
    const seen: string[] = []
    const res = new Recorder()
    const config = deployment({
      lanes: {
        tokenFile: '',
        lanes: {
          main: {
            recipients: [{ user: 'admin', workspace: '/workspace/baoluo-lab/fixtures' }, { user: 'jalen', workspace: '/workspace/baoluo-lab/fixtures' }],
            scopePrefixes: ['video_order'],
          },
        },
      },
    })
    const supervisor = new FakeSupervisor(config, user => (user === 'admin' ? first.backend : second.backend), seen)
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b-two' }, { token: TOKEN }), res, { config, supervisor })
    expect(seen).toEqual(['admin', 'jalen'])
    expect(JSON.parse(first.captured.body)).toMatchObject({ user: 'admin', workspace: '/workspace/baoluo-lab/fixtures', batchId: 'b-two' })
    expect(JSON.parse(second.captured.body)).toMatchObject({ user: 'jalen', workspace: '/workspace/baoluo-lab/fixtures', batchId: 'b-two' })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ reportId: '1' })
  })

  it('fails the whole delivery when a later recipient refuses it, so the collector retries', async () => {
    const first = await fakeBackend()
    const second = await fakeBackend(400, '{"error":"workspace resolves to nothing"}')
    const res = new Recorder()
    const config = deployment({
      lanes: {
        tokenFile: '',
        lanes: { main: { recipients: [{ user: 'admin', workspace: '' }, { user: 'jalen', workspace: '' }], scopePrefixes: ['video_order'] } },
      },
    })
    const supervisor = new FakeSupervisor(config, user => (user === 'admin' ? first.backend : second.backend), [])
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b1' }, { token: TOKEN }), res, { config, supervisor })
    expect(first.captured.body).not.toBe('')
    expect(res.status).toBe(400)
    expect(res.body).toBe('{"error":"workspace resolves to nothing"}')
  })

  it('continues to later recipients after a backend rejects a delivery but keeps the batch pending', async () => {
    const first = await fakeBackend()
    const blocked = await fakeBackend(405, '')
    const last = await fakeBackend()
    const seen: string[] = []
    const config = deployment({ lanes: { tokenFile: '', lanes: {
      acc: { recipients: [
        { user: 'admin', workspace: '' }, { user: 'dashen', workspace: '' }, { user: 'jalen', workspace: '' },
      ], scopePrefixes: ['video_acc'] },
    } } })
    const supervisor = new FakeSupervisor(config, user => user === 'admin' ? first.backend : user === 'dashen' ? blocked.backend : last.backend, seen)
    const res = new Recorder()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'acc', batchId: 'b1' }, { token: TOKEN }), res, { config, supervisor })
    expect(seen).toEqual(['admin', 'dashen', 'jalen'])
    expect(JSON.parse(last.captured.body)).toMatchObject({ user: 'jalen', batchId: 'b1' })
    expect(res.status).toBe(405)
  })

  it('retries a recipient after a temporary startup failure', async () => {
    const { backend } = await fakeBackend()
    const config = deployment({ lanes: { tokenFile: '', lanes: {
      main: { recipients: [{ user: 'admin', workspace: '' }], scopePrefixes: ['video_order'] },
    } } })
    let attempts = 0
    const supervisor = new FakeSupervisor(config, () => {
      if (++attempts === 1) throw new Error('temporary failure')
      return backend
    })
    const envelope = { version: 1, lane: 'main', batchId: 'recover-batch' }
    const failed = new Recorder()
    await handleLuopanDelivery(request('POST', envelope, { token: TOKEN }), failed, { config, supervisor })
    const recovered = new Recorder()
    await handleLuopanDelivery(request('POST', envelope, { token: TOKEN }), recovered, { config, supervisor })
    expect(failed.status).toBe(502)
    expect(recovered.status).toBe(200)
    expect(attempts).toBe(2)
  })

  it('continues to later recipients after a backend fails to start', async () => {
    const { backend, captured } = await fakeBackend()
    const config = deployment({ lanes: { tokenFile: '', lanes: {
      acc: { recipients: [{ user: 'admin', workspace: '' }, { user: 'jalen', workspace: '' }], scopePrefixes: ['video_acc'] },
    } } })
    const supervisor = new FakeSupervisor(config, user => {
      if (user === 'admin') throw new Error('backend unavailable')
      return backend
    })
    const res = new Recorder()
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'acc', batchId: 'b1' }, { token: TOKEN }), res, { config, supervisor })
    expect(JSON.parse(captured.body)).toMatchObject({ user: 'jalen', batchId: 'b1' })
    expect(res.status).toBe(502)
  })

  it('skips a recipient who is not in users.yaml yet and delivers to the rest', async () => {
    const { backend, captured } = await fakeBackend()
    const seen: string[] = []
    const res = new Recorder()
    const config = deployment({
      users: ['jalen'],
      lanes: {
        tokenFile: '',
        lanes: { main: { recipients: [{ user: 'admin', workspace: '' }, { user: 'jalen', workspace: '' }], scopePrefixes: ['video_order'] } },
      },
    })
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b1' }, { token: TOKEN }), res, {
      config, supervisor: supervisorFor(config, backend, seen),
    })
    expect(seen).toEqual(['jalen'])
    expect(JSON.parse(captured.body)).toMatchObject({ user: 'jalen' })
    expect(res.status).toBe(200)
  })

  it('starts nobody and drops the batch with an accepted answer when no recipient is registered', async () => {
    const { backend } = await fakeBackend()
    const seen: string[] = []
    const res = new Recorder()
    const config = deployment({ users: [] })
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b1' }, { token: TOKEN }), res, {
      config, supervisor: supervisorFor(config, backend, seen),
    })
    expect(seen).toEqual([])
    // The collector records only a 200 carrying reportId and sessionId as published;
    // anything else it retries every window, backlog first.
    expect(res.status).toBe(200)
    const body = JSON.parse(res.body) as Record<string, unknown>
    expect(body).toMatchObject({ reportId: 'skipped', sessionId: 'skipped', skipped: true })
    expect(String(body.reason)).toContain('dashen')
  })

  it('delivers to the recipients the admin console set, not the config file ones', async () => {
    const { backend, captured } = await fakeBackend()
    const seen: string[] = []
    const res = new Recorder()
    const config = deployment()
    setLuopanRecipients(config, 'main', [{ user: 'jalen', workspace: '/workspace/baoluo-lab/fixtures' }])
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b1' }, { token: TOKEN }), res, {
      config, supervisor: supervisorFor(config, backend, seen),
    })
    expect(seen).toEqual(['jalen'])
    expect(JSON.parse(captured.body)).toMatchObject({ user: 'jalen', workspace: '/workspace/baoluo-lab/fixtures', scopePrefixes: ['video_order'] })
    expect(res.status).toBe(200)
  })

  it('drops the batch when the admin console emptied the lane', async () => {
    const { backend } = await fakeBackend()
    const seen: string[] = []
    const res = new Recorder()
    const config = deployment()
    setLuopanRecipients(config, 'main', [])
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b1' }, { token: TOKEN }), res, {
      config, supervisor: supervisorFor(config, backend, seen),
    })
    expect(seen).toEqual([])
    expect(JSON.parse(res.body)).toMatchObject({ skipped: true })
    expect(String(JSON.parse(res.body).reason)).toContain('no recipients configured')
  })

  it('answers 502 when the recipient backend will not start', async () => {
    const res = new Recorder()
    const config = deployment()
    const supervisor = new FakeSupervisor(config, () => {
      throw new Error('role typo')
    })
    await handleLuopanDelivery(request('POST', { version: 1, lane: 'main', batchId: 'b1' }, { token: TOKEN }), res, {
      config, supervisor,
    })
    expect(res.status).toBe(502)
    expect(res.body).toContain('role typo')
  })
})

describe('luopan lane config', () => {
  function configFile(body: string): string {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-luopan-config-'))
    roots.push(root)
    const file = join(root, 'gateway.config.yaml')
    writeFileSync(file, body)
    return file
  }

  it('reads a recipients list and the inline single-recipient form', () => {
    const config = loadGatewayConfig(configFile([
      'luopan:',
      '  tokenFile: token',
      '  lanes:',
      '    main:',
      '      scopePrefixes: [video_order]',
      '      recipients:',
      '        - { user: admin, workspace: "/workspace/baoluo-lab/fixtures" }',
      '        - { user: jalen }',
      '    acc:',
      '      user: admin',
      '      workspace: w',
      '      scopePrefixes: [video_acc]',
      '',
    ].join('\n')))
    expect(config.luopan?.lanes).toEqual({
      main: { recipients: [{ user: 'admin', workspace: '/workspace/baoluo-lab/fixtures' }, { user: 'jalen', workspace: '' }], scopePrefixes: ['video_order'] },
      acc: { recipients: [{ user: 'admin', workspace: 'w' }], scopePrefixes: ['video_acc'] },
    })
  })

  it('accepts a lane whose recipients are left to the admin console, and refuses a duplicated one', () => {
    const lanes = loadGatewayConfig(configFile('luopan:\n  lanes:\n    main:\n      scopePrefixes: [video_order]\n    acc:\n      recipients: []\n')).luopan?.lanes
    expect(lanes?.main?.recipients).toEqual([])
    expect(lanes?.acc?.recipients).toEqual([])
    expect(() => loadGatewayConfig(configFile('luopan:\n  lanes:\n    main:\n      recipients: [{ user: a }, { user: a }]\n')))
      .toThrow(/twice/)
  })
})

describe('proxyHttp header stripping', () => {
  it('never relays a browser\u2019s authorization or luopan token header to a backend', async () => {
    let seenAuthorization: string | undefined = 'unset'
    let seenToken: string | undefined = 'unset'
    const server = createServer((req, res) => {
      seenAuthorization = req.headers.authorization
      seenToken = req.headers[LUOPAN_TOKEN_HEADER] as string | undefined
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    })
    servers.push(server)
    await new Promise<void>(settle => { server.listen(0, '127.0.0.1', settle) })
    const { port } = server.address() as AddressInfo
    const backend: TenantBackend = {
      user: 'dashen', home: '', port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true,
    }
    const supervisor = supervisorFor(deployment(), backend)

    const stream = request('GET', undefined, {
      raw: '',
      url: '/__luopan/internal/deliveries',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        [LUOPAN_TOKEN_HEADER]: TOKEN,
        accept: 'application/json',
      },
    })
    // A real stream sink: proxyHttp pipes the upstream response into it.
    const sink = new Recorder()
    proxyHttp(stream, sink, backend, supervisor)
    await sink.completed.promise
    expect(seenAuthorization).toBeUndefined()
    expect(seenToken).toBeUndefined()
  })
})
