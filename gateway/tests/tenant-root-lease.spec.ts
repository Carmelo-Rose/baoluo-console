import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { Gateway } from '../src/server.ts'
import { acquireTenantRoot } from '../src/tenant-root-lease.ts'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { beginLuopanHold, hasLuopanHold } from '../src/luopan-holds.ts'
import { postToBackend } from '../src/luopan-deliveries.ts'
import type { TenantBackend } from '../src/supervisor.ts'
import yaml from 'js-yaml'

it('allows only one Gateway process to own the same tenant root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-root-lock-'))
  const module = pathToFileURL(resolve('src/server.ts')).href
  const script = `import { Gateway } from ${JSON.stringify(module)}; const root=process.argv[1]; let gateway; try { gateway=new Gateway({tenantRoot:root,idleTimeoutMs:0},Buffer.alloc(32)); process.send({ok:true}); process.on('message',async()=>{gateway.close();await gateway.awaitShutdown();process.exit(0)}); } catch(error) { process.send({ok:false,error:String(error)},()=>process.exit(0)) }`
  const start = (): ChildProcess => spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, join(root, 'tenants')], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true })
  const message = (child: ChildProcess): Promise<{ ok: boolean, error?: string }> => new Promise((resolveMessage, reject) => {
    child.once('message', value => resolveMessage(value as { ok: boolean, error?: string }))
    child.once('error', reject)
  })
  const first = start()
  try {
    expect((await message(first)).ok).toBe(true)
    const second = start()
    const rejected = await message(second)
    expect(rejected.ok).toBe(false)
    expect(rejected.error).toMatch(/EEXIST/)
    const exited = new Promise<void>(resolveExit => first.once('exit', () => resolveExit()))
    first.send('stop')
    await exited
    const third = start()
    try {
      expect((await message(third)).ok).toBe(true)
      const thirdExit = new Promise<void>(resolveExit => third.once('exit', () => resolveExit()))
      third.send('stop'); await thirdExit
    } finally { if (third.exitCode === null) third.kill() }
  } finally { if (first.exitCode === null) first.kill() }
}, 15_000)

it('refuses a second owner before touching its video job database', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-video-'))
  const tenantRoot = join(root, 'tenants')
  const first = new Gateway({ tenantRoot, idleTimeoutMs: 0 } as GatewayConfig, Buffer.alloc(32))
  const file = join(root, 'gateway.yaml')
  writeFileSync(file, 'videoRemake:\n  submitterRoles: [video]\n  operators: [operator]\n  stateDir: private\n  deliveryDir: shared\n  notificationTokenFile: notify.token\n')
  const candidate = loadGatewayConfig(file)
  candidate.tenantRoot = tenantRoot
  try {
    expect(existsSync(join(candidate.videoRemake!.stateDir, 'jobs.sqlite'))).toBe(false)
    expect(() => new Gateway(candidate, Buffer.alloc(32))).toThrow()
    expect(existsSync(join(candidate.videoRemake!.stateDir, 'jobs.sqlite'))).toBe(false)
  } finally { first.close(); await first.awaitShutdown() }
})

it('releases its own root lease when later initialization fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-init-'))
  const config = { tenantRoot: join(root, 'tenants'), idleTimeoutMs: 0, internalAdmin: { credentialFile: join(root, 'missing'), port: 0 } } as GatewayConfig
  expect(() => new Gateway(config, Buffer.alloc(32))).toThrow()
  const gateway = new Gateway({ tenantRoot: config.tenantRoot, idleTimeoutMs: 0 } as GatewayConfig, Buffer.alloc(32))
  try { expect(gateway).toBeDefined() } finally { gateway.close(); await gateway.awaitShutdown() }
})

it('keeps using the leased root when its input junction is retargeted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-alias-'))
  const a = join(root, 'a'), b = join(root, 'b'), alias = join(root, 'alias')
  mkdirSync(a); mkdirSync(b); symlinkSync(a, alias, 'junction')
  const config = { tenantRoot: alias, idleTimeoutMs: 0 } as GatewayConfig
  const gateway = new Gateway(config, Buffer.alloc(32))
  try {
    renameSync(alias, join(root, 'old-alias')); symlinkSync(b, alias, 'junction')
    const supervisor = gateway['supervisor'] as unknown as { createRecord(user: string): TenantBackend, assertRootIdentity(): void }
    supervisor.assertRootIdentity()
    const record = supervisor.createRecord('bob')
    expect(record.home.toLowerCase()).toBe(join(realpathSync(a), 'bob').toLowerCase())
    beginLuopanHold(record.home, 'bob', '{"batchId":"b"}', 123, 1)
    expect(hasLuopanHold(a, 'bob')).toBe(true)
    expect(hasLuopanHold(b, 'bob')).toBe(false)
    expect(existsSync(join(b, '.gateway-owner.lock'))).toBe(false)
    const second = new Gateway({ ...config, tenantRoot: b }, Buffer.alloc(32))
    try {
      const next = second['supervisor'] as unknown as { createRecord(user: string): TenantBackend }
      expect(next.createRecord('bob').home.toLowerCase()).toBe(join(realpathSync(b), 'bob').toLowerCase())
      expect(next.createRecord('bob').home.toLowerCase()).not.toBe(record.home.toLowerCase())
    } finally { second.close(); await second.awaitShutdown() }
  } finally { gateway.close(); await gateway.awaitShutdown() }
})

