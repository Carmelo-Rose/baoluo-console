/**
 * Windows tenant stop is an IPC handshake, not an immediate taskkill.
 * Platform is injected: these cases run on Linux and do not prove a real
 * Windows process tree.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { IncomingMessage, request as httpRequest, ServerResponse } from 'node:http'
import { Socket, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleAdminRequest } from '../src/admin-routes.ts'
import { GATEWAY_DIR, type GatewayConfig } from '../src/config.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'
import {
  setRunnerStopWaitForTests,
  setSupervisorPlatformForTests,
  Supervisor,
} from '../src/supervisor.ts'
import { isDeleting, resetTenantLifecycleForTests } from '../src/tenant-lifecycle.ts'
import { loadUsers } from '../src/users.ts'
import { beginLuopanHold, endLuopanHold, hasLuopanHold, beginStopHold, confirmStopHold, readStopHolds } from '../src/luopan-holds.ts'

const HOST = 'lan.example:9090'
const ENV_KEYS = ['FAKE_DSH_MARKER', 'FAKE_DSH_MODE', 'FAKE_DSH_DRAIN_MS', 'DSH_GATEWAY_TENANT_GENERATION', 'PATH']
const savedEnv = new Map(ENV_KEYS.map(key => [key, process.env[key]]))
const roots: string[] = []
const pools: Supervisor[] = []
const gateways: Gateway[] = []
const runners: ChildProcess[] = []
const markers: string[] = []

const PEOPLE = `users:
  - name: ann
    role: admin
  - name: nils
`

const FAKE_DSH = `'use strict'
const { createServer } = require('node:http')
const { appendFileSync } = require('node:fs')
const marker = process.env.FAKE_DSH_MARKER
const mode = process.env.FAKE_DSH_MODE || 'graceful'
const drainMs = Number(process.env.FAKE_DSH_DRAIN_MS || 40)
function note(line) {
  if (marker) appendFileSync(marker, line + '\\n')
}
let drains = 0
let server
function drain(why) {
  note('drain ' + why)
  if (drains > 0) return
  drains += 1
  if (mode === 'hang') return
  try {
    if (typeof process.send === 'function') {
      process.send({ type: 'dsh-draining' })
      note('sent dsh-draining')
    }
  } catch (error) {}
  setTimeout(() => {
    if (server) server.close()
    note('exit')
    process.exit(0)
  }, drainMs)
}
function accept(message) {
  note('msg ' + JSON.stringify(message))
  if (!message || typeof message !== 'object' || Array.isArray(message)) return
  if (Object.keys(message).length === 1 && message.type === 'dsh-graceful-stop') drain('graceful-stop')
}
process.on('message', accept)
process.on('SIGTERM', () => { note('sigterm'); drain('sigterm') })
process.on('disconnect', () => { note('parent-disconnect'); drain('disconnect') })
setInterval(() => {}, 1000)
if (mode === 'descendant') {
  const writer = require('node:child_process').spawn(process.execPath, ['-e',
    'const fs = require("node:fs"); setInterval(() => fs.appendFileSync(process.env.FAKE_DSH_MARKER, "pulse" + String.fromCharCode(10)), 35); setTimeout(() => process.exit(0), 12000)'
  ], { detached: true, windowsHide: true, stdio: 'ignore' })
  writer.unref()
}
note('pid ' + process.pid)
note('ipc ' + String(process.env.DSH_PARENT_IPC_SHUTDOWN))
note('generation ' + String(process.env.DSH_GATEWAY_TENANT_GENERATION))
if (mode === 'junk') {
  setTimeout(() => {
    try { process.send({ type: 'dsh-draining', extra: true }) } catch (error) {}
    try { process.send(['x']) } catch (error) {}
    try { process.send({ type: 'other' }) } catch (error) {}
  }, 20)
}
const portAt = process.argv.indexOf('--port')
if (portAt !== -1) {
  const port = Number(process.argv[portAt + 1])
  server = createServer((req, res) => {
    if (drains > 0) { res.writeHead(503); res.end(); return }
    if (mode === 'pending' && !require('node:fs').existsSync(marker + '.ready')) {
      note('handshake')
      const poll = setInterval(() => {
        if (!require('node:fs').existsSync(marker + '.ready')) return
        clearInterval(poll)
        res.writeHead(200, { 'set-cookie': 'dsh-auth=abc; Path=/' })
        res.end('ok')
      }, 15)
      return
    }
    res.writeHead(200, { 'set-cookie': 'dsh-auth=abc; Path=/' })
    res.end('ok')
  })
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write('dsh web: http://127.0.0.1:' + port + '/\\n')
    note('listen')
  })
}
`

afterEach(async () => {
  const closing = gateways.splice(0)
  for (const gateway of closing) gateway.close()
  resetTenantLifecycleForTests()
  setSupervisorPlatformForTests(undefined)
  setRunnerStopWaitForTests(undefined)
  const closingPools = pools.splice(0)
  for (const pool of closingPools) pool.shutdown()
  // Fake runners may never emit exit. Bound the wait so cleanup cannot stall
  // the next case, then kill any real leftover processes before removing roots.
  await Promise.race([
    Promise.all(closingPools.map(pool => pool.awaitShutdown().catch(() => undefined))),
    pause(1_500),
  ])
  const leftover = runners.splice(0)
  for (const runner of leftover) {
    try { runner.kill('SIGKILL') } catch { /* already gone */ }
  }
  await Promise.all(leftover.map(runner => waitForChildExit(runner)))
  for (const marker of markers.splice(0)) killMarked(marker)
  await Promise.all(closing.map(gateway => gateway.awaitShutdown()))
  await pause(40)
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  for (const root of roots.splice(0)) await removeRoot(root)
})

function killMarked(marker: string): void {
  if (!existsSync(marker)) return
  for (const match of readFileSync(marker, 'utf8').matchAll(/^pid (\d+)$/gm)) {
    if (match[1] === undefined) continue
    try { process.kill(Number(match[1]), 'SIGKILL') } catch { /* already gone */ }
  }
}

function waitForChildExit(child: ChildProcess, timeoutMs = 2_000): Promise<void> {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(resolve, timeoutMs)
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
}

async function removeRoot(root: string): Promise<void> {
  const deadline = Date.now() + 2_000
  for (;;) {
    try {
      rmSync(root, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') || Date.now() >= deadline) throw error
      await new Promise<void>(resolve => { setTimeout(resolve, 40) })
    }
  }
}

function rootDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-win-'))
  roots.push(root)
  return root
}

function writeFake(root: string): { script: string, marker: string } {
  const script = join(root, 'dsh.cjs')
  const marker = join(root, 'marker.log')
  writeFileSync(script, FAKE_DSH)
  markers.push(marker)
  return { script, marker }
}

