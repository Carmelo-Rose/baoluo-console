import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import { expect, it } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { handleAdminRequest } from '../src/admin-routes.ts'
import { beginLuopanHold, beginStopHold, confirmStopHold, endLuopanHold, hasLuopanHold, markLuopanResponse, readLuopanHolds, readStopHolds, updateStopPid } from '../src/luopan-holds.ts'
import { Supervisor, setSupervisorPlatformForTests, type TenantBackend } from '../src/supervisor.ts'
import { postToBackend } from '../src/luopan-deliveries.ts'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'luopan-recover-'))
  const config = { tenantRoot: join(root, 'tenants'), usersFile: join(root, 'users.yaml'), auditFile: join(root, 'audit.jsonl'), defaultRole: 'member', adminRoles: ['admin'], idleTimeoutMs: 0 } as GatewayConfig
  writeFileSync(config.usersFile, 'users:\n  - name: ann\n    role: admin\n  - name: bob\n    role: member\n')
  const supervisor = new Supervisor(config)
  return { root, config, supervisor }
}

async function call(config: GatewayConfig, supervisor: Supervisor, actor: string, method: string, path: string, body?: object, origin = 'http://gateway.test') {
  const req = new IncomingMessage(new Socket())
  req.method = method; req.url = path; req.headers = { host: 'gateway.test', origin }
  if (body !== undefined) req.push(JSON.stringify(body))
  req.push(null)
  class Response extends ServerResponse {
    status = 0; body = ''; override headersSent = false
    override writeHead(status: number): this { this.status = status; this.headersSent = true; return this }
    override end(chunk?: unknown): this { if (chunk !== undefined) this.body += String(chunk); return this }
  }
  const res = new Response(req)
  await handleAdminRequest(req, res, { config, supervisor, user: actor })
  return res
}

it('requires administrator evidence and exact version, audits and archives one hold only', async () => {
  const { root, config, supervisor } = setup()
  const home = join(config.tenantRoot, 'bob')
  const id = beginLuopanHold(home, 'bob', '{"batchId":"b1"}', 123, 1)
  beginLuopanHold(join(config.tenantRoot, 'other'), 'other', '{"batchId":"b2"}', 124, 2)
  const route = '/__gw/admin/api/luopan/holds'
  try {
    const get = await call(config, supervisor, 'ann', 'GET', route)
    expect(get.status).toBe(200)
    const version = readLuopanHolds(config.tenantRoot).find(h => h.user === 'bob')!.version
    const body = { user: 'bob', version, treeExited: true, batchChecked: true, batchState: 'present', treeEvidence: 'runner and child exited', batchEvidence: 'reopened journal contains b1' }
    expect((await call(config, supervisor, 'bob', 'POST', `${route}/recover`, body)).status).toBe(404)
    expect((await call(config, supervisor, 'ann', 'POST', `${route}/recover`, body, 'http://evil.test')).status).toBe(403)
    expect((await call(config, supervisor, 'ann', 'POST', `${route}/recover`, { ...body, batchChecked: false })).status).toBe(400)
    markLuopanResponse(home, 'bob', id, 500)
    expect((await call(config, supervisor, 'ann', 'POST', `${route}/recover`, body)).status).toBe(400)
    expect(hasLuopanHold(config.tenantRoot, 'bob')).toBe(true)
    const current = readLuopanHolds(config.tenantRoot).find(h => h.user === 'bob')!.version
    const resolved = await call(config, supervisor, 'ann', 'POST', `${route}/recover`, { ...body, version: current })
    expect(resolved.status).toBe(200)
    expect(hasLuopanHold(config.tenantRoot, 'bob')).toBe(false)
    expect(hasLuopanHold(config.tenantRoot, 'other')).toBe(true)
    expect(readFileSync(config.auditFile, 'utf8')).toContain('reopened journal contains b1')
    expect(readdirSync(join(root, '.tenants-luopan-unconfirmed-resolved'))).toHaveLength(1)
    expect((await call(config, supervisor, 'ann', 'POST', `${route}/recover`, { ...body, version: current })).status).toBe(400)
  } finally { supervisor.shutdown() }
})