it('refuses further work when the leased root directory is replaced', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-replaced-'))
  const original = join(root, 'tenants'), moved = join(root, 'original'), replacement = join(root, 'replacement')
  const config = { tenantRoot: original, idleTimeoutMs: 0 } as GatewayConfig
  const gateway = new Gateway(config, Buffer.alloc(32))
  try {
    renameSync(original, moved); mkdirSync(original)
    expect(() => gateway['supervisor'].assertRootIdentity()).toThrow()
    await expect(gateway['supervisor'].ensureReady('bob')).rejects.toThrow()
    expect(existsSync(join(original, '.gateway-owner.lock'))).toBe(false)
  } finally {
    renameSync(original, replacement); renameSync(moved, original)
    gateway.close(); await gateway.awaitShutdown()
  }
})

it('does not update a delivery record when the root changes before its response', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-response-'))
  const original = join(root, 'tenants'), moved = join(root, 'original'), replacement = join(root, 'replacement')
  const gateway = new Gateway({ tenantRoot: original, idleTimeoutMs: 0 } as GatewayConfig, Buffer.alloc(32))
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let rootMoved = false
  const server = createHttpServer(async (req, res) => { req.resume(); entered.resolve(); await release.promise; res.end('{"reportId":"r","sessionId":"s"}') })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const child = Object.assign(new EventEmitter(), { pid: undefined, kill: () => true }) as ChildProcess
  const backend: TenantBackend = { user: 'bob', home: join(realpathSync(original), 'bob'), port: (server.address() as AddressInfo).port, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true, child }
  try {
    const pending = postToBackend(backend, 'token', '{"batchId":"b"}', 150000, () => gateway['supervisor'].assertRootIdentity())
    await entered.promise
    const record = join(root, '.tenants-luopan-unconfirmed', 'bob.json')
    const before = readFileSync(record, 'utf8')
    renameSync(original, moved); rootMoved = true; mkdirSync(original)
    release.resolve()
    await expect(pending).rejects.toThrow()
    expect(readFileSync(record, 'utf8')).toBe(before)
    expect(existsSync(join(original, '.gateway-owner.lock'))).toBe(false)
  } finally {
    release.resolve()
    if (rootMoved) { if (existsSync(original)) renameSync(original, replacement); renameSync(moved, original) }
    gateway.close(); await gateway.awaitShutdown()
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
  }
})

it('does not clear an owner lock that was replaced by another record', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-lock-replaced-'))
  const release = acquireTenantRoot(root)
  const path = join(root, '.gateway-owner.lock')
  renameSync(path, join(root, '.gateway-owner.original'))
  writeFileSync(path, '{"id":"other-owner"}')
  expect(() => release()).toThrow()
  expect(readFileSync(path, 'utf8')).toBe('{"id":"other-owner"}')
})