function installTaskkill(root: string): string {
  const bin = join(root, 'bin')
  const log = join(root, 'taskkill.log')
  mkdirSync(bin)
  writeFileSync(join(bin, 'taskkill'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nkill -9 "$2" 2>/dev/null || true\nexit 0\n`)
  chmodSync(join(bin, 'taskkill'), 0o755)
  const path = process.env.PATH ?? ''
  return `${bin}:${path}`
}

function spawnRunner(script: string, extra: NodeJS.ProcessEnv = {}): ChildProcess {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ['DSH_TENANT_DEPLOYMENTS_FILE', 'DSH_MODEL_ROUTING_FILE', 'DSH_HOME', 'DSH_RUNNER_PLATFORM', 'DSH_RUNNER_STOP_WAIT_MS', 'FAKE_DSH_MODE', 'FAKE_DSH_MARKER', 'FAKE_DSH_DRAIN_MS']) {
    delete env[key]
  }
  Object.assign(env, extra)
  const child = spawn(process.execPath, [join(GATEWAY_DIR, 'dist', 'tenant-runner.js'), process.execPath, script], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env,
  })
  runners.push(child)
  return child
}

function sendStop(child: ChildProcess, times = 1): void {
  const deliver = (): void => {
    for (let index = 0; index < times; index += 1) {
      try { child.send({ type: 'tenant-stop', id: randomUUID() }) } catch { /* channel not up yet */ }
    }
  }
  deliver()
  if (child.connected !== true) child.once('spawn', deliver)
}

function nextMessage(child: ChildProcess, timeoutMs = 4_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('tenant ipc timed out')) }, timeoutMs)
    child.once('message', message => { clearTimeout(timer); resolve(message) })
  })
}

function exitCode(child: ChildProcess, timeoutMs = 4_000): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('runner exit timed out')) }, timeoutMs)
    child.once('exit', code => { clearTimeout(timer); resolve(code) })
  })
}

async function markerText(marker: string, pattern: RegExp, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const text = existsSync(marker) ? readFileSync(marker, 'utf8') : ''
    if (pattern.test(text)) return text
    if (Date.now() >= deadline) throw new Error(`marker timeout ${String(pattern)}: ${JSON.stringify(text)}`)
    await new Promise<void>(resolve => { setTimeout(resolve, 15) })
  }
}

function deployment(root: string, script: string): GatewayConfig {
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, PEOPLE)
  return {
    usersFile,
    tenantRoot: join(root, 'tenants'),
    consoleSettingsFile: join(root, 'console-settings.yaml'),
    auditFile: join(root, 'audit.jsonl'),
    loginLinksFile: join(root, 'login-links.json'),
    consoleStateFile: join(root, 'console-state.yaml'),
    publishedDir: join(root, 'published'),
    tenantTemplate: '',
    patches: [],
    rolePatches: {},
    defaultRole: 'member',
    adminRoles: ['admin'],
    listenHost: '127.0.0.1',
    listenPort: 9090,
    basePort: 47_321,
    portSpan: 32,
    startupTimeoutMs: 5_000,
    idleTimeoutMs: 0,
    maxActiveBackends: 4,
    repoRoot: root,
    nodeExecutable: process.execPath,
    sessionMaxAgeMs: 86_400_000,
    tempRoot: '',
    loginLinkTtlMs: 3_600_000,
    secretFile: join(root, '.secret'),
    consoleOverlayDir: '',
    entitlementCatalogFile: join(root, 'catalog.json'),
    featureCatalogFile: join(root, 'features.yaml'),
    dshCli: script,
  } as GatewayConfig
}

class Recorder extends ServerResponse {
  status = 0
  body = ''
  constructor() { super(new IncomingMessage(new Socket())) }
  override writeHead(status: number): this { this.status = status; return this }
  json(): Record<string, unknown> { return JSON.parse(this.body) as Record<string, unknown> }
  override end(chunk?: unknown): this {
    if (typeof chunk === 'string') this.body += chunk
    else if (Buffer.isBuffer(chunk)) this.body += chunk.toString('utf8')
    return this
  }
}

function adminDelete(config: GatewayConfig, supervisor: Supervisor, name = 'nils'): Promise<Recorder> {
  const req = new IncomingMessage(new Socket())
  req.method = 'DELETE'
  req.url = `/__gw/admin/api/users/${name}`
  req.headers = { host: HOST, origin: `http://${HOST}` }
  req.push(null)
  const res = new Recorder()
  return handleAdminRequest(req, res, { config, supervisor, user: 'ann' }).then(() => res)
}

function adminCreate(config: GatewayConfig, supervisor: Supervisor, name: string): Promise<Recorder> {
  const req = new IncomingMessage(new Socket())
  req.method = 'POST'
  req.url = '/__gw/admin/api/users'
  req.headers = { host: HOST, origin: `http://${HOST}`, 'content-type': 'application/json' }
  req.push(Buffer.from(JSON.stringify({ users: [{ name }] })))
  req.push(null)
  const res = new Recorder()
  return handleAdminRequest(req, res, { config, supervisor, user: 'ann' }).then(() => res)
}

function httpStatus(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: '/' }, res => {
      res.resume()
      res.once('end', () => { resolve(res.statusCode ?? 0) })
    })
    req.once('error', reject)
    req.end()
  })
}

class FastExit extends Supervisor {
  protected override backendExitWaitMs(): number { return 80 }
}

function plant(pool: Supervisor, child: ChildProcess): void {
  const home = join(pool['config'].tenantRoot, 'nils')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'report.json'), 'keep')
  pool['backends'].set('nils', {
    user: 'nils', home, port: 1, cookies: new Map(), activeSockets: 0, lastActivity: Date.now(), ready: true, child,
  })
}

type Reply =
  | 'graceful'
  | 'forced'
  | 'silent'
  | 'invalid'
  | 'late-graceful'
  | 'disconnect-first'
  | 'disconnect-silent'
  | 'disconnect-first-silent'
  | 'exit-no-disconnect'
  | 'posix-graceful'
  | 'posix-forced'

function fakeRunner(kind: Reply): { child: ChildProcess, sent: unknown[], flags: { killed: boolean, disconnected: boolean, exited: boolean } } {
  const sent: unknown[] = []
  const flags = { killed: false, disconnected: false, exited: false }
  const emitter = new EventEmitter()
  const child = emitter as unknown as ChildProcess
  Object.defineProperty(child, 'pid', { value: 424242 })
  const emitExitEvent = (): void => { flags.exited = true; emitter.emit('exit', 0, null) }
  const emitDisconnectEvent = (): void => { flags.disconnected = true; emitter.emit('disconnect') }
  const emitExit = (graceful: boolean): void => {
    setImmediate(() => {
      emitter.emit('message', { type: 'tenant-tree-exit', ok: true, code: graceful ? 0 : 1, graceful })
      flags.exited = true
      emitter.emit('exit', graceful ? 0 : 1, null)
      emitDisconnectEvent()
    })
  }
  child.kill = () => {
    flags.killed = true
    if (kind === 'posix-graceful') emitExit(true)
    if (kind === 'posix-forced') emitExit(false)
    return true
  }
  child.send = (message: unknown) => {
    sent.push(message)
    if (kind === 'graceful') emitExit(true)
    if (kind === 'forced') emitExit(false)
    if (kind === 'late-graceful') {
      setImmediate(() => {
        flags.exited = true
        emitter.emit('exit', 0, null)
        setTimeout(() => {
          emitter.emit('message', { type: 'tenant-tree-exit', ok: true, code: 0, graceful: true })
          emitDisconnectEvent()
        }, 100)
      })
    }
    if (kind === 'disconnect-first') {
      setImmediate(() => {
        emitter.emit('message', { type: 'tenant-tree-exit', ok: true, code: 0, graceful: true })
        emitDisconnectEvent()
        setTimeout(emitExitEvent, 10)
      })
    }
    if (kind === 'disconnect-silent') {
      setImmediate(() => {
        emitExitEvent()
        emitDisconnectEvent()
      })
    }
    if (kind === 'disconnect-first-silent') {
      setImmediate(() => {
        emitDisconnectEvent()
        setTimeout(emitExitEvent, 100)
      })
    }
    if (kind === 'exit-no-disconnect') {
      setImmediate(emitExitEvent)
    }
    if (kind === 'invalid') {
      setImmediate(() => {
        emitter.emit('message', { type: 'tenant-tree-exit', ok: true, code: 0 })
        emitter.emit('message', { type: 'tenant-tree-exit', ok: true, code: 0, graceful: true, extra: 1 })
        emitter.emit('message', null)
        emitExitEvent()
        emitDisconnectEvent()
      })
    }
    return true
  }
  return { child, sent, flags }
}