it('does not release if the audit cannot be persisted', async () => {
  const { config, supervisor } = setup()
  const readonlyConfig = { ...config, auditFile: join(config.tenantRoot, 'missing', 'audit') }
  beginLuopanHold(join(config.tenantRoot, 'bob'), 'bob', '{"batchId":"b1"}', 123, 1)
  const version = readLuopanHolds(config.tenantRoot)[0]!.version
  const body = { user: 'bob', version, treeExited: true, batchChecked: true, batchState: 'absent', treeEvidence: 'runner and child exited', batchEvidence: 'reopened journal has no b1' }
  try {
    expect((await call(readonlyConfig, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/holds/recover', body)).status).toBe(400)
    expect(hasLuopanHold(config.tenantRoot, 'bob')).toBe(true)
  } finally { supervisor.shutdown() }
})

it('admits one concurrent recovery and rejects a late response for an older reservation', async () => {
  const { config, supervisor } = setup()
  const home = join(config.tenantRoot, 'bob')
  const previous = beginLuopanHold(home, 'bob', '{"batchId":"old"}', 123, 1)
  const version = readLuopanHolds(config.tenantRoot)[0]!.version
  const body = { user: 'bob', version, treeExited: true, batchChecked: true, batchState: 'absent', treeEvidence: 'runner and child exited', batchEvidence: 'reopened journal has no old' }
  try {
    const responses = await Promise.all([call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/holds/recover', body), call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/holds/recover', body)])
    expect(responses.map(r => r.status).sort()).toEqual([200, 400])
    expect(readFileSync(config.auditFile, 'utf8').trim().split('\n')).toHaveLength(1)
    beginLuopanHold(home, 'bob', '{"batchId":"new"}', 456, 2)
    expect(() => markLuopanResponse(home, 'bob', previous, 200)).toThrow('identity changed')
    expect(() => endLuopanHold(home, 'bob', previous)).toThrow('identity changed')
    expect(readLuopanHolds(config.tenantRoot)[0]!.details).toContain('"batchId":"new"')
  } finally { supervisor.shutdown() }
})

it('refuses recovery while this supervisor still owns a backend', async () => {
  const { config, supervisor } = setup()
  beginLuopanHold(join(config.tenantRoot, 'bob'), 'bob', '{"batchId":"b"}', 123, 1)
  const backend: TenantBackend = { user: 'bob', home: join(config.tenantRoot, 'bob'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child: {} as ChildProcess }
  const map = supervisor as unknown as { backends: Map<string, TenantBackend> }
  map.backends.set('bob', backend)
  const version = readLuopanHolds(config.tenantRoot)[0]!.version
  const body = { user: 'bob', version, treeExited: true, batchChecked: true, batchState: 'present', treeEvidence: 'runner and child exited', batchEvidence: 'reopened journal contains b' }
  try {
    expect((await call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/holds/recover', body)).status).toBe(400)
    expect(hasLuopanHold(config.tenantRoot, 'bob')).toBe(true)
  } finally { delete backend.child; supervisor.shutdown() }
})

it('rechecks administrator access after waiting for a stop deadline', async () => {
  const { config, supervisor } = setup()
  beginLuopanHold(join(config.tenantRoot, 'bob'), 'bob', '{"batchId":"b"}', 123, 1)
  const version = readLuopanHolds(config.tenantRoot)[0]!.version
  const gate = Promise.withResolvers<boolean>()
  const internal = supervisor as unknown as { exitGates: Map<string, { generation: number, promise: Promise<boolean> }> }
  internal.exitGates.set('bob', { generation: 1, promise: gate.promise })
  const body = { user: 'bob', version, treeExited: true, batchChecked: true, batchState: 'absent', treeEvidence: 'runner and child exited', batchEvidence: 'reopened journal has no b' }
  try {
    const pending = call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/holds/recover', body)
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    writeFileSync(config.usersFile, 'users:\n  - name: ann\n    role: member\n  - name: bob\n    role: member\n')
    gate.resolve(false)
    expect((await pending).status).toBe(404)
    expect(hasLuopanHold(config.tenantRoot, 'bob')).toBe(true)
  } finally { gate.resolve(false); supervisor.shutdown() }
})

it('can retry the original batch after a verified recovery without automatic resend', async () => {
  const { config, supervisor } = setup()
  let calls = 0
  const server = createServer((req, res) => { req.resume(); calls++; if (calls === 1) { res.writeHead(500); res.end('{}') } else res.end('{"reportId":"r","sessionId":"s"}') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const backend: TenantBackend = { user: 'bob', home: join(config.tenantRoot, 'bob'), port: (server.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child: {} as ChildProcess }
  const map = supervisor as unknown as { backends: Map<string, TenantBackend> }
  map.backends.set('bob', backend)
  try {
    const payload = '{"batchId":"b"}'
    expect((await postToBackend(backend, 'token', payload)).status).toBe(500)
    expect(await supervisor.ensureReady('bob')).toBe(backend)
    expect(() => postToBackend(backend, 'token', payload)).toThrow()
    delete backend.child; backend.ready = false
    const version = readLuopanHolds(config.tenantRoot)[0]!.version
    const body = { user: 'bob', version, treeExited: true, batchChecked: true, batchState: 'absent', treeEvidence: 'runner and child exited', batchEvidence: 'reopened journal has no b' }
    expect((await call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/holds/recover', body)).status).toBe(200)
    expect(calls).toBe(1)
    backend.child = {} as ChildProcess; backend.ready = true
    expect(await supervisor.ensureReady('bob')).toBe(backend)
    expect((await postToBackend(backend, 'token', payload)).status).toBe(200)
    expect(calls).toBe(2)
  } finally { delete backend.child; supervisor.shutdown(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

it('keeps an unproved ordinary stop in capacity until an audited manual recovery', async () => {
  const { config, supervisor: unused } = setup()
  unused.shutdown()
  const limited = { ...config, maxActiveBackends: 1 }
  class FastSupervisor extends Supervisor { protected override backendExitWaitMs(): number { return 30 } }
  const supervisor = new FastSupervisor(limited)
  setSupervisorPlatformForTests('linux')
  const child = Object.assign(new EventEmitter(), { pid: 12345, kill: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'bob', home: join(config.tenantRoot, 'bob'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const internal = supervisor as unknown as { backends: Map<string, TenantBackend>, makeRoom(user: string): Promise<void> }
  internal.backends.set('bob', backend)
  try {
    supervisor.stopTenant('bob', 'test stop')
    const stop = supervisor.unresolvedStops()[0]!
    await expect(internal.makeRoom('other')).rejects.toThrow('busy')
    const restarted = new FastSupervisor(limited)
    try {
      await expect(restarted.ensureReady('bob')).rejects.toThrow('unconfirmed backend stop')
      const next = restarted as unknown as { makeRoom(user: string): Promise<void> }
      await expect(next.makeRoom('other')).rejects.toThrow('busy')
    } finally { restarted.shutdown() }
    const body = { user: 'bob', id: stop.id, version: stop.version, treeExited: true, treeEvidence: 'verified runner and tree exited' }
    expect((await call(config, supervisor, 'bob', 'POST', '/__gw/admin/api/luopan/stops/recover', body)).status).toBe(404)
    expect((await call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/stops/recover', { ...body, id: 'stale' })).status).toBe(400)
    expect((await call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/stops/recover', body)).status).toBe(200)
    expect(readFileSync(config.auditFile, 'utf8')).toContain('verified runner and tree exited')
    await expect(internal.makeRoom('other')).resolves.toBeUndefined()
  } finally { setSupervisorPlatformForTests(undefined); supervisor.shutdown() }
})

it('automatically archives a durably confirmed stop after restart and frees capacity', async () => {
  const { root, config, supervisor } = setup()
  config.maxActiveBackends = 1
  const id = beginStopHold(config.tenantRoot, 'bob', 12345)
  const path = join(root, '.tenants-luopan-unconfirmed-stops', 'bob.json')
  const record = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...record, confirmation: process.platform === 'win32' ? 'runner-win32-job-graceful-v1' : 'runner-graceful-exit-v1' }))
  const internal = supervisor as unknown as { makeRoom(user: string): Promise<void> }
  try {
    await expect(internal.makeRoom('ann')).resolves.toBeUndefined()
    expect(readStopHolds(config.tenantRoot)).toEqual([])
    expect(readFileSync(config.auditFile, 'utf8')).toContain(id)
    expect(readdirSync(join(root, '.tenants-luopan-unconfirmed-stops-resolved'))).toHaveLength(1)
  } finally { supervisor.shutdown() }
})

it.runIf(process.platform === 'win32')('rejects a stale observer and a modified Job receipt even if user, PID and id are unchanged', async () => {
  const { root, config, supervisor } = setup()
  const id = beginStopHold(config.tenantRoot, 'bob', 12345)
  const path = join(root, '.tenants-luopan-unconfirmed-stops', 'bob.json')
  const original = readStopHolds(config.tenantRoot)[0]!
  const record = JSON.parse(readFileSync(path, 'utf8'))
  try {
    writeFileSync(path, JSON.stringify({ ...record, startedAt: 'changed' }))
    expect(() => confirmStopHold(config.tenantRoot, 'bob', id, 12345, original.version)).toThrow(/changed/)
    expect(readStopHolds(config.tenantRoot)[0]?.confirmed).toBeUndefined()
    writeFileSync(path, JSON.stringify(record))
    confirmStopHold(config.tenantRoot, 'bob', id, 12345, original.version)
    expect(readStopHolds(config.tenantRoot)[0]?.jobDrained).toBe(true)
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), startedAt: 'changed again' }))
    await expect(supervisor.ensureReady('bob')).rejects.toThrow('unconfirmed backend stop')
    expect(readStopHolds(config.tenantRoot)[0]?.state).toBe('damaged')
  } finally { supervisor.shutdown() }
})

it('keeps confirmed stops when delivery is uncertain or recovery audit is unavailable', async () => {
  const { root, config, supervisor } = setup()
  config.maxActiveBackends = 1
  const id = beginStopHold(config.tenantRoot, 'bob', 12345)
  const path = join(root, '.tenants-luopan-unconfirmed-stops', 'bob.json')
  const record = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...record, confirmation: process.platform === 'win32' ? 'runner-win32-job-graceful-v1' : 'runner-graceful-exit-v1' }))
  const home = join(config.tenantRoot, 'bob')
  const delivery = beginLuopanHold(home, 'bob', '{"batchId":"pending"}', 12345, 1)
  const internal = supervisor as unknown as { makeRoom(user: string): Promise<void> }
  try {
    await expect(internal.makeRoom('ann')).rejects.toThrow('busy')
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob', id }])
    expect(hasLuopanHold(config.tenantRoot, 'bob')).toBe(true)
    endLuopanHold(home, 'bob', delivery)
    config.auditFile = join(root, 'missing', 'audit.jsonl')
    await expect(internal.makeRoom('ann')).rejects.toThrow('busy')
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob', id }])
  } finally { supervisor.shutdown() }
})

it('does not recover a confirmation when the current generation differs', async () => {
  const { root, config, supervisor } = setup()
  config.maxActiveBackends = 1
  const id = beginStopHold(config.tenantRoot, 'bob', 12345)
  const path = join(root, '.tenants-luopan-unconfirmed-stops', 'bob.json')
  const record = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...record, confirmation: process.platform === 'win32' ? 'runner-win32-job-graceful-v1' : 'runner-graceful-exit-v1' }))
  const internal = supervisor as unknown as { backends: Map<string, TenantBackend>, exitGates: Map<string, object>, stopIds: Map<string, string>, makeRoom(user: string): Promise<void> }
  internal.backends.set('bob', { user: 'bob', home: join(config.tenantRoot, 'bob'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: false, generation: 2 })
  internal.exitGates.set('bob', { generation: 1, runnerPid: 12345, promise: Promise.resolve(true) })
  internal.stopIds.set('bob', id)
  try {
    await expect(internal.makeRoom('ann')).rejects.toThrow('busy')
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob', id, confirmed: true }])
  } finally { supervisor.shutdown() }
})

it.skipIf(process.platform !== 'win32')('does not recover an older non-Job confirmation on Windows', async () => {
  const { root, config, supervisor } = setup()
  config.maxActiveBackends = 1
  const id = beginStopHold(config.tenantRoot, 'bob', 12345)
  const path = join(root, '.tenants-luopan-unconfirmed-stops', 'bob.json')
  const record = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...record, confirmation: 'runner-graceful-exit-v1' }))
  const internal = supervisor as unknown as { makeRoom(user: string): Promise<void> }
  try {
    await expect(internal.makeRoom('ann')).rejects.toThrow('busy')
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob', id }])
    expect(readStopHolds(config.tenantRoot)[0]?.confirmed).toBeUndefined()
  } finally { supervisor.shutdown() }
})

it.skipIf(process.platform !== 'win32')('refuses a runner exit report without the Windows Job proof', async () => {
  const { config, supervisor } = setup()
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null, kill: () => true, send: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'bob', home: join(config.tenantRoot, 'bob'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const internal = supervisor as unknown as { backends: Map<string, TenantBackend> }
  internal.backends.set('bob', backend)
  try {
    supervisor.stopTenant('bob', 'test')
    child.emit('message', { type: 'tenant-tree-exit', ok: true, code: 0, graceful: true })
    child.emit('exit', 0, null)
    child.emit('disconnect')
    expect(await supervisor.awaitTenantExit('bob')).toBe(false)
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob' }])
  } finally { supervisor.shutdown() }
})

it('isolates a damaged stop record to its named tenant and makes it visible', async () => {
  const { root, config, supervisor } = setup()
  config.maxActiveBackends = 2
  const dir = join(root, '.tenants-luopan-unconfirmed-stops')
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'bob.json'), '')
  const internal = supervisor as unknown as { makeRoom(user: string): Promise<void> }
  try {
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob', state: 'damaged' }])
    await expect(supervisor.ensureReady('bob')).rejects.toThrow('unconfirmed backend stop')
    await expect(internal.makeRoom('other')).resolves.toBeUndefined()
    const visible = await call(config, supervisor, 'ann', 'GET', '/__gw/admin/api/luopan/stops')
    expect(visible.status).toBe(200)
    expect(visible.body).toContain('damaged')
  } finally { supervisor.shutdown() }
})

it('rejects a stop recovery if its PID changed after the operator read it', async () => {
  const { config, supervisor } = setup()
  const id = beginStopHold(config.tenantRoot, 'bob', 0)
  const old = readStopHolds(config.tenantRoot)[0]!
  updateStopPid(config.tenantRoot, 'bob', id, 12345)
  const body = { user: 'bob', id, version: old.version, treeExited: true, treeEvidence: 'verified previous runner exited' }
  try {
    expect((await call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/stops/recover', body)).status).toBe(400)
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob', id, pid: 12345 }])
  } finally { supervisor.shutdown() }
})

it('rejects a stale stop version after another process publishes its PID', async () => {
  const { root, config, supervisor } = setup()
  const id = beginStopHold(config.tenantRoot, 'bob', 0)
  const old = readStopHolds(config.tenantRoot)[0]!
  const path = join(root, '.tenants-luopan-unconfirmed-stops', 'bob.json')
  const script = 'const fs=require("node:fs");const p=process.argv[1],v=JSON.parse(fs.readFileSync(p,"utf8"));v.pid=12345;fs.writeFileSync(p+".tmp",JSON.stringify(v));fs.renameSync(p+".tmp",p)'
  const child = spawnSync(process.execPath, ['-e', script, path], { windowsHide: true })
  expect(child.status).toBe(0)
  const body = { user: 'bob', id, version: old.version, treeExited: true, treeEvidence: 'verified previous runner exited' }
  try {
    expect((await call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/stops/recover', body)).status).toBe(400)
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob', id, pid: 12345 }])
  } finally { supervisor.shutdown() }
})

it('lists and recovers one damaged delivery hold without clearing another', async () => {
  const { root, config, supervisor } = setup()
  beginLuopanHold(join(config.tenantRoot, 'bob'), 'bob', '{"batchId":"b"}', 123, 1)
  const dir = join(root, '.tenants-luopan-unconfirmed')
  writeFileSync(join(dir, 'alpha.json'), '')
  try {
    const holds = readLuopanHolds(config.tenantRoot)
    const broken = holds.find(row => row.user === 'alpha')!
    expect(broken.state).toBe('damaged')
    expect(holds.find(row => row.user === 'bob')?.state).toBeUndefined()
    const list = await call(config, supervisor, 'ann', 'GET', '/__gw/admin/api/luopan/holds')
    expect(list.status).toBe(200)
    const body = { user: 'alpha', version: broken.version, treeExited: true, batchChecked: true, batchState: 'absent', treeEvidence: 'verified old tree is gone', batchEvidence: 'checked saved session records' }
    expect((await call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/holds/recover', body)).status).toBe(200)
    expect(hasLuopanHold(config.tenantRoot, 'alpha')).toBe(false)
    expect(hasLuopanHold(config.tenantRoot, 'bob')).toBe(true)
  } finally { supervisor.shutdown() }
})

it('shares canonical reservations through a junction and refuses existing alias-side records', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-alias-'))
  const canonical = join(root, 'real', 'tenants'), alias = join(root, 'alias')
  mkdirSync(canonical, { recursive: true }); symlinkSync(canonical, alias, 'junction')
  const usersFile = join(root, 'users.yaml'); writeFileSync(usersFile, 'users:\n  - name: bob\n')
  const config = { tenantRoot: alias, usersFile, idleTimeoutMs: 0, maxActiveBackends: 2 } as GatewayConfig
  const supervisor = new Supervisor(config)
  try {
    beginLuopanHold(join(alias, 'bob'), 'bob', '{"batchId":"b"}', 123, 1)
    expect(hasLuopanHold(canonical, 'bob')).toBe(true)
    const restarted = new Supervisor({ ...config, tenantRoot: canonical })
    try { await expect(restarted.ensureReady('bob')).rejects.toThrow('unconfirmed luopan delivery') }
    finally { restarted.shutdown() }
    const legacy = join(root, '.alias-luopan-unconfirmed')
    mkdirSync(legacy); writeFileSync(join(legacy, 'old.json'), '{}')
    expect(() => new Supervisor(config)).toThrow('legacy tenant-root alias records')
  } finally { supervisor.shutdown() }
})

it('refuses two distinct roots whose tenant homes are junctions to the same directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-shared-home-'))
  const firstRoot = join(root, 'first'), secondRoot = join(root, 'second'), shared = join(root, 'shared')
  for (const path of [firstRoot, secondRoot, shared]) mkdirSync(path)
  symlinkSync(shared, join(firstRoot, 'bob'), 'junction'); symlinkSync(shared, join(secondRoot, 'bob'), 'junction')
  const usersFile = join(root, 'users.yaml'); writeFileSync(usersFile, 'users:\n  - name: bob\n')
  const config = { tenantRoot: firstRoot, usersFile, idleTimeoutMs: 0, maxActiveBackends: 1 } as GatewayConfig
  const first = new Supervisor(config), second = new Supervisor({ ...config, tenantRoot: secondRoot })
  try {
    await expect(first.ensureReady('bob')).rejects.toThrow('linked or non-directory tenant home')
    await expect(second.ensureReady('bob')).rejects.toThrow('linked or non-directory tenant home')
  } finally { first.shutdown(); second.shutdown() }
})

it('does not clear a later stop from another process when resolving an older delivery hold', async () => {
  const { root, config, supervisor } = setup()
  beginLuopanHold(join(config.tenantRoot, 'bob'), 'bob', '{"batchId":"b"}', 123, 1)
  const version = readLuopanHolds(config.tenantRoot)[0]!.version
  const stop = 'later-generation'
  const dir = join(root, '.tenants-luopan-unconfirmed-stops')
  const writer = spawnSync(process.execPath, ['-e', 'const fs=require("node:fs");fs.mkdirSync(process.argv[1],{recursive:true});fs.writeFileSync(process.argv[1]+"/bob.json",JSON.stringify({user:"bob",id:"later-generation",pid:456}))', dir], { windowsHide: true })
  expect(writer.status).toBe(0)
  const body = { user: 'bob', version, treeExited: true, batchChecked: true, batchState: 'absent', treeEvidence: 'old runner and child exited', batchEvidence: 'reopened journal has no b' }
  try {
    expect((await call(config, supervisor, 'ann', 'POST', '/__gw/admin/api/luopan/holds/recover', body)).status).toBe(200)
    expect(readStopHolds(config.tenantRoot)).toMatchObject([{ user: 'bob', id: stop, pid: 456 }])
    await expect(supervisor.ensureReady('bob')).rejects.toThrow('unconfirmed backend stop')
  } finally { supervisor.shutdown() }
})

it('keeps all backends running if shutdown cannot reserve every stop', () => {
  const { root, config, supervisor } = setup()
  const internal = supervisor as unknown as { backends: Map<string, TenantBackend> }
  const make = (user: string): TenantBackend => ({ user, home: join(config.tenantRoot, user), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child: Object.assign(new EventEmitter(), { pid: 12345, kill: () => { throw new Error('must not signal') }, send: () => { throw new Error('must not signal') } }) as ChildProcess })
  const first = make('ann'), second = make('bob')
  internal.backends.set('ann', first); internal.backends.set('bob', second)
  const locks = join(root, '.tenants-luopan-unconfirmed-locks')
  mkdirSync(locks, { recursive: true }); writeFileSync(join(locks, 'bob.lock'), 'held')
  try {
    expect(() => supervisor.shutdown()).toThrow()
    expect(first.ready && first.child !== undefined).toBe(true)
    expect(second.ready && second.child !== undefined).toBe(true)
    expect(readStopHolds(config.tenantRoot)).toEqual([])
  } finally { delete first.child; delete second.child; supervisor.shutdown() }
})