it('rejects a competing CLI before it can recreate a shared secret', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-cli-owner-'))
  const data = join(root, 'data'), conf = join(data, 'config'), state = join(data, 'state'), repo = join(root, 'repo')
  for (const path of [conf, state]) mkdirSync(path, { recursive: true })
  const catalog = yaml.load(readFileSync(resolve('features.yaml'), 'utf8')) as { features: { rows: string[] }[] }
  const rows = [...new Set(catalog.features.flatMap(feature => feature.rows))]
  for (const name of ['dsh-base', 'dsh-web-app']) {
    const path = join(repo, 'node_modules', '@deepseek-ai', name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'cordis.patch.yml'), rows.map(id => `- id: ${id}\n  name: fixture\n`).join(''))
  }
  const port = async (): Promise<number> => {
    const server = createServer(); await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
    const value = (server.address() as { port: number }).port
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    return value
  }
  const publicPort = await port(), adminPort = await port()
  const key = join(conf, 'admin.key'); writeFileSync(key, 'fixture-key-with-at-least-thirty-two-characters')
  writeFileSync(join(conf, 'users.yaml'), 'users: []\n')
  const q = (path: string): string => JSON.stringify(path.replaceAll('\\', '/'))
  writeFileSync(join(conf, 'gateway.config.yaml'), `listen:\n  host: 127.0.0.1\n  port: ${publicPort}\ntenants:\n  root: ${q(join(data, 'tenants'))}\nharness:\n  repoRoot: ${q(repo)}\ninternalAdmin:\n  port: ${adminPort}\n  credentialFile: ${q(key)}\n`)
  const start = (): ChildProcess => spawn(process.execPath, [resolve('dist/bin.js'), 'serve'], { env: { ...process.env, DSH_GATEWAY_DATA: data }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const first = start()
  let output = ''
  first.stdout!.on('data', chunk => { output += String(chunk) })
  first.stderr!.on('data', chunk => { output += String(chunk) })
  try {
    const deadline = Date.now() + 8000
    while (!output.includes('gateway: listening on') && first.exitCode === null && Date.now() < deadline) await new Promise(resolveWait => setTimeout(resolveWait, 20))
    expect(output).toContain('gateway: listening on')
    const secret = join(conf, '.secret'), saved = join(conf, '.secret.held')
    renameSync(secret, saved)
    const second = start()
    let error = ''; second.stderr!.on('data', chunk => { error += String(chunk) })
    const status = await new Promise<number | null>(resolveExit => second.once('exit', code => resolveExit(code)))
    expect(status).not.toBe(0)
    expect(error).toMatch(/EEXIST/)
    expect(existsSync(secret)).toBe(false)
    expect(readFileSync(saved).byteLength).toBeGreaterThan(0)
  } finally {
    const exit = new Promise<void>(resolveExit => first.exitCode === null ? first.once('exit', () => resolveExit()) : resolveExit())
    if (first.exitCode === null) first.kill('SIGKILL')
    await exit
  }
}, 15_000)

it('recovers a verified Windows owner after an unclean exit and retains non-Windows locks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-root-crash-'))
  const tenantRoot = join(root, 'tenants')
  const module = pathToFileURL(resolve('src/server.ts')).href
  const script = `import { Gateway } from ${JSON.stringify(module)}; const root=process.argv[1]; try { const g=new Gateway({tenantRoot:root,idleTimeoutMs:0},Buffer.alloc(32)); process.send({ok:true}); process.on('message',async()=>{g.close();await g.awaitShutdown();process.exit(0)}); } catch(error) { process.send({ok:false,error:String(error)},()=>process.exit(0)) }`
  const start = (): ChildProcess => spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, tenantRoot], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true })
  const message = (child: ChildProcess): Promise<{ ok: boolean }> => new Promise(resolveMessage => child.once('message', value => resolveMessage(value as { ok: boolean })))
  const first = start()
  try {
    expect((await message(first)).ok).toBe(true)
    const exited = new Promise<void>(resolveExit => first.once('exit', () => resolveExit()))
    first.kill('SIGKILL'); await exited
    if (process.platform !== 'win32') {
      const blocked = start()
      expect((await message(blocked)).ok).toBe(false)
      renameSync(join(tenantRoot, '.gateway-owner.lock'), join(tenantRoot, '.gateway-owner.verified-archive'))
    }
    const restarted = start()
    try {
      expect((await message(restarted)).ok).toBe(true)
      if (process.platform === 'win32') {
        expect(readdirSync(tenantRoot).filter(name => name.endsWith('.archived'))).toHaveLength(1)
      }
      const stopped = new Promise<void>(resolveExit => restarted.once('exit', () => resolveExit()))
      restarted.send('stop'); await stopped
    } finally { if (restarted.exitCode === null) restarted.kill() }
  } finally { if (first.exitCode === null) first.kill() }
}, 15_000)


it.runIf(process.platform === 'win32')('retains legacy and corrupt Windows owner records', () => {
  for (const contents of ['{"id":"legacy","pid":123}', '{broken', '{"version":2,"pid":0}']) {
    const root = mkdtempSync(join(tmpdir(), 'gateway-owner-legacy-'))
    const lock = join(root, '.gateway-owner.lock')
    writeFileSync(lock, contents)
    expect(() => acquireTenantRoot(root)).toThrow(/EEXIST/)
    expect(readFileSync(lock, 'utf8')).toBe(contents)
    expect(readdirSync(root).filter(name => name.endsWith('.archived'))).toEqual([])
  }
})