describe('tenant runner graceful stop', () => {
  it('runs tenant-stop to a graceful dsh exit', async () => {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    const child = spawnRunner(script, {
      DSH_RUNNER_PLATFORM: 'win32',
      FAKE_DSH_MARKER: marker,
      FAKE_DSH_DRAIN_MS: '20',
    })
    await markerText(marker, /^pid /m)
    const reported = nextMessage(child)
    sendStop(child)
    expect(await reported).toEqual({ type: 'tenant-tree-exit', ok: true, code: 0, graceful: true, ...(process.platform === 'win32' ? { scope: 'win32-job-v1' } : {}) })
    const text = readFileSync(marker, 'utf8')
    expect(text).toContain('ipc 1')
    expect(text).toContain('drain graceful-stop')
    expect(text).toContain('sent dsh-draining')
    expect(text).not.toMatch(/^sigterm$/m)
  })

  it('ignores a repeated stop instead of force-killing', async () => {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    const child = spawnRunner(script, { DSH_RUNNER_PLATFORM: 'win32', FAKE_DSH_MARKER: marker, FAKE_DSH_DRAIN_MS: '80' })
    await markerText(marker, /^pid /m)
    const reported = nextMessage(child)
    sendStop(child, 2)
    expect(await reported).toMatchObject({ type: 'tenant-tree-exit', ok: true, graceful: true })
    const text = readFileSync(marker, 'utf8')
    expect(text.match(/dsh-graceful-stop/g)).toHaveLength(1)
    expect(text).not.toMatch(/^sigterm$/m)
  })

  it('treats parent disconnect as one graceful stop', async () => {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    const child = spawnRunner(script, { DSH_RUNNER_PLATFORM: 'win32', FAKE_DSH_MARKER: marker })
    await markerText(marker, /^pid /m)
    const exited = exitCode(child)
    child.disconnect()
    expect(await exited).toBe(0)
    const text = await markerText(marker, /drain graceful-stop/u)
    expect(text).not.toMatch(/^sigterm$/m)
  })

  it('stops during startup, before dsh is ready', async () => {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    const child = spawnRunner(script, { DSH_RUNNER_PLATFORM: 'win32', FAKE_DSH_MARKER: marker, FAKE_DSH_DRAIN_MS: '30' })
    const reported = nextMessage(child)
    sendStop(child)
    expect(await reported).toMatchObject({ ok: true, graceful: true })
    expect(readFileSync(marker, 'utf8')).toContain('drain graceful-stop')
  })

  it('ignores illegal parent and dsh messages', async () => {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    const child = spawnRunner(script, {
      DSH_RUNNER_PLATFORM: 'win32', FAKE_DSH_MARKER: marker, FAKE_DSH_MODE: 'junk', FAKE_DSH_DRAIN_MS: '20',
    })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    await markerText(marker, /^pid /m)
    for (const message of [
      { type: 'tenant-stop' },
      { type: 'tenant-stop', id: randomUUID(), extra: 1 },
      { type: 'tenant-stop', id: 'not-a-uuid' },
      { type: 'other', id: randomUUID() },
      null,
      ['nope'],
    ]) {
      try { child.send(message) } catch { /* Node rejects some values before they reach the runner */ }
    }
    await new Promise<void>(resolve => { setTimeout(resolve, 120) })
    expect(readFileSync(marker, 'utf8')).not.toContain('drain ')
    const reported = nextMessage(child)
    sendStop(child)
    expect(await reported).toMatchObject({ ok: true, graceful: true })
    expect(stderr).toMatch(/ignored ipc/u)
  })

  it('reports graceful false after the force-kill deadline', async () => {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    const log = join(root, 'taskkill.log')
    const child = spawnRunner(script, {
      DSH_RUNNER_PLATFORM: 'win32',
      DSH_RUNNER_STOP_WAIT_MS: '200',
      FAKE_DSH_MARKER: marker,
      FAKE_DSH_MODE: 'hang',
      ...(process.platform === 'win32' ? {} : { PATH: installTaskkill(root) }),
    })
    await markerText(marker, /^pid /m)
    const reported = nextMessage(child)
    sendStop(child)
    expect(await reported).toMatchObject({ type: 'tenant-tree-exit', ok: process.platform !== 'win32', graceful: false })
    const text = readFileSync(marker, 'utf8')
    const pid = /^pid (\d+)$/m.exec(text)?.[1]
    expect(pid).toMatch(/^\d+$/u)
    if (process.platform !== 'win32') expect(readFileSync(log, 'utf8')).toContain(`/PID ${pid ?? ''} /T /F`)
    expect(text).toContain('drain graceful-stop')
    expect(text).not.toMatch(/^sigterm$/m)
    await expect.poll(() => { try { process.kill(Number(pid), 0); return false } catch { return true } }).toBe(true)
  })

  it(`reports a graceful exit through the native ${process.platform === 'win32' ? 'IPC' : 'POSIX signal'} path`, async () => {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    const child = spawnRunner(script, { FAKE_DSH_MARKER: marker, FAKE_DSH_DRAIN_MS: '20', ...(process.platform === 'win32' ? { DSH_RUNNER_PLATFORM: 'win32' } : {}) })
    await markerText(marker, /^pid /m)
    const reported = nextMessage(child)
    if (process.platform === 'win32') sendStop(child)
    else child.kill('SIGTERM')
    expect(await reported).toEqual({ type: 'tenant-tree-exit', ok: true, code: 0, graceful: true, ...(process.platform === 'win32' ? { scope: 'win32-job-v1' } : {}) })
    const text = readFileSync(marker, 'utf8')
    if (process.platform === 'win32') {
      expect(text).toContain('ipc 1')
      expect(text).toContain('drain graceful-stop')
      expect(text).not.toMatch(/^sigterm$/m)
    } else {
      expect(text).toContain('ipc undefined')
      expect(text).toMatch(/^sigterm$/m)
      expect(text).not.toContain('dsh-graceful-stop')
    }
  })

  it('treats parent disconnect as a graceful stop on the native platform', async () => {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    const child = spawnRunner(script, { FAKE_DSH_MARKER: marker, ...(process.platform === 'win32' ? { DSH_RUNNER_PLATFORM: 'win32' } : {}) })
    await markerText(marker, /^pid /m)
    const exited = exitCode(child)
    child.disconnect()
    expect(await exited).toBe(0)
    if (process.platform === 'win32') {
      expect(await markerText(marker, /drain graceful-stop/u)).not.toMatch(/^sigterm$/m)
    } else {
      expect(await markerText(marker, /^sigterm$/m)).not.toContain('dsh-graceful-stop')
    }
  })
})

