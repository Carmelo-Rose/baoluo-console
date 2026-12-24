import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'

const fault = vi.hoisted(() => ({
  fail: false,
  failStopUnlink: false,
  inspect: undefined as (() => void) | undefined,
  renameFailures: 0,
  persistRename: false,
}))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, fsyncSync(fd: number) { fault.inspect?.(); if (fault.fail) throw new Error('injected fsync failure'); fs.fsyncSync(fd) },
    unlinkSync(path: Parameters<typeof fs.unlinkSync>[0]) {
      if (fault.failStopUnlink && String(path).includes('-stops') && String(path).endsWith('bob.json')) throw new Error('injected unlink failure')
      fs.unlinkSync(path)
    },
    renameSync(from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) {
      if (fault.persistRename || fault.renameFailures > 0) {
        if (fault.renameFailures > 0) fault.renameFailures -= 1
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      fs.renameSync(from, to)
    } }
})

it('recovers after confirmed exit was persisted but removing the stop failed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-confirm-retry-'))
  const config = { tenantRoot: join(root, 'tenants'), auditFile: join(root, 'audit.jsonl'), idleTimeoutMs: 0, maxActiveBackends: 1 } as GatewayConfig
  const supervisor = new Supervisor(config)
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null, kill: () => true, send: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'bob', home: join(config.tenantRoot, 'bob'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const internal = supervisor as unknown as { backends: Map<string, TenantBackend> }
  internal.backends.set('bob', backend)
  try {
    supervisor.stopTenant('bob', 'test')
    fault.failStopUnlink = true
    child.emit('message', { type: 'tenant-tree-exit', ok: true, code: 0, graceful: true, ...(process.platform === 'win32' ? { scope: 'win32-job-v1' } : {}) })
    child.emit('exit', 0, null)
    expect(await supervisor.awaitTenantExit('bob')).toBe(true)
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob', confirmed: true }])
    fault.failStopUnlink = false
    supervisor.shutdown()
    const restarted = new Supervisor(config)
    try {
      const next = restarted as unknown as { makeRoom(user: string): Promise<void> }
      await expect(next.makeRoom('ann')).resolves.toBeUndefined()
      expect(readStopHolds(config.tenantRoot)).toEqual([])
    } finally { restarted.shutdown() }
  } finally { fault.failStopUnlink = false; supervisor.shutdown(); rmSync(root, { recursive: true, force: true }) }
})

import { beginLuopanHold, beginStopHold, confirmStopHold, endLuopanHold, endStopHold, readLuopanHolds, readStopHolds, updateStopPid } from '../src/luopan-holds.ts'
import { Supervisor, type TenantBackend } from '../src/supervisor.ts'

it('retries a failed confirmation write only while the same successful exit gate is retained', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-confirm-fsync-'))
  const config = { tenantRoot: join(root, 'tenants'), auditFile: join(root, 'audit.jsonl'), idleTimeoutMs: 0 } as GatewayConfig
  const supervisor = new Supervisor(config)
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null, kill: () => true, send: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'bob', home: join(config.tenantRoot, 'bob'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const internal = supervisor as unknown as { backends: Map<string, TenantBackend>, recoverConfirmedStop(user: string): Promise<void> }
  internal.backends.set('bob', backend)
  try {
    supervisor.stopTenant('bob', 'test')
    fault.fail = true
    child.emit('message', { type: 'tenant-tree-exit', ok: true, code: 0, graceful: true, ...(process.platform === 'win32' ? { scope: 'win32-job-v1' } : {}) })
    child.emit('exit', 0, null)
    expect(await supervisor.awaitTenantExit('bob')).toBe(true)
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob', pid: 12345 }])
    expect(readStopHolds(config.tenantRoot)[0]?.confirmed).toBeUndefined()
    fault.fail = false
    await internal.recoverConfirmedStop('bob')
    expect(readStopHolds(config.tenantRoot)).toEqual([])
  } finally { fault.fail = false; supervisor.shutdown(); rmSync(root, { recursive: true, force: true }) }
})

