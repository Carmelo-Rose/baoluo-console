import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as stopHolds from '../src/luopan-holds.ts'
import type { GatewayConfig } from '../src/config.ts'
import { Supervisor, type TenantBackend } from '../src/supervisor.ts'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: spawnMock,
}))

const DAY_MS = 24 * 60 * 60 * 1000

/** A backend child that only ever writes. With no pid, `stop()` never reaches a real kill. */
class FakeOutput extends EventEmitter {
  destroyed = false

  destroy(): this {
    this.destroyed = true
    return this
  }
}

class FakeBackend extends EventEmitter {
  readonly stdout = new FakeOutput()
  readonly stderr = new FakeOutput()

  constructor(readonly pid: number | undefined = undefined) { super() }

  kill(): boolean {
    return true
  }
}

function deployment(): { readonly config: GatewayConfig; readonly root: string } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-log-'))
  writeFileSync(join(root, 'users.yaml'), 'users: []\n')
  return {
    root,
    config: {
      usersFile: join(root, 'users.yaml'),
      consoleStateFile: join(root, 'console-state.yaml'),
      consoleSettingsFile: join(root, 'console-settings.yaml'),
      publishedDir: join(root, 'published'),
      tenantTemplate: '',
      patches: [],
      rolePatches: {},
      defaultRole: 'member',
      adminRoles: [],
      tenantRoot: join(root, 'tenants'),
      tempRoot: '',
      basePort: 31300,
      portSpan: 16,
      startupTimeoutMs: 30_000,
      idleTimeoutMs: 0,
      maxActiveBackends: 8,
      repoRoot: root,
      nodeExecutable: process.execPath,
      sessionMaxAgeMs: 30 * DAY_MS,
      // No case here reaches these fields; they only complete the config.
      listenHost: '127.0.0.1',
      listenPort: 0,
      loginLinkTtlMs: 3_600_000,
      loginLinksFile: join(root, 'login-links.json'),
      secretFile: join(root, '.secret'),
      consoleOverlayDir: '',
      auditFile: join(root, 'audit.jsonl'),
      entitlementCatalogFile: join(root, 'entitlement-catalog.json'),
      featureCatalogFile: join(root, 'features.yaml'),
    } as GatewayConfig,
  }
}