describe('supervisor platform branches', () => {
  async function remove(kind: Reply, platform: NodeJS.Platform, waitMs = 80): Promise<{
    removed: Recorder
    sent: unknown[]
    flags: { killed: boolean, disconnected: boolean, exited: boolean }
    kills: number[]
    home: string
    config: GatewayConfig
    pool: Supervisor
  }> {
    const root = rootDir()
    const config = deployment(root, join(root, 'missing.cjs'))
    const kills: number[] = []
    setSupervisorPlatformForTests(platform)
    const pool = new FastExit(config)
    pools.push(pool)
    Object.defineProperty(pool, 'backendExitWaitMs', { value: () => waitMs })
    const fake = fakeRunner(kind)
    plant(pool, fake.child)
    const removed = await adminDelete(config, pool)
    return { removed, sent: fake.sent, flags: fake.flags, kills, home: join(config.tenantRoot, 'nils'), config, pool }
  }

  it('sends tenant-stop on win32 and deletes the home only when the exit is graceful', async () => {
    const done = await remove('graceful', 'win32')
    expect(done.sent).toEqual([{ type: 'tenant-stop', id: expect.stringMatching(/^[0-9a-f-]{36}$/iu) }])
    expect(done.flags.killed).toBe(false)
    expect(done.kills).toEqual([])
    expect(done.removed.json().ok).toBe(true)
    expect(existsSync(done.home)).toBe(false)
  })

  it('accepts a graceful proof delivered more than 50ms after runner exit, before IPC disconnect', async () => {
    const done = await remove('late-graceful', 'win32', 500)
    expect(done.removed.json().ok).toBe(true)
    expect(done.kills).toEqual([])
    expect(existsSync(done.home)).toBe(false)
  })

  it('waits for runner exit when disconnect arrives first', async () => {
    const done = await remove('disconnect-first', 'win32', 500)
    expect(done.removed.json().ok).toBe(true)
    expect(done.kills).toEqual([])
    expect(existsSync(done.home)).toBe(false)
  })

  it('rejects a disconnected IPC channel without a graceful exit proof', async () => {
    const done = await remove('disconnect-silent', 'win32', 500)
    expect(done.removed.json().ok).toBe(false)
    expect(done.kills).toEqual([])
    expect(existsSync(join(done.home, 'report.json'))).toBe(true)
  })

  it('does not taskkill before exit after an unproved disconnect, then keeps the stop hold', async () => {
    const root = rootDir()
    const config = deployment(root, join(root, 'missing.cjs'))
    const kills: number[] = []
    setSupervisorPlatformForTests('win32')
    const pool = new FastExit(config)
    pools.push(pool)
    Object.defineProperty(pool, 'backendExitWaitMs', { value: () => 500 })
    const fake = fakeRunner('disconnect-first-silent')
    plant(pool, fake.child)
    const disconnected = new Promise<void>(resolve => { fake.child.once('disconnect', resolve) })
    const removed = adminDelete(config, pool)

    await disconnected
    expect(fake.flags.disconnected).toBe(true)
    expect(fake.flags.exited).toBe(false)
    expect(kills).toEqual([])
    expect(pool.unresolvedStops().map(row => row.user)).toContain('nils')

    expect((await removed).json().ok).toBe(false)
    expect(kills).toEqual([])
    expect(fake.flags.exited).toBe(true)
    expect(pool.unresolvedStops().map(row => row.user)).toContain('nils')
  })

  it('keeps the stop hold after exit times out without disconnect or proof, without taskkilling the old PID', async () => {
    const done = await remove('exit-no-disconnect', 'win32', 500)
    expect(done.flags.exited).toBe(true)
    expect(done.flags.disconnected).toBe(false)
    expect(done.kills).toEqual([])
    expect(done.removed.json().ok).toBe(false)
    expect(done.pool.unresolvedStops().map(row => row.user)).toContain('nils')
  })

  it('keeps the home without signalling a PID when win32 reports graceful false', async () => {
    const done = await remove('forced', 'win32')
    expect(done.flags.killed).toBe(false)
    expect(done.kills).toEqual([])
    expect(done.removed.json().ok).toBe(false)
    expect((done.removed.json().warnings as string[]).join('\n')).toMatch(/后端未退出/u)
    expect(existsSync(join(done.home, 'report.json'))).toBe(true)
    expect(existsSync(join(done.config.tenantRoot, '.home-delete-failed-nils'))).toBe(true)
    expect(existsSync(join(done.config.tenantRoot, '.login-deleted-nils'))).toBe(true)
    expect(readFileSync(done.config.usersFile, 'utf8')).not.toMatch(/^ {2}- name: nils$/m)
  })

  it('keeps the home without signalling a PID when win32 never reports', async () => {
    const done = await remove('silent', 'win32', 60)
    expect(done.sent).toHaveLength(1)
    expect(done.flags.killed).toBe(false)
    expect(done.kills).toEqual([])
    expect(done.removed.json().ok).toBe(false)
    expect(existsSync(join(done.home, 'report.json'))).toBe(true)
    expect(existsSync(join(done.config.tenantRoot, '.home-delete-failed-nils'))).toBe(true)
  })

  it('ignores an illegal tree-exit and does not delete the home', async () => {
    const warnings: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation(message => { warnings.push(String(message)) })
    try {
      const done = await remove('invalid', 'win32')
      expect(done.removed.json().ok).toBe(false)
      expect(existsSync(join(done.home, 'report.json'))).toBe(true)
      expect(warnings.some(line => line.includes('ignored tenant ipc'))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps POSIX on SIGTERM and deletes the home after a graceful report', async () => {
    const done = await remove('posix-graceful', 'linux')
    expect(done.sent).toEqual([])
    expect(done.flags.killed).toBe(true)
    expect(done.kills).toEqual([])
    expect(done.removed.json().ok).toBe(true)
    expect(existsSync(done.home)).toBe(false)
  })

  it('does not taskkill or delete the home when POSIX was force-killed', async () => {
    const done = await remove('posix-forced', 'linux')
    expect(done.flags.killed).toBe(true)
    expect(done.kills).toEqual([])
    expect(done.removed.json().ok).toBe(false)
    expect(existsSync(join(done.home, 'report.json'))).toBe(true)
    expect(existsSync(join(done.config.tenantRoot, '.home-delete-failed-nils'))).toBe(true)
  })
})

describe('supervisor with a real runner', () => {
  it('deletes the home only after dsh drains and exits gracefully', async () => {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    process.env.FAKE_DSH_MARKER = marker
    process.env.FAKE_DSH_MODE = 'graceful'
    process.env.FAKE_DSH_DRAIN_MS = '400'
    setSupervisorPlatformForTests('win32')
    const config = deployment(root, script)
    const pool = new Supervisor(config)
    pools.push(pool)
    const ready = await pool.ensureReady('nils')
    const home = join(config.tenantRoot, 'nils')
    let settled = false
    const deleted = adminDelete(config, pool).then(result => { settled = true; return result })
    const deadline = Date.now() + 2_000
    let status = 0
    while (Date.now() < deadline && !settled) {
      try { status = await httpStatus(ready.port) } catch { status = 0 }
      if (status === 503) break
      await new Promise<void>(resolve => { setTimeout(resolve, 20) })
    }
    expect(settled).toBe(false)
    expect(status).toBe(503)
    const removed = await deleted
    expect(removed.json().ok).toBe(true)
    expect(existsSync(home)).toBe(false)
    const text = readFileSync(marker, 'utf8')
    expect(text).toContain('ipc 1')
    expect(text).toContain('drain graceful-stop')
    expect(text).toContain('sent dsh-draining')
    expect(text).not.toMatch(/^sigterm$/m)
  }, 15_000)

  it('keeps the home when the graceful stop times out and is force-killed', async () => {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    process.env.FAKE_DSH_MARKER = marker
    process.env.FAKE_DSH_MODE = 'hang'
    if (process.platform !== 'win32') process.env.PATH = installTaskkill(root)
    setSupervisorPlatformForTests('win32')
    setRunnerStopWaitForTests(200)
    const config = deployment(root, script)
    const pool = new Supervisor(config)
    pools.push(pool)
    await pool.ensureReady('nils')
    const home = join(config.tenantRoot, 'nils')
    writeFileSync(join(home, 'report.json'), 'keep')
    const removed = await adminDelete(config, pool)
    expect(removed.json().ok).toBe(false)
    expect((removed.json().warnings as string[]).join('\n')).toMatch(/后端未退出/u)
    expect(existsSync(join(home, 'report.json'))).toBe(true)
    expect(existsSync(join(config.tenantRoot, '.home-delete-failed-nils'))).toBe(true)
    expect(existsSync(join(config.tenantRoot, '.login-deleted-nils'))).toBe(true)
    const text = readFileSync(marker, 'utf8')
    expect(text).toContain('drain graceful-stop')
    expect(text).not.toMatch(/^sigterm$/m)
    const pid = Number(/^pid (\d+)$/m.exec(text)?.[1])
    expect(pid).toBeGreaterThan(0)
    await expect.poll(() => { try { process.kill(pid, 0); return false } catch { return true } }).toBe(true)
    if (process.platform !== 'win32') expect(readFileSync(join(root, 'taskkill.log'), 'utf8')).toMatch(/\/T \/F/u)
  }, 15_000)
})

function heldRunner(kind: Reply): { child: ChildProcess, sent: unknown[], flags: { killed: boolean }, release: () => void } {
  const sent: unknown[] = []
  const flags = { killed: false }
  const emitter = new EventEmitter()
  const child = emitter as unknown as ChildProcess
  Object.defineProperty(child, 'pid', { value: 510000 + Math.floor(Math.random() * 1000) })
  let open = false
  const wait: Array<() => void> = []
  const release = (): void => {
    open = true
    for (const job of wait.splice(0)) job()
  }
  const after = (job: () => void): void => { if (open) job(); else wait.push(job) }
  const emitExit = (graceful: boolean): void => {
    after(() => {
      setImmediate(() => {
        emitter.emit('message', { type: 'tenant-tree-exit', ok: true, code: graceful ? 0 : 1, graceful })
        emitter.emit('exit', graceful ? 0 : 1, null)
      })
    })
  }
  child.kill = () => {
    flags.killed = true
    if (kind === 'posix-graceful') emitExit(true)
    if (kind === 'posix-forced') emitExit(false)
    return true
  }
  child.send = (message: unknown) => {
    sent.push(message)
    if (kind === 'graceful') emitExit(true)
    if (kind === 'forced') emitExit(false)
    return true
  }
  return { child, sent, flags, release }
}

function currentKind(platform: NodeJS.Platform): Reply {
  return platform === 'win32' ? 'graceful' : 'posix-graceful'
}

/** The next spawn, matching Supervisor.start. The previous exit gate must not apply. */
function adopt(pool: Supervisor, child: ChildProcess): void {
  const backend = pool['backends'].get('nils')
  if (backend === undefined) throw new Error('missing backend')
  backend.generation = (backend.generation ?? 0) + 1
  backend.child = child
  backend.ready = true
}

async function pause(ms: number): Promise<void> {
  await new Promise<void>(resolve => { setTimeout(resolve, ms) })
}

describe('exit proof is per spawn', () => {
  async function settledDelete(platform: NodeJS.Platform, run: (pool: Supervisor, config: GatewayConfig, home: string) => Promise<void>): Promise<void> {
    const root = rootDir()
    const config = deployment(root, join(root, 'missing.cjs'))
    setSupervisorPlatformForTests(platform)
    const pool = new Supervisor(config)
    pools.push(pool)
    const home = join(config.tenantRoot, 'nils')
    await run(pool, config, home)
  }

  for (const platform of ['win32', 'linux'] as const) {
    it(`restart then delete waits for the new ${platform} process`, async () => {
      await settledDelete(platform, async (pool, config, home) => {
        const first = heldRunner(currentKind(platform))
        plant(pool, first.child)
        expect(pool.stopTenant('nils', 'restarted')).toBe(true)
        first.release()
        await pause(30)
        const previous = pool['exitGates'].get('nils')
        expect(previous?.generation).toBe(1)
        expect(await previous?.promise).toBe(true)
        const second = heldRunner(currentKind(platform))
        adopt(pool, second.child)
        let homeAtExit = false
        second.child.on('exit', () => { homeAtExit = existsSync(join(home, 'report.json')) })
        let settled = false
        const removed = adminDelete(config, pool).then(result => { settled = true; return result })
        await pause(40)
        expect(settled).toBe(false)
        expect(existsSync(join(home, 'report.json'))).toBe(true)
        second.release()
        const result = await removed
        expect(homeAtExit).toBe(true)
        expect(result.json().ok).toBe(true)
        expect(existsSync(home)).toBe(false)
        expect(pool['backends'].get('nils')?.generation).toBe(2)
      })
    })

    it(`stop, restart, then delete on ${platform} ignores the stopped generation`, async () => {
      await settledDelete(platform, async (pool, config, home) => {
        const first = heldRunner(currentKind(platform))
        plant(pool, first.child)
        pool.stopTenant('nils', 'stopped')
        first.release()
        expect(await pool['exitGates'].get('nils')?.promise).toBe(true)
        const second = heldRunner(currentKind(platform))
        adopt(pool, second.child)
        let homeAtExit = false
        second.child.on('exit', () => { homeAtExit = existsSync(join(home, 'report.json')) })
        let settled = false
        const removed = adminDelete(config, pool).then(result => { settled = true; return result })
        await pause(40)
        expect(settled).toBe(false)
        second.release()
        expect((await removed).json().ok).toBe(true)
        expect(homeAtExit).toBe(true)
        expect(existsSync(home)).toBe(false)
      })
    })

    it(`a repeated ${platform} stop does not reuse or skip the current wait`, async () => {
      await settledDelete(platform, async (pool, config, home) => {
        const runner = heldRunner(currentKind(platform))
        plant(pool, runner.child)
        expect(pool.stopTenant('nils', 'stopped')).toBe(true)
        expect(pool.stopTenant('nils', 'stopped again')).toBe(false)
        let homeAtExit = false
        runner.child.on('exit', () => { homeAtExit = existsSync(join(home, 'report.json')) })
        let settled = false
        const removed = adminDelete(config, pool).then(result => { settled = true; return result })
        await pause(40)
        expect(settled).toBe(false)
        expect(existsSync(join(home, 'report.json'))).toBe(true)
        runner.release()
        expect((await removed).json().ok).toBe(true)
        expect(homeAtExit).toBe(true)
        expect(existsSync(home)).toBe(false)
      })
    })

    it(`overlaps ${platform} stop and delete and still waits for this spawn`, async () => {
      await settledDelete(platform, async (pool, config, home) => {
        const runner = heldRunner(currentKind(platform))
        plant(pool, runner.child)
        let homeAtExit = false
        runner.child.on('exit', () => { homeAtExit = existsSync(join(home, 'report.json')) })
        const stopping = Promise.resolve().then(() => pool.stopTenant('nils', 'stopped'))
        let settled = false
        const removed = adminDelete(config, pool).then(result => { settled = true; return result })
        await pause(40)
        expect(settled).toBe(false)
        expect(existsSync(join(home, 'report.json'))).toBe(true)
        runner.release()
        await stopping
        expect((await removed).json().ok).toBe(true)
        expect(homeAtExit).toBe(true)
        expect(existsSync(home)).toBe(false)
      })
    })

    it(`delete during an in-flight ${platform} restart ignores the previous spawn's success`, async () => {
      await settledDelete(platform, async (pool, config, home) => {
        const first = heldRunner(currentKind(platform))
        plant(pool, first.child)
        expect(pool.stopTenant('nils', 'restarted')).toBe(true)
        const second = heldRunner(currentKind(platform))
        adopt(pool, second.child)
        let homeAtExit = false
        second.child.on('exit', () => { homeAtExit = existsSync(join(home, 'report.json')) })
        let settled = false
        const removed = adminDelete(config, pool).then(result => { settled = true; return result })
        first.release()
        await pause(40)
        expect(settled).toBe(false)
        expect(existsSync(join(home, 'report.json'))).toBe(true)
        second.release()
        expect((await removed).json().ok).toBe(true)
        expect(homeAtExit).toBe(true)
        expect(existsSync(home)).toBe(false)
      })
    })

    it(`keeps the ${platform} home when the current spawn times out after a proved restart`, async () => {
      const root = rootDir()
      const config = deployment(root, join(root, 'missing.cjs'))
      setSupervisorPlatformForTests(platform)
      const pool = new FastExit(config)
      pools.push(pool)
      const home = join(config.tenantRoot, 'nils')
      const first = heldRunner(currentKind(platform))
      plant(pool, first.child)
      pool.stopTenant('nils', 'restarted')
      first.release()
      expect(await pool['exitGates'].get('nils')?.promise).toBe(true)
      const second = heldRunner('silent')
      adopt(pool, second.child)
      const removed = await adminDelete(config, pool)
      expect(removed.json().ok).toBe(false)
      expect((removed.json().warnings as string[]).join('\n')).toMatch(/后端未退出/u)
      expect(existsSync(join(home, 'report.json'))).toBe(true)
      expect(existsSync(join(config.tenantRoot, '.home-delete-failed-nils'))).toBe(true)
      expect(existsSync(join(config.tenantRoot, '.login-deleted-nils'))).toBe(true)
    })
  }

  it('confirms there is no live process only when this supervisor never spawned one', async () => {
    const root = rootDir()
    const config = deployment(root, join(root, 'missing.cjs'))
    const pool = new Supervisor(config)
    pools.push(pool)
    const home = join(config.tenantRoot, 'nils')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'report.json'), 'keep')
    expect(pool['backends'].has('nils')).toBe(false)
    expect(await pool.awaitTenantExit('nils')).toBe(true)
    const removed = await adminDelete(config, pool)
    expect(removed.json().ok).toBe(true)
    expect(existsSync(home)).toBe(false)
    expect(pool['backends'].get('nils')?.generation).toBeUndefined()
  })
})

