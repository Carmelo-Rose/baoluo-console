import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { spawn, type ChildProcess } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { postToBackend } from '../src/luopan-deliveries.ts'
import { hasLuopanHold } from '../src/luopan-holds.ts'
import { Supervisor, type TenantBackend } from '../src/supervisor.ts'
import { proxyHttp, proxyUpgrade } from '../src/proxy.ts'

it('retains an unknown result through a fresh supervisor and reserves its capacity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-unknown-'))
  const config = { tenantRoot: join(root, 'tenants'), usersFile: join(root, 'users.yaml'), consoleStateFile: join(root, 'state'), consoleSettingsFile: join(root, 'settings'), publishedDir: join(root, 'published'), tenantTemplate: '', patches: [], rolePatches: {}, defaultRole: 'member', adminRoles: [], maxActiveBackends: 1, idleTimeoutMs: 0 } as GatewayConfig
  writeFileSync(config.usersFile, 'users:\n  - name: alpha\n  - name: beta\n')
  const server = createServer((_req, res) => { res.destroy() })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const child = Object.assign(new EventEmitter(), { pid: undefined, kill: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'alpha', home: join(config.tenantRoot, 'alpha'), port: (server.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  try {
    await expect(postToBackend(backend, 'token', '{}')).rejects.toThrow()
    expect(hasLuopanHold(config.tenantRoot, 'alpha')).toBe(true)
    const restarted = new Supervisor(config)
    try {
      await expect(restarted.ensureReady('alpha')).rejects.toThrow('unconfirmed')
      await expect(restarted.ensureReady('beta')).rejects.toThrow('busy')
    } finally { restarted.shutdown() }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})

it('releases the reservation after a complete valid success response', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-success-'))
  const server = createServer((req, res) => { req.resume(); res.end('{"reportId":"r","sessionId":"s"}') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const child = Object.assign(new EventEmitter(), { pid: undefined, kill: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'alpha', home: join(root, 'alpha'), port: (server.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  try {
    expect((await postToBackend(backend, 'token', '{"batchId":"b"}')).status).toBe(200)
    expect(hasLuopanHold(root, 'alpha')).toBe(false)
    expect((await postToBackend(backend, 'token', '{"batchId":"next"}')).status).toBe(200)
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})

it.each([
  [405, { allow: 'GET, HEAD' }, '', false],
  [403, { 'x-dsh-luopan-refusal': 'prewrite-v1' }, '{"error":"scope"}', false],
  [403, {}, '{"error":"scope"}', true],
  [405, { allow: 'POST' }, '', true],
  [500, { 'x-dsh-luopan-refusal': 'prewrite-v1' }, '', true],
])('classifies only evidenced refusal %i %#', async (status, headers, body, held) => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-refusal-'))
  const server = createServer((req, res) => { req.resume(); res.writeHead(status, headers); res.end(body) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const child = Object.assign(new EventEmitter(), { pid: undefined, kill: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'alpha', home: join(root, 'alpha'), port: (server.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  try {
    expect((await postToBackend(backend, 'token', '{"batchId":"b"}')).status).toBe(status)
    expect(hasLuopanHold(root, 'alpha')).toBe(held)
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})

it('does not report success if the generation changes before a valid response', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-generation-'))
  const received = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => { req.resume(); received.resolve(); await release.promise; res.end('{"reportId":"r","sessionId":"s"}') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const child = Object.assign(new EventEmitter(), { pid: undefined, kill: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'alpha', home: join(root, 'alpha'), port: (server.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  try {
    const response = postToBackend(backend, 'token', '{"batchId":"b"}')
    await received.promise
    backend.ready = false; delete backend.child
    release.resolve()
    await expect(response).rejects.toThrow('generation changed')
    expect(hasLuopanHold(root, 'alpha')).toBe(true)
  } finally { release.resolve(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

it('leaves a failed response quarantined while a different ready tenant remains usable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-other-'))
  const config = { tenantRoot: join(root, 'tenants'), usersFile: join(root, 'users.yaml'), consoleStateFile: join(root, 'state'), consoleSettingsFile: join(root, 'settings'), publishedDir: join(root, 'published'), tenantTemplate: '', patches: [], rolePatches: {}, defaultRole: 'member', adminRoles: [], maxActiveBackends: 2, idleTimeoutMs: 0 } as GatewayConfig
  writeFileSync(config.usersFile, 'users:\n  - name: alpha\n  - name: beta\n')
  const server = createServer((req, res) => { req.resume(); res.writeHead(500); res.end('{"error":"failure"}') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const child = Object.assign(new EventEmitter(), { pid: undefined, kill: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'alpha', home: join(config.tenantRoot, 'alpha'), port: (server.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const beta: TenantBackend = { ...backend, user: 'beta', home: join(config.tenantRoot, 'beta'), cookies: new Map() }
  const supervisor = new Supervisor(config)
  const map = supervisor as unknown as { backends: Map<string, TenantBackend> }
  map.backends.set('alpha', backend); map.backends.set('beta', beta)
  try {
    expect((await postToBackend(backend, 'token', '{"batchId":"b"}')).status).toBe(500)
    expect(hasLuopanHold(config.tenantRoot, 'alpha')).toBe(true)
    expect(readFileSync(join(root, '.tenants-luopan-unconfirmed', 'alpha.json'), 'utf8')).toContain('"status":500')
    expect(await supervisor.ensureReady('alpha')).toBe(backend)
    expect(() => postToBackend(backend, 'token', '{"batchId":"b"}')).toThrow()
    expect(await supervisor.ensureReady('beta')).toBe(beta)
  } finally { supervisor.shutdown(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

it('keeps a real writing process alive when a second tenant hits capacity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-process-'))
  const config = { tenantRoot: join(root, 'tenants'), usersFile: join(root, 'users.yaml'), consoleStateFile: join(root, 'state'), consoleSettingsFile: join(root, 'settings'), publishedDir: join(root, 'published'), tenantTemplate: '', patches: [], rolePatches: {}, defaultRole: 'member', adminRoles: [], maxActiveBackends: 1, idleTimeoutMs: 0 } as GatewayConfig
  writeFileSync(config.usersFile, 'users:\n  - name: alpha\n  - name: beta\n')
  const script = `const http=require('node:http'),fs=require('node:fs'); const server=http.createServer((req,res)=>{req.resume();process.send({type:'entered'});process.once('message',()=>{fs.writeFileSync(process.argv[1],'batch');res.end('{"reportId":"r","sessionId":"s"}');process.send({type:'written'});process.once('message',()=>server.close(()=>process.exit(0)))})});server.listen(0,'127.0.0.1',()=>process.send({type:'ready',port:server.address().port}));`
  const child = spawn(process.execPath, ['-e', script, join(root, 'written')], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true })
  const messages: Record<string, PromiseWithResolvers<Record<string, number>>> = { ready: Promise.withResolvers(), entered: Promise.withResolvers(), written: Promise.withResolvers() }
  child.on('message', message => { if (typeof message === 'object' && message !== null && 'type' in message && typeof message.type === 'string') messages[message.type]?.resolve(message as Record<string, number>) })
  const ready = await messages.ready!.promise
  const backend: TenantBackend = { user: 'alpha', home: join(config.tenantRoot, 'alpha'), port: ready.port!, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const supervisor = new Supervisor(config)
  const map = supervisor as unknown as { backends: Map<string, TenantBackend> }
  map.backends.set('alpha', backend)
  try {
    const response = postToBackend(backend, 'token', '{"batchId":"b"}', 100)
    await messages.entered!.promise
    await expect(response).rejects.toThrow('exceeded')
    await expect(supervisor.ensureReady('beta')).rejects.toThrow('busy')
    expect(child.exitCode).toBeNull()
    expect(child.killed).toBe(false)
    child.send('release')
    await messages.written!.promise
    expect(readFileSync(join(root, 'written'), 'utf8')).toBe('batch')
    const exited = Promise.withResolvers<void>()
    child.once('exit', () => exited.resolve())
    child.send('exit')
    await exited.promise
    expect(child.exitCode).toBe(0)
    delete backend.child
    expect(hasLuopanHold(config.tenantRoot, 'alpha')).toBe(true)
    unlinkSync(join(root, '.tenants-luopan-unconfirmed', 'alpha.json'))
    expect(hasLuopanHold(config.tenantRoot, 'alpha')).toBe(false)
  } finally { child.kill(); supervisor.shutdown() }
})

it('does not evict a timed out write and observes removal of its reservation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-timeout-'))
  const config = { tenantRoot: join(root, 'tenants'), usersFile: join(root, 'users.yaml'), consoleStateFile: join(root, 'state'), consoleSettingsFile: join(root, 'settings'), publishedDir: join(root, 'published'), tenantTemplate: '', patches: [], rolePatches: {}, defaultRole: 'member', adminRoles: [], maxActiveBackends: 1, idleTimeoutMs: 0 } as GatewayConfig
  writeFileSync(config.usersFile, 'users:\n  - name: alpha\n  - name: beta\n')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const written = join(root, 'written')
  const server = createServer(async (req, res) => { req.resume(); entered.resolve(); await release.promise; writeFileSync(written, 'batch-1'); res.end('{}') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const child = Object.assign(new EventEmitter(), { pid: undefined, kill: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'alpha', home: join(config.tenantRoot, 'alpha'), port: (server.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const supervisor = new Supervisor(config)
  const map = supervisor as unknown as { backends: Map<string, TenantBackend> }
  map.backends.set('alpha', backend)
  try {
    const response = postToBackend(backend, 'token', '{"batchId":"batch-1"}', 100)
    await entered.promise
    await expect(response).rejects.toThrow('exceeded')
    await expect(supervisor.ensureReady('beta')).rejects.toThrow('busy')
    expect(backend.child).toBe(child)
    release.resolve()
    await new Promise<void>(resolve => server.close(() => resolve()))
    expect(readFileSync(written, 'utf8')).toBe('batch-1')
    unlinkSync(join(root, '.tenants-luopan-unconfirmed', 'alpha.json'))
    expect(await supervisor.ensureReady('alpha')).toBe(backend)
  } finally { release.resolve(); supervisor.shutdown(); server.close() }
})

it('keeps ordinary HTTP and WebSocket traffic usable during a slow delivery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luopan-traffic-'))
  const config = { tenantRoot: join(root, 'tenants'), usersFile: join(root, 'users.yaml'), consoleStateFile: join(root, 'state'), consoleSettingsFile: join(root, 'settings'), publishedDir: join(root, 'published'), tenantTemplate: '', patches: [], rolePatches: {}, defaultRole: 'member', adminRoles: [], maxActiveBackends: 1, idleTimeoutMs: 0 } as GatewayConfig
  writeFileSync(config.usersFile, 'users:\n  - name: alpha\n  - name: beta\n')
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const target = createServer(async (req, res) => {
    req.resume()
    if (req.url === '/__luopan/internal/deliveries') { entered.resolve(); await release.promise; res.end('{"reportId":"r","sessionId":"s"}') }
    else res.end('ordinary traffic')
  })
  target.on('upgrade', (_req, socket) => { socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n') })
  await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve))
  const child = Object.assign(new EventEmitter(), { pid: undefined, kill: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'alpha', home: join(config.tenantRoot, 'alpha'), port: (target.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const supervisor = new Supervisor(config)
  const internal = supervisor as unknown as { backends: Map<string, TenantBackend> }
  internal.backends.set('alpha', backend)
  const gateway = createServer(async (req, res) => { try { proxyHttp(req, res, await supervisor.ensureReady('alpha'), supervisor) } catch { res.writeHead(503); res.end() } })
  gateway.on('upgrade', (req, socket, head) => { void supervisor.ensureReady('alpha').then(current => proxyUpgrade(req, socket, head, current, supervisor), () => socket.destroy()) })
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  try {
    const delivery = postToBackend(backend, 'token', '{"batchId":"b"}')
    await entered.promise
    expect(() => postToBackend(backend, 'token', '{"batchId":"b"}')).toThrow()
    await expect(supervisor.ensureReady('beta')).rejects.toThrow('busy')
    const port = (gateway.address() as AddressInfo).port
    expect(await (await fetch(`http://127.0.0.1:${port}/ping`)).text()).toBe('ordinary traffic')
    const upgraded = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/ws', headers: { connection: 'Upgrade', upgrade: 'websocket' } })
      req.on('upgrade', (res, socket) => { resolve(res.statusCode ?? 0); socket.destroy() }); req.on('error', reject); req.end()
    })
    expect(upgraded).toBe(101)
    release.resolve(); expect((await delivery).status).toBe(200)
  } finally { release.resolve(); supervisor.shutdown(); gateway.closeAllConnections(); target.closeAllConnections(); await Promise.all([new Promise<void>(resolve => gateway.close(() => resolve())), new Promise<void>(resolve => target.close(() => resolve()))]) }
})

it('keeps an existing tenant available and catches an unreadable hold directory in the reaper', async () => {
  vi.useFakeTimers()
  const root = mkdtempSync(join(tmpdir(), 'luopan-corrupt-'))
  const config = { tenantRoot: join(root, 'tenants'), usersFile: join(root, 'users.yaml'), idleTimeoutMs: 1, maxActiveBackends: 2 } as GatewayConfig
  writeFileSync(config.usersFile, 'users:\n  - name: alpha\n')
  const supervisor = new Supervisor(config)
  const child = Object.assign(new EventEmitter(), { pid: undefined, kill: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'alpha', home: join(config.tenantRoot, 'alpha'), port: 1, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  const internal = supervisor as unknown as { backends: Map<string, TenantBackend> }
  internal.backends.set('alpha', backend)
  writeFileSync(join(root, '.tenants-luopan-unconfirmed'), 'not a directory')
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    expect(await supervisor.ensureReady('alpha')).toBe(backend)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(log).toHaveBeenCalled()
    expect(backend.child).toBe(child)
  } finally { supervisor.shutdown(); log.mockRestore(); vi.useRealTimers() }
})