it('refuses to persist an exit confirmation after the recorded runner changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-confirm-generation-'))
  const tenantRoot = join(root, 'tenants')
  try {
    const id = beginStopHold(tenantRoot, 'bob', 12345)
    updateStopPid(tenantRoot, 'bob', id, 23456)
    expect(() => confirmStopHold(tenantRoot, 'bob', id, 12345)).toThrow('stop generation changed')
    expect(readStopHolds(tenantRoot)).toMatchObject([{ user: 'bob', id, pid: 23456 }])
    expect(readStopHolds(tenantRoot)[0]?.confirmed).toBeUndefined()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('publishes a complete stop record only after its file is synced', () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-stop-atomic-'))
  const tenantRoot = join(root, 'tenants')
  fault.inspect = () => { expect(readStopHolds(tenantRoot)).toEqual([]) }
  try {
    const id = beginStopHold(tenantRoot, 'bob', 123)
    expect(readStopHolds(tenantRoot)).toMatchObject([{ user: 'bob', id, pid: 123 }])
    endStopHold(tenantRoot, 'bob', id)
  } finally { fault.inspect = undefined }
})

it('publishes a delivery reservation only after sync and leaves no published file on sync failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-delivery-atomic-'))
  const home = join(root, 'bob')
  fault.inspect = () => { expect(readLuopanHolds(root)).toEqual([]) }
  try {
    const id = beginLuopanHold(home, 'bob', '{"batchId":"b"}', 123, 1)
    expect(readLuopanHolds(root)).toHaveLength(1)
    endLuopanHold(home, 'bob', id)
    fault.fail = true
    expect(() => beginLuopanHold(home, 'bob', '{"batchId":"b"}', 123, 1)).toThrow('injected fsync failure')
    expect(readLuopanHolds(root)).toEqual([])
  } finally { fault.fail = false; fault.inspect = undefined }
})

it('does not signal or close a backend if stop reservation fsync fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-stop-fail-'))
  const config = { tenantRoot: join(root, 'tenants'), usersFile: join(root, 'users.yaml'), idleTimeoutMs: 0, maxActiveBackends: 2 } as GatewayConfig
  writeFileSync(config.usersFile, 'users:\n  - name: bob\n')
  const supervisor = new Supervisor(config)
  const signal = vi.fn()
  const child = Object.assign(new EventEmitter(), { pid: 12345, kill: signal, send: signal }) as ChildProcess
  const backend: TenantBackend = { user: 'bob', home: join(config.tenantRoot, 'bob'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const internal = supervisor as unknown as { backends: Map<string, TenantBackend>, makeRoom(user: string): Promise<void> }
  internal.backends.set('bob', backend)
  fault.fail = true
  try {
    expect(() => supervisor.stopTenant('bob', 'test')).toThrow('injected fsync failure')
    expect(() => supervisor.shutdown()).toThrow('injected fsync failure')
    expect(signal).not.toHaveBeenCalled()
    expect(backend.child).toBe(child)
    expect(backend.ready).toBe(true)
    expect(readStopHolds(config.tenantRoot)).toEqual([])
    expect(await supervisor.ensureReady('bob')).toBe(backend)
    await expect(internal.makeRoom('other')).resolves.toBeUndefined()
  } finally { fault.fail = false; delete backend.child; supervisor.shutdown() }
})

it('retries a transient rename lock and still throws a persistent EPERM', () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-rename-retry-'))
  const tenantRoot = join(root, 'tenants')
  try {
    fault.renameFailures = 2
    const id = beginStopHold(tenantRoot, 'bob', 12345)
    expect(fault.renameFailures).toBe(0)
    expect(readStopHolds(tenantRoot)).toMatchObject([{ user: 'bob', id, pid: 12345 }])
    fault.persistRename = true
    expect(() => confirmStopHold(tenantRoot, 'bob', id, 12345)).toThrow(/EPERM/u)
    expect(readStopHolds(tenantRoot)).toMatchObject([{ user: 'bob', id, pid: 12345 }])
    expect(readStopHolds(tenantRoot)[0]?.confirmed).toBeUndefined()
  } finally {
    fault.renameFailures = 0
    fault.persistRename = false
    rmSync(root, { recursive: true, force: true })
  }
})