describe('real runner exit generations', () => {
  async function boot(platform: NodeJS.Platform | undefined, drainMs: string): Promise<{
    marker: string
    config: GatewayConfig
    pool: Supervisor
    home: string
  }> {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    process.env.FAKE_DSH_MARKER = marker
    process.env.FAKE_DSH_MODE = 'graceful'
    process.env.FAKE_DSH_DRAIN_MS = drainMs
    setSupervisorPlatformForTests(platform)
    const config = deployment(root, script)
    const pool = new Supervisor(config)
    pools.push(pool)
    return { marker, config, pool, home: join(config.tenantRoot, 'nils') }
  }

  function pids(marker: string): string[] {
    const text = existsSync(marker) ? readFileSync(marker, 'utf8') : ''
    return [...text.matchAll(/^pid (\d+)$/gm)].map(match => match[1] ?? '')
  }

  it('starts a real backend after recovering a previously confirmed stop', async () => {
    const started = await boot('win32', '40')
    process.env.DSH_GATEWAY_TENANT_GENERATION = 'inherited-value-must-not-win'
    const oldId = beginStopHold(started.config.tenantRoot, 'nils', 12345)
    confirmStopHold(started.config.tenantRoot, 'nils', oldId, 12345)
    const backend = await started.pool.ensureReady('nils')
    expect(backend.ready).toBe(true)
    expect(backend.child?.pid).toBeGreaterThan(0)
    expect(readStopHolds(started.config.tenantRoot)[0]?.id).not.toBe(oldId)
    expect(readFileSync(started.marker, 'utf8')).toContain(`generation ${readStopHolds(started.config.tenantRoot)[0]?.id ?? ''}`)
    expect(readFileSync(started.config.auditFile, 'utf8')).toContain(oldId)
    const closed = new Promise<void>(resolve => backend.child!.once('close', () => { resolve() }))
    started.pool.shutdown()
    await started.pool.awaitShutdown()
    await closed
  }, 15_000)

  it('shares an in-progress handshake after the runner reservation is persisted', async () => {
    const started = await boot(undefined, '40')
    process.env.FAKE_DSH_MODE = 'pending'
    const first = started.pool.ensureReady('nils')
    await markerText(started.marker, /handshake/)
    expect(readStopHolds(started.config.tenantRoot)).toHaveLength(1)
    const second = started.pool.ensureReady('nils')
    writeFileSync(started.marker + '.ready', 'continue')
    const results = await Promise.allSettled([first, second])
    started.pool.shutdown()
    await started.pool.awaitShutdown()
    expect(results.map(row => row.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(pids(started.marker)).toHaveLength(1)
    expect(readStopHolds(started.config.tenantRoot)).toEqual([])
  }, 15000)

  it.runIf(process.platform === 'win32')('drains a detached writer and preserves an independent delivery hold', async () => {
    const started = await boot(undefined, '40')
    process.env.FAKE_DSH_MODE = 'descendant'
    const backend = await started.pool.ensureReady('nils')
    await markerText(started.marker, /pulse/)
    const runner = backend.child!
    const delivery = beginLuopanHold(started.home, 'nils', '{"batchId":"pending"}', runner.pid!, 1)
    const exited = exitCode(runner)
    runner.kill('SIGKILL')
    await exited
    await expect.poll(() => readStopHolds(started.config.tenantRoot)[0]?.jobDrained).toBe(true)
    const text = readFileSync(started.marker, 'utf8')
    await expect(started.pool.ensureReady('nils')).rejects.toThrow()
    expect(hasLuopanHold(started.config.tenantRoot, 'nils')).toBe(true)
    expect(readStopHolds(started.config.tenantRoot)).toHaveLength(1)
    await pause(160)
    expect(readFileSync(started.marker, 'utf8')).toBe(text)
    endLuopanHold(started.home, 'nils', delivery)
    process.env.FAKE_DSH_MODE = 'graceful'
    expect((await started.pool.ensureReady('nils')).ready).toBe(true)
    started.pool.shutdown()
    await started.pool.awaitShutdown()
  }, 15000)

  it.runIf(process.platform === 'win32')('recovers an unresponsive Windows backend without granting graceful deletion', async () => {
    const started = await boot(undefined, '40')
    setRunnerStopWaitForTests(250)
    process.env.FAKE_DSH_MODE = 'hang'
    const backend = await started.pool.ensureReady('nils')
    const old = readStopHolds(started.config.tenantRoot)[0]!
    const closed = new Promise<void>(resolve => backend.child!.once('close', () => resolve()))
    started.pool.stopTenant('nils', 'hung backend')
    expect(await started.pool.awaitTenantExit('nils')).toBe(false)
    process.env.FAKE_DSH_MODE = 'graceful'
    const next = await started.pool.ensureReady('nils')
    await closed
    expect(next.ready).toBe(true)
    expect(readStopHolds(started.config.tenantRoot)[0]?.id).not.toBe(old.id)
    expect(readFileSync(started.config.auditFile, 'utf8')).toContain('Windows Job empty')
    started.pool.shutdown()
    await started.pool.awaitShutdown()
  }, 15000)

  it.runIf(process.platform === 'win32')('recovers a crashed Windows runner only after Job drain, including after restart', async () => {
    const started = await boot(undefined, '40')
    const backend = await started.pool.ensureReady('nils')
    const old = readStopHolds(started.config.tenantRoot)[0]!
    const runner = backend.child!
    const exited = exitCode(runner)
    runner.kill('SIGKILL')
    await exited
    const restarted = new Supervisor(started.config)
    pools.push(restarted)
    await expect.poll(() => {
      const hold = readStopHolds(started.config.tenantRoot)[0]
      return hold?.confirmed ?? [hold, readFileSync(join(started.home, 'gateway-backend.log'), 'utf8').slice(-800)]
    }, { timeout: 4000 }).toBe(true)
    const next = await restarted.ensureReady('nils')
    expect(next.ready).toBe(true)
    expect(readStopHolds(started.config.tenantRoot)[0]?.id).not.toBe(old.id)
    expect(readFileSync(started.config.auditFile, 'utf8')).toContain(old.id)
    restarted.shutdown()
    await restarted.awaitShutdown()
  }, 15000)

  it('quarantines an unexpected real runner exit across supervisors', async () => {
    const started = await boot('win32', '40')
    started.config.maxActiveBackends = 1
    const backend = await started.pool.ensureReady('nils')
    const runner = backend.child!
    const exited = exitCode(runner)
    runner.kill('SIGKILL')
    await exited
    const backendPid = Number(pids(started.marker).at(-1))
    expect(backendPid).toBeGreaterThan(0)
    await expect(started.pool.ensureReady('nils')).rejects.toThrow()
    const restarted = new Supervisor(started.config)
    pools.push(restarted)
    await expect(restarted.ensureReady('nils')).rejects.toThrow('unconfirmed backend stop')
    const next = restarted as unknown as { makeRoom(user: string): Promise<void> }
    await expect(next.makeRoom('other')).rejects.toThrow('busy')
    expect(restarted.unresolvedStops()).toMatchObject([{ user: 'nils' }])
  }, 15_000)

  for (const platform of ['win32', 'linux'] as const) {
    it(`restart then delete on the ${platform === 'win32' ? 'Windows' : process.platform} runner waits out the current dsh`, async () => {
      const started = await boot(platform === 'win32' ? 'win32' : undefined, '400')
      await started.pool.ensureReady('nils')
      const first = pids(started.marker).at(-1)
      expect(started.pool.stopTenant('nils', 'restarted')).toBe(true)
      await markerText(started.marker, new RegExp(`pid ${first ?? ''}\\n[\\s\\S]*\\nexit`))
      await started.pool.ensureReady('nils')
      const second = pids(started.marker).at(-1)
      expect(second).toMatch(/^\d+$/u)
      expect(second).not.toBe(first)
      expect(started.pool['backends'].get('nils')?.generation).toBe(2)
      let settled = false
      const removed = adminDelete(started.config, started.pool).then(result => { settled = true; return result })
      await pause(80)
      expect(settled).toBe(false)
      expect(existsSync(join(started.home, 'gateway-backend.log'))).toBe(true)
      const result = await removed
      expect(result.json().ok).toBe(true)
      expect(existsSync(started.home)).toBe(false)
      const text = readFileSync(started.marker, 'utf8')
      expect(text).toMatch(new RegExp(`pid ${second ?? ''}\\n[\\s\\S]*\\nexit`))
      if (platform === 'win32' || process.platform === 'win32') expect(text).not.toMatch(/^sigterm$/m)
      else expect(text).toMatch(/^sigterm$/m)
    }, 15_000)
  }

  it('keeps the home when the current real runner times out after a restart', async () => {
    const started = await boot('win32', '40')
    await started.pool.ensureReady('nils')
    const first = pids(started.marker).at(-1)
    started.pool.stopTenant('nils', 'restarted')
    await markerText(started.marker, new RegExp(`pid ${first ?? ''}\\n[\\s\\S]*\\nexit`))
    process.env.FAKE_DSH_MODE = 'hang'
    process.env.PATH = installTaskkill(started.config.repoRoot)
    setRunnerStopWaitForTests(200)
    await started.pool.ensureReady('nils')
    writeFileSync(join(started.home, 'report.json'), 'keep')
    const removed = await adminDelete(started.config, started.pool)
    expect(removed.json().ok).toBe(false)
    expect((removed.json().warnings as string[]).join('\n')).toMatch(/后端未退出/u)
    expect(existsSync(join(started.home, 'report.json'))).toBe(true)
    expect(existsSync(join(started.config.tenantRoot, '.home-delete-failed-nils'))).toBe(true)
    expect(existsSync(join(started.config.tenantRoot, '.login-deleted-nils'))).toBe(true)
  }, 15_000)
})

describe('a proved exit can be read again', () => {
  function created(res: Recorder): { ok: boolean, error?: string } {
    const row = (res.json().results as { ok?: boolean, error?: string }[] | undefined)?.[0]
    if (row?.ok === undefined) throw new Error(`missing create result ${res.body}`)
    return { ok: row.ok, ...(row.error === undefined ? {} : { error: row.error }) }
  }

  for (const platform of ['win32', 'linux'] as const) {
    it(`reads the same ${platform} exit proof more than once, and a new spawn has none`, async () => {
      const root = rootDir()
      const config = deployment(root, join(root, 'missing.cjs'))
      setSupervisorPlatformForTests(platform)
      const pool = new Supervisor(config)
      pools.push(pool)
      const first = heldRunner(currentKind(platform))
      plant(pool, first.child)
      expect(pool.stopTenant('nils', 'stopped')).toBe(true)
      first.release()
      expect(await pool.awaitTenantExit('nils')).toBe(true)
      expect(await pool.awaitTenantExit('nils')).toBe(true)
      expect(pool['exitGates'].get('nils')?.generation).toBe(1)
      expect(pool['backends'].get('nils')?.generation).toBe(1)
      const second = heldRunner(currentKind(platform))
      adopt(pool, second.child)
      expect(await pool.awaitTenantExit('nils')).toBe(false)
      expect(pool['backends'].get('nils')?.child).toBe(second.child)
      expect(pool['backends'].has('nils')).toBe(true)
    })

    it(`treats a missing ${platform} proof as not exited without dropping the backend`, async () => {
      const root = rootDir()
      const config = deployment(root, join(root, 'missing.cjs'))
      setSupervisorPlatformForTests(platform)
      const pool = new Supervisor(config)
      pools.push(pool)
      const runner = heldRunner(currentKind(platform))
      plant(pool, runner.child)
      pool.stopTenant('nils', 'stopped')
      runner.release()
      expect(await pool.awaitTenantExit('nils')).toBe(true)
      pool['exitGates'].delete('nils')
      expect(await pool.awaitTenantExit('nils')).toBe(false)
      expect(pool['backends'].has('nils')).toBe(true)
      expect(pool['backends'].get('nils')?.generation).toBe(1)
    })

    it(`deletes and recreates ${platform} again without a new spawn`, async () => {
      const root = rootDir()
      const config = deployment(root, join(root, 'missing.cjs'))
      setSupervisorPlatformForTests(platform)
      const pool = new Supervisor(config)
      pools.push(pool)
      const home = join(config.tenantRoot, 'nils')
      const runner = heldRunner(currentKind(platform))
      plant(pool, runner.child)
      let settled = false
      const removed = adminDelete(config, pool).then(result => { settled = true; return result })
      await new Promise<void>(resolve => { setImmediate(resolve) })
      expect(settled).toBe(false)
      expect(existsSync(join(home, 'report.json'))).toBe(true)
      runner.release()
      expect((await removed).json().ok).toBe(true)
      expect(await pool.awaitTenantExit('nils')).toBe(true)
      expect(await pool.awaitTenantExit('nils')).toBe(true)
      expect(created(await adminCreate(config, pool, 'nils')).ok).toBe(true)
      const again = await adminDelete(config, pool)
      expect(again.json().ok).toBe(true)
      expect(again.json().warnings).toEqual([])
      expect(isDeleting('nils')).toBe(false)
      expect(existsSync(home)).toBe(false)
      expect(existsSync(join(config.tenantRoot, '.home-delete-failed-nils'))).toBe(false)
      expect(pool['backends'].has('nils')).toBe(true)
      expect(created(await adminCreate(config, pool, 'nils')).ok).toBe(true)
      expect(isDeleting('nils')).toBe(false)
    })

    it(`refuses to recreate a ${platform} name whose process never proved it exited`, async () => {
      const root = rootDir()
      const config = deployment(root, join(root, 'missing.cjs'))
      setSupervisorPlatformForTests(platform)
      const pool = new FastExit(config)
      pools.push(pool)
      const home = join(config.tenantRoot, 'nils')
      const runner = heldRunner('silent')
      plant(pool, runner.child)
      const removed = await adminDelete(config, pool)
      expect(removed.json().ok).toBe(false)
      expect(await pool.awaitTenantExit('nils')).toBe(false)
      expect(isDeleting('nils')).toBe(true)
      rmSync(home, { recursive: true, force: true })
      rmSync(join(config.tenantRoot, '.home-delete-failed-nils'), { force: true })
      rmSync(join(config.tenantRoot, '.login-deleted-nils'), { force: true })
      const createdRow = created(await adminCreate(config, pool, 'nils'))
      expect(createdRow).toEqual({ ok: false, error: '租户目录上次删除失败，不能重建同名账号' })
      expect(loadUsers(config.usersFile).has('nils')).toBe(false)
      await expect(pool.ensureReady('nils')).rejects.toThrow(/account deletion in progress/u)
      expect(isDeleting('nils')).toBe(true)
    })
  }
})

describe('delete, recreate, and launch on a real runner', () => {
  function created(res: Recorder): { ok: boolean, error?: string } {
    const row = (res.json().results as { ok?: boolean, error?: string }[] | undefined)?.[0]
    if (row?.ok === undefined) throw new Error(`missing create result ${res.body}`)
    return { ok: row.ok, ...(row.error === undefined ? {} : { error: row.error }) }
  }

  function pidCount(marker: string): number {
    const text = existsSync(marker) ? readFileSync(marker, 'utf8') : ''
    return [...text.matchAll(/^pid /gm)].length
  }

  async function open(platform: 'win32' | 'linux'): Promise<{
    config: GatewayConfig
    secret: Buffer
    pool: Supervisor
    port: number
    marker: string
  }> {
    const root = rootDir()
    const { script, marker } = writeFake(root)
    process.env.FAKE_DSH_MARKER = marker
    process.env.FAKE_DSH_MODE = 'graceful'
    process.env.FAKE_DSH_DRAIN_MS = '30'
    setSupervisorPlatformForTests(platform === 'win32' ? 'win32' : undefined)
    const config = deployment(root, script)
    ;(config as { listenPort: number }).listenPort = 0
    const secret = randomBytes(32)
    const gateway = new Gateway(config, secret)
    gateways.push(gateway)
    const pool = (gateway as unknown as { supervisor: Supervisor }).supervisor
    pools.push(pool)
    await gateway.listen()
    const address = (gateway as unknown as { server: { address(): AddressInfo | string | null } }).server.address()
    if (address === null || typeof address === 'string') throw new Error('gateway is not listening')
    return { config, secret, pool, port: address.port, marker }
  }

  function sessionCookie(config: GatewayConfig, secret: Buffer, name: string): string {
    const principal = loadUsers(config.usersFile).get(name)?.sessionPrincipalId
    return `${GATEWAY_COOKIE}=${mintSession(secret, name, config.sessionMaxAgeMs, principal).value}`
  }

  function prepare(port: number, config: GatewayConfig, secret: Buffer, name: string): Promise<{ status: number, body: string }> {
    const body = '{}'
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/__gw/prepare',
        headers: {
          host: `127.0.0.1:${String(port)}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          cookie: sessionCookie(config, secret, name),
        },
      }, res => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
        res.on('end', () => { resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }) })
      })
      req.once('error', reject)
      req.end(body)
    })
  }

  async function launch(port: number, config: GatewayConfig, secret: Buffer): Promise<void> {
    const started = await prepare(port, config, secret, 'bob')
    expect(started.status).toBe(200)
    expect(JSON.parse(started.body)).toEqual({ ready: true })
    expect(isDeleting('bob')).toBe(false)
  }

  for (const platform of ['win32', 'linux'] as const) {
    it(`deletes, recreates, deletes, and HTTP-launches ${platform}`, async () => {
      const live = await open(platform)
      expect(created(await adminCreate(live.config, live.pool, 'bob')).ok).toBe(true)
      await launch(live.port, live.config, live.secret)
      const pids = pidCount(live.marker)
      expect(pids).toBeGreaterThan(0)
      expect((await adminDelete(live.config, live.pool, 'bob')).json().ok).toBe(true)
      await markerText(live.marker, /\nexit/u)
      expect(created(await adminCreate(live.config, live.pool, 'bob')).ok).toBe(true)
      expect(await live.pool.awaitTenantExit('bob')).toBe(true)
      expect(await live.pool.awaitTenantExit('bob')).toBe(true)
      expect(pidCount(live.marker)).toBe(pids)
      const again = await adminDelete(live.config, live.pool, 'bob')
      expect(again.json().ok).toBe(true)
      expect(again.json().warnings).toEqual([])
      expect(isDeleting('bob')).toBe(false)
      expect(existsSync(join(live.config.tenantRoot, '.home-delete-failed-bob'))).toBe(false)
      expect(live.pool['backends'].has('bob')).toBe(true)
      expect(created(await adminCreate(live.config, live.pool, 'bob')).ok).toBe(true)
      await launch(live.port, live.config, live.secret)
    }, 20_000)

    it(`removes a late ${platform} home on the second delete, then launches`, async () => {
      const live = await open(platform)
      expect(created(await adminCreate(live.config, live.pool, 'bob')).ok).toBe(true)
      await launch(live.port, live.config, live.secret)
      expect((await adminDelete(live.config, live.pool, 'bob')).json().ok).toBe(true)
      await markerText(live.marker, /\nexit/u)
      expect(created(await adminCreate(live.config, live.pool, 'bob')).ok).toBe(true)
      const late = join(live.config.tenantRoot, 'bob')
      mkdirSync(late)
      writeFileSync(join(late, 'late.txt'), 'late')
      const removed = await adminDelete(live.config, live.pool, 'bob')
      expect(removed.json().ok).toBe(true)
      expect(removed.json().warnings).toEqual([])
      expect(existsSync(late)).toBe(false)
      expect(isDeleting('bob')).toBe(false)
      expect(existsSync(join(live.config.tenantRoot, '.home-delete-failed-bob'))).toBe(false)
      expect(created(await adminCreate(live.config, live.pool, 'bob')).ok).toBe(true)
      await launch(live.port, live.config, live.secret)
    }, 20_000)
  }
})
