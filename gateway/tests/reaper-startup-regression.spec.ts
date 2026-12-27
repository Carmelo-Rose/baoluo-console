import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { Supervisor } from '../src/supervisor.ts'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: spawnMock,
}))
class FakeBackend extends EventEmitter {
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly pid: number | undefined = undefined
  kill(): boolean { return true }
}

it('does not reap a retry during startup even when its prior activity is stale', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-reaper-'))
  writeFileSync(join(root, 'users.yaml'), 'users:\n  - name: mzs\n    role: member\n    sessionPrincipalId: aaaaaaaa-abcd-4abc-8abc-aaaaaaaaaaa1\n')
  const config = {
    usersFile: join(root, 'users.yaml'), consoleStateFile: join(root, 'console-state.yaml'),
    consoleSettingsFile: join(root, 'console-settings.yaml'), publishedDir: join(root, 'published'),
    tenantTemplate: '', patches: [], rolePatches: {}, defaultRole: 'member', adminRoles: [],
    tenantRoot: join(root, 'tenants'), tempRoot: '', basePort: 31300, portSpan: 128,
    startupTimeoutMs: 30_000, idleTimeoutMs: 30 * 60_000, maxActiveBackends: 8,
    repoRoot: root, nodeExecutable: process.execPath, sessionMaxAgeMs: 86400000,
    listenHost: '127.0.0.1', listenPort: 0, loginLinkTtlMs: 3600000,
    loginLinksFile: join(root, 'login-links.json'), secretFile: join(root, '.secret'),
    consoleOverlayDir: '', auditFile: join(root, 'audit.jsonl'),
    entitlementCatalogFile: join(root, 'entitlement-catalog.json'), featureCatalogFile: join(root, 'features.yaml'),
  } as GatewayConfig
  const supervisor = new Supervisor(config)
  const spawned: FakeBackend[] = []
  let waiting: ((child: FakeBackend) => void) | undefined
  spawnMock.mockImplementation(() => {
    const child = new FakeBackend()
    spawned.push(child)
    waiting?.(child)
    waiting = undefined
    return child
  })
  const nextSpawn = () => new Promise<FakeBackend>(resolve => { waiting = resolve })
  const server = createServer((_req, res) => { res.setHeader('set-cookie', 'dsh-web=abc; Path=/'); res.end('ok') })
  try {
    const firstSpawn = nextSpawn()
    const first = supervisor.ensureReady('mzs')
    const firstFailure = expect(first).rejects.toThrow(/exited/)
    const child1 = await firstSpawn
    child1.emit('exit', 1, null)
    await firstFailure
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + config.idleTimeoutMs + 1000)
    const secondSpawn = nextSpawn()
    const second = supervisor.ensureReady('mzs')
    const child2 = await secondSpawn
    const backend = supervisor.running[0]!
    supervisor['reapIdle']()
    expect(supervisor.running[0]?.child).toBe(child2)
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(backend.port, '127.0.0.1', resolve) })
    child2.stdout.emit('data', Buffer.from(`dsh web: http://127.0.0.1:${backend.port}/?token=test\n`))
    await expect(second).resolves.toMatchObject({ ready: true })
    expect(supervisor.isReady('mzs')).toBe(true)
    vi.spyOn(Date, 'now').mockReturnValue(now + 2 * config.idleTimeoutMs + 2000)
    supervisor['reapIdle']()
    expect(supervisor.running).toHaveLength(0)
  } finally {
    supervisor.shutdown()
    vi.restoreAllMocks()
    spawnMock.mockReset()
    if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()) })
    rmSync(root, { recursive: true, force: true })
  }
})
