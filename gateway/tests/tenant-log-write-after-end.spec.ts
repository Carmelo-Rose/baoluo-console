import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { Supervisor } from '../src/supervisor.ts'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: spawnMock,
}))

const DAY_MS = 24 * 60 * 60 * 1000

/** A backend child that only ever writes. With no pid, `stop()` never reaches a real kill. */
class FakeBackend extends EventEmitter {
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly pid: number | undefined = undefined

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

  it('survives child output that arrives after stop() ended the log', async () => {
    const { config, root } = deployment()
    const supervisor = new Supervisor(config)
    let spawned!: (child: FakeBackend) => void
    const spawning = new Promise<FakeBackend>((resolve) => { spawned = resolve })
    spawnMock.mockImplementation(() => {
      const child = new FakeBackend()
      spawned(child)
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

      child.stderr.emit('data', Buffer.from('late stderr\n'))
      child.emit('exit', 1, null)
      // ERR_STREAM_WRITE_AFTER_END is emitted on the write's next tick; with no listener
      // on the stream it becomes an uncaught exception in the gateway process.
      await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
      await logClosed

      expect(errorListeners).toBeGreaterThan(0)
      // The handled error still destroys the stream, so the late write never reaches
      // the file descriptor; an unhandled one would have ended the process above.
      expect(log.destroyed).toBe(true)
      const transcript = readFileSync(join(backend.home, 'gateway-backend.log'), 'utf8')
      expect(transcript).toContain('spawn on port')
      expect(transcript).not.toContain('late stderr')
    } finally {
      supervisor.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
