import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { Supervisor } from '../src/supervisor.ts'
import { readStopHolds } from '../src/luopan-holds.ts'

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

it('shows capacity failures for a concurrent fanout with an existing startup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-capacity-'))
  writeFileSync(join(root, 'users.yaml'), 'users: []\n')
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
  spawnMock.mockImplementation(() => { const child = new FakeBackend(); spawned.push(child); return child })
  try {
    const all = ['other', ...Array.from({ length: 10 }, (_, i) => `recipient${i}`)]
    const results = all.map(user => supervisor.ensureReady(user).then(() => 'ready', error => String(error)))
    await new Promise<void>(resolve => setTimeout(resolve, 100))
    expect(supervisor.running.length).toBe(8)
    for (const child of spawned) child.emit('exit', 1, null)
    const settled = await Promise.all(results)
    expect(settled.filter(result => result.includes('backend slots are busy'))).toHaveLength(3)
  } finally {
    supervisor.shutdown()
    spawnMock.mockReset()
    rmSync(root, { recursive: true, force: true })
  }
})

it('waits for a confirmed idle exit before granting the original capacity request', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-evict-'))
  const config = { tenantRoot: join(root, 'tenants'), idleTimeoutMs: 0, maxActiveBackends: 1 } as GatewayConfig
  const supervisor = new Supervisor(config)
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null, send: () => true, kill: () => true })
  const backend = { user: 'alpha', home: join(config.tenantRoot, 'alpha'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const internal = supervisor as unknown as { backends: Map<string, unknown>, makeRoom(user: string): Promise<void> }
  internal.backends.set('alpha', backend)
  try {
    let completed = false
    const pending = internal.makeRoom('beta').then(() => { completed = true })
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    expect(completed).toBe(false)
    child.emit('message', { type: 'tenant-tree-exit', ok: true, code: 0, graceful: true, ...(process.platform === 'win32' ? { scope: 'win32-job-v1' } : {}) })
    child.emit('exit', 0, null)
    await pending
    expect(completed).toBe(true)
  } finally { supervisor.shutdown() }
})

it('waits for graceful stop records before completing gateway shutdown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-shutdown-'))
  const config = { tenantRoot: join(root, 'tenants'), idleTimeoutMs: 0, maxActiveBackends: 1 } as GatewayConfig
  const supervisor = new Supervisor(config)
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null, send: () => true, kill: () => true })
  const backend = { user: 'alpha', home: join(config.tenantRoot, 'alpha'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const internal = supervisor as unknown as { backends: Map<string, unknown> }
  internal.backends.set('alpha', backend)
  supervisor.shutdown()
  expect(readStopHolds(config.tenantRoot)).toHaveLength(1)
  let completed = false
  const pending = supervisor.awaitShutdown().then(() => { completed = true })
  await new Promise<void>(resolve => setTimeout(resolve, 10))
  expect(completed).toBe(false)
  child.emit('message', { type: 'tenant-tree-exit', ok: true, code: 0, graceful: true, ...(process.platform === 'win32' ? { scope: 'win32-job-v1' } : {}) })
  child.emit('exit', 0, null)
  await pending
  expect(readStopHolds(config.tenantRoot)).toHaveLength(0)
})
