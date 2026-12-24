import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { readStopHolds } from '../src/luopan-holds.ts'
import { setSupervisorPlatformForTests, Supervisor, type TenantBackend } from '../src/supervisor.ts'

const signals = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  spawnSync: signals,
}))

it('does not signal a numerical runner PID when exit is unconfirmed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tenant-stop-identity-'))
  const config = { tenantRoot: join(root, 'tenants'), idleTimeoutMs: 0 } as GatewayConfig
  const pool = new Supervisor(config)
  setSupervisorPlatformForTests('win32')
  signals.mockClear()
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null, send: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'bob', home: join(config.tenantRoot, 'bob'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const internal = pool as unknown as { backends: Map<string, TenantBackend> }
  internal.backends.set('bob', backend)
  try {
    pool.stopTenant('bob', 'test')
    child.emit('message', { type: 'tenant-tree-exit', ok: false, code: null, graceful: false, scope: 'win32-job-v1' })
    expect(await pool.awaitTenantExit('bob')).toBe(false)
    expect(signals).not.toHaveBeenCalled()
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob' }])
  } finally {
    pool.shutdown()
    setSupervisorPlatformForTests(undefined)
    rmSync(root, { recursive: true, force: true })
  }
})
