/** A planned restart tells open browsers with a 1012 close frame before their sockets drop. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { proxyUpgrade } from '../src/proxy.ts'
import { Supervisor, type TenantBackend } from '../src/supervisor.ts'
import { currentShareToken, issueShareToken } from '../src/share-token.ts'
import { closeFrame, SERVICE_RESTART_CLOSE_CODE } from '../src/ws-close.ts'

const RESTARTING_FRAME = Buffer.from([0x88, 0x0c, 0x03, 0xf4, ...Buffer.from('restarting')])

const roots: string[] = []
const servers: Server[] = []
const sockets: Socket[] = []
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy()
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function supervisorFixture(): Supervisor {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-announce-'))
  roots.push(root)
  writeFileSync(join(root, 'users.yaml'), 'users: []\n')
  const config = {
    usersFile: join(root, 'users.yaml'), consoleStateFile: join(root, 'console-state.yaml'),
    consoleSettingsFile: join(root, 'console-settings.yaml'), publishedDir: join(root, 'published'),
    tenantTemplate: '', patches: [], rolePatches: {}, defaultRole: 'member', adminRoles: [],
    tenantRoot: join(root, 'tenants'), tempRoot: '', basePort: 31400, portSpan: 128,
    startupTimeoutMs: 30_000, idleTimeoutMs: 30 * 60_000, maxActiveBackends: 8,
    repoRoot: root, nodeExecutable: process.execPath, sessionMaxAgeMs: 86400000,
    listenHost: '127.0.0.1', listenPort: 0, loginLinkTtlMs: 3600000,
    loginLinksFile: join(root, 'login-links.json'), secretFile: join(root, '.secret'),
    consoleOverlayDir: '', auditFile: join(root, 'audit.jsonl'),
    entitlementCatalogFile: join(root, 'entitlement-catalog.json'), featureCatalogFile: join(root, 'features.yaml'),
  } as GatewayConfig
  return new Supervisor(config)
}

function backendRecord(overrides: Partial<TenantBackend> = {}): TenantBackend {
  return {
    user: 'ann', home: '', port: 0, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true,
    ...overrides,
  }
}

describe('close frame', () => {
  it('encodes an unmasked close frame with the code and reason', () => {
    expect(closeFrame(SERVICE_RESTART_CLOSE_CODE, 'restarting')).toEqual(RESTARTING_FRAME)
    expect(closeFrame(1000)).toEqual(Buffer.from([0x88, 0x02, 0x03, 0xe8]))
  })

  it('refuses a reason that cannot fit a control frame', () => {
    expect(() => closeFrame(1012, 'x'.repeat(124))).toThrow(RangeError)
    expect(closeFrame(1012, 'x'.repeat(123))).toHaveLength(4 + 123)
  })
})

describe('announcing a restart', () => {
  function pair() {
    const client = new PassThrough()
    const upstream = new PassThrough()
    upstream.pipe(client)
    const received: Buffer[] = []
    client.on('data', (chunk: Buffer) => { received.push(chunk) })
    return { client, upstream, received, frame: () => Buffer.concat(received) }
  }

  it('closes every proxied socket with 1012, stops relaying the backend, and forgets them', () => {
    const supervisor = supervisorFixture()
    const one = pair()
    const two = pair()
    const backend = backendRecord({ sockets: new Set([one, two].map(({ client, upstream }) => ({ client, upstream }))) })
    supervisor['backends'].set('ann', backend)
    try {
      expect(supervisor.announceRestartAll()).toBe(2)
      expect(one.frame()).toEqual(RESTARTING_FRAME)
      expect(two.frame()).toEqual(RESTARTING_FRAME)
      expect(backend.sockets?.size).toBe(0)
      one.upstream.write('late backend bytes')
      expect(one.frame()).toEqual(RESTARTING_FRAME)
      expect(supervisor.announceRestartAll()).toBe(0)
    } finally {
      supervisor.shutdown()
    }
  })

  it('refuses the previous storage principal even if its tenant home has disappeared', async () => {
    const supervisor = supervisorFixture()
    const { client, upstream } = pair()
    const child = { pid: undefined } as unknown as ChildProcess
    const storagePrincipal = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
    const backend = backendRecord({ child, usageProjection: 'previous-account.json', sockets: new Set([{ client, upstream }]) })
    supervisor['backends'].set('ann', backend)
    issueShareToken('ann', storagePrincipal)
    try {
      await expect(supervisor.ensureReady('ann')).rejects.toThrow('account identity changed')
      expect(client.destroyed && upstream.destroyed).toBe(true)
      expect(currentShareToken('ann', storagePrincipal)).toBeUndefined()
      expect(supervisor.isReady('ann')).toBe(false)
    } finally { supervisor.shutdown() }
  })

  it('rejects a cached finance backend after account removal and closes both ends of its sockets', async () => {
    const supervisor = supervisorFixture()
    const { client, upstream } = pair()
    const child = { pid: undefined } as unknown as ChildProcess
    const backend = backendRecord({ child, financeEnabled: true, sockets: new Set([{ client, upstream }]) })
    supervisor['backends'].set('ann', backend)
    issueShareToken('ann', undefined)
    try {
      await expect(supervisor.ensureReady('ann')).rejects.toThrow('finance access revoked')
      expect(client.destroyed && upstream.destroyed).toBe(true)
      expect(currentShareToken('ann', undefined)).toBeUndefined()
      expect(supervisor.isReady('ann')).toBe(false)
    } finally {
      supervisor.shutdown()
    }
  })

  it('skips a socket that is already gone and a backend with no sockets', () => {
    const supervisor = supervisorFixture()
    const dead = pair()
    dead.client.destroy()
    supervisor['backends'].set('ann', backendRecord({ sockets: new Set([{ client: dead.client, upstream: dead.upstream }]) }))
    supervisor['backends'].set('bob', backendRecord({ user: 'bob' }))
    try {
      expect(supervisor.announceRestartAll()).toBe(0)
      expect(dead.received).toEqual([])
    } finally {
      supervisor.shutdown()
    }
  })

  it('announces when a tenant is restarted on purpose, but not when it is stopped for another reason', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const supervisor = supervisorFixture()
    const restarted = pair()
    const deleted = pair()
    const child = { pid: undefined } as unknown as ChildProcess
    supervisor['backends'].set('ann', backendRecord({ child, sockets: new Set([{ client: restarted.client, upstream: restarted.upstream }]) }))
    supervisor['backends'].set('bob', backendRecord({ user: 'bob', child, sockets: new Set([{ client: deleted.client, upstream: deleted.upstream }]) }))
    try {
      expect(supervisor.stopTenant('bob', 'deleted from the admin console', false)).toBe(true)
      expect(deleted.received).toEqual([])
      expect(supervisor.stopTenant('ann', 'restarted from the admin console', true)).toBe(true)
      expect(restarted.frame()).toEqual(RESTARTING_FRAME)
    } finally {
      supervisor.shutdown()
    }
  })

  it('announces to every open browser when the gateway shuts down', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const supervisor = supervisorFixture()
    const open = pair()
    const child = { pid: undefined } as unknown as ChildProcess
    supervisor['backends'].set('ann', backendRecord({ child, sockets: new Set([{ client: open.client, upstream: open.upstream }]) }))
    supervisor.shutdown()
    expect(open.frame()).toEqual(RESTARTING_FRAME)
  })
})

describe('through the real upgrade proxy', () => {
  async function listen(server: Server): Promise<number> {
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return (server.address() as AddressInfo).port
  }

  it('delivers the 1012 frame to the browser socket and drops the registration when it closes', async () => {
    const supervisor = supervisorFixture()
    const upstream = createServer()
    upstream.on('upgrade', (_req, socket) => {
      sockets.push(socket as Socket)
      socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n')
    })
    const backend = backendRecord({ port: await listen(upstream) })
    supervisor['backends'].set('ann', backend)
    const front = createServer()
    front.on('upgrade', (req, socket, head) => {
      sockets.push(socket as Socket)
      proxyUpgrade(req, socket, head, backend, supervisor)
    })
    const frontPort = await listen(front)
    try {
      const browser = httpRequest({
        host: '127.0.0.1', port: frontPort, path: '/api/remote.mux',
        headers: { connection: 'Upgrade', upgrade: 'websocket' },
      })
      const opened = new Promise<Socket>((resolve, reject) => {
        browser.once('upgrade', (_res, socket) => { resolve(socket) })
        browser.once('error', reject)
      })
      browser.end()
      const socket = await opened
      sockets.push(socket)
      await vi.waitFor(() => { expect(backend.sockets?.size).toBe(1) })
      const frames: Buffer[] = []
      socket.on('data', (chunk: Buffer) => { frames.push(chunk) })
      expect(supervisor.announceRestartAll()).toBe(1)
      await vi.waitFor(() => { expect(Buffer.concat(frames)).toEqual(RESTARTING_FRAME) })
      await vi.waitFor(() => { expect(backend.activeSockets).toBe(0) })
    } finally {
      supervisor.shutdown()
    }
  })
})