describe('tenant backend logs', () => {
  afterEach(() => { spawnMock.mockReset() })

  it('keeps the generation log open until child output closes after stop()', async () => {
    const { config, root } = deployment()
    const supervisor = new Supervisor(config)
    let spawned!: (child: FakeBackend) => void
    const spawning = new Promise<FakeBackend>((resolve) => { spawned = resolve })
    let spawnedAgain!: (child: FakeBackend) => void
    const spawningAgain = new Promise<FakeBackend>((resolve) => { spawnedAgain = resolve })
    let spawnCount = 0
    spawnMock.mockImplementation(() => {
      const child = new FakeBackend()
      if (spawnCount++ === 0) spawned(child)
      else spawnedAgain(child)
      return child
    })
    try {
      const started = supervisor.ensureReady('jalen')
      const child = await spawning
      const backend = supervisor.running[0]!
      const log = backend.log!
      // Captured before anything ends the stream, so registering it cannot supply the
      // listener this case is about.
      const errorListeners = log.listenerCount('error')
      const logClosed = new Promise<void>((resolve) => { log.once('close', () => { resolve() }) })
      // The readiness URL names the tenant's allocated port, where nothing listens: the
      // handshake fails, start() stops the backend, and stop() ends the log.
      child.stdout.emit('data', Buffer.from(`dsh web: http://127.0.0.1:${String(backend.port)}/\n`))
      await expect(started).rejects.toThrow(/ECONNREFUSED/u)

      expect(log.writableEnded).toBe(false)
      child.stderr.emit('data', Buffer.from('late stderr\n'))
      child.emit('exit', 1, null)

      const restarted = supervisor.ensureReady('jalen')
      const nextChild = await spawningAgain
      const nextLog = supervisor.running[0]!.log!
      expect(nextLog).not.toBe(log)
      child.emit('close', 1, null)
      await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
      await logClosed
      expect(supervisor.running[0]!.log).toBe(nextLog)

      nextChild.stdout.emit('data', Buffer.from(`dsh web: http://127.0.0.1:${String(supervisor.running[0]!.port)}/\n`))
      await expect(restarted).rejects.toThrow(/ECONNREFUSED/u)
      nextChild.emit('exit', 1, null)
      nextChild.emit('close', 1, null)

      expect(errorListeners).toBeGreaterThan(0)
      expect(log.writableEnded).toBe(true)
      const transcript = readFileSync(join(backend.home, 'gateway-backend.log'), 'utf8')
      expect(transcript).toContain('spawn on port')
      expect(transcript).toContain('=== stopped by gateway: startup failed ===')
      expect(transcript).toContain('late stderr')
      expect(transcript).toContain('=== exit code=1 signal=null ===')
    } finally {
      supervisor.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('ends a generation log after the close deadline when child close never arrives', async () => {
    const { config, root } = deployment()
    const supervisor = new Supervisor(config)
    const children: FakeBackend[] = []
    let spawnNext!: () => void
    const nextSpawned = new Promise<void>((resolve) => { spawnNext = resolve })
    spawnMock.mockImplementation(() => {
      const child = new FakeBackend()
      children.push(child)
      if (children.length === 2) spawnNext()
      return child
    })
    try {
      const started = supervisor.ensureReady('jalen')
      while (children.length === 0) await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      const first = children[0]!
      const firstBackend = supervisor.running[0]!
      const firstLog = firstBackend.log!
      const firstLogClosed = new Promise<void>((resolve) => { firstLog.once('close', resolve) })
      first.stdout.emit('data', Buffer.from(`dsh web: http://127.0.0.1:${String(firstBackend.port)}/\n`))
      await expect(started).rejects.toThrow(/ECONNREFUSED/u)
      vi.useFakeTimers()
      first.emit('exit', 1, null)

      const restarted = supervisor.ensureReady('jalen')
      await nextSpawned
      const second = children[1]!
      const secondLog = supervisor.running[0]!.log!
      expect(secondLog).not.toBe(firstLog)

      await vi.advanceTimersByTimeAsync(1_000)
      await firstLogClosed
      expect(firstLog.writableEnded).toBe(true)
      expect(first.stdout.destroyed).toBe(false)
      expect(first.stderr.destroyed).toBe(false)
      expect(first.stdout.listenerCount('data')).toBeGreaterThan(0)
      expect(first.stderr.listenerCount('data')).toBeGreaterThan(0)
      expect(supervisor.running[0]!.log).toBe(secondLog)

      first.stderr.emit('data', Buffer.from('discarded after log close\n'))
      first.emit('close', 1, null)
      expect(first.stdout.listenerCount('data')).toBe(0)
      expect(first.stderr.listenerCount('data')).toBe(0)
      second.stdout.emit('data', Buffer.from(`dsh web: http://127.0.0.1:${String(supervisor.running[0]!.port)}/\n`))
      await expect(restarted).rejects.toThrow(/ECONNREFUSED/u)
      second.emit('exit', 1, null)
      second.emit('close', 1, null)
    } finally {
      vi.useRealTimers()
      supervisor.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('closes the spawn log after runner identity persistence fails', async () => {
    const { config, root } = deployment()
    const supervisor = new Supervisor(config)
    let spawned!: (child: FakeBackend) => void
    const spawning = new Promise<FakeBackend>((resolve) => { spawned = resolve })
    let backend: TenantBackend | undefined
    let failedLog: TenantBackend['log']
    const persistStopPid = stopHolds.updateStopPid
    const updateStopPid = vi.spyOn(stopHolds, 'updateStopPid')
    updateStopPid.mockImplementation((tenantRoot, user, id, pid) => {
      persistStopPid(tenantRoot, user, id, pid)
      backend = (supervisor as unknown as { backends: Map<string, TenantBackend> }).backends.get(user)
      failedLog = backend?.log
      throw new Error('simulated post-write failure')
    })
    spawnMock.mockImplementation(() => {
      const child = new FakeBackend(12345)
      spawned(child)
      return child
    })
    try {
      const started = supervisor.ensureReady('jalen')
      const startFailure = expect(started).rejects.toThrow(/simulated post-write failure/u)
      const child = await spawning
      await startFailure
      const failedBackend = backend!
      const log = failedLog!
      const logClosed = new Promise<void>((resolve) => { log.once('close', () => { resolve() }) })

      child.stderr.emit('data', Buffer.from('late runner stderr\n'))
      child.emit('exit', 1, null)
      child.emit('close', 1, null)
      await logClosed

      const transcript = readFileSync(join(failedBackend.home, 'gateway-backend.log'), 'utf8')
      expect(transcript).toContain('=== stopped by gateway: cannot persist runner identity ===')
      expect(transcript).toContain('late runner stderr')
      expect(transcript).toContain('=== exit code=1 signal=null ===')
    } finally {
      updateStopPid.mockRestore()
      supervisor.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
