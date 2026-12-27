/**
 * The tenant runner has to outlive dsh. A wrapper that exits on SIGTERM is
 * not proof the tenant is gone, and a directory that appears afterwards is
 * not a legacy home.
 */

import { IncomingMessage, request as httpRequest, ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { handleAdminRequest } from '../src/admin-routes.ts'
import type { GatewayConfig } from '../src/config.ts'
import { handleReportShare, REPORT_SHARES_PATH } from '../src/report-shares.ts'
import { currentShareToken } from '../src/share-token.ts'
import { Supervisor } from '../src/supervisor.ts'
import { resetTenantLifecycleForTests } from '../src/tenant-lifecycle.ts'

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const HOST = 'lan.example:9090'
const roots: string[] = []
const pools: Supervisor[] = []

afterEach(async () => {
  resetTenantLifecycleForTests()
  const closing = pools.splice(0)
  for (const pool of closing) pool.shutdown()
  await Promise.all(closing.map(pool => pool.awaitShutdown()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function deployment(yaml: string, script: string): GatewayConfig {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-runner-'))
  roots.push(root)
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, yaml)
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
    basePort: 41_000,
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

function dshScript(root: string, delayMs: number): string {
  const file = join(root, 'dsh.cjs')
  writeFileSync(file, `'use strict'
const { createServer } = require('node:http')
const { mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
const home = process.env.DSH_HOME
writeFileSync(join(home, 'child.pid'), String(process.pid))
let closing = false
const server = createServer((req, res) => {
  if (closing) {
    res.writeHead(503)
    res.end()
    return
  }
  res.writeHead(200, { 'set-cookie': 'dsh-auth=abc; Path=/' })
  res.end('ok')
})
server.listen(port, '127.0.0.1', () => {
  process.stdout.write('dsh web: http://127.0.0.1:' + port + '/\\n')
})
function drain() {
  closing = true
  setTimeout(() => {
    try {
      mkdirSync(join(home, 'received'), { recursive: true })
      writeFileSync(join(home, 'received', 'report.json'), 'old-report')
    } catch (error) {}
    server.close()
    process.exit(0)
  }, ${String(delayMs)})
}
process.on('SIGTERM', drain)
process.on('message', message => { if (message && message.type === 'dsh-graceful-stop') drain() })
`)
  return file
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

function adminDelete(config: GatewayConfig, supervisor: Supervisor, name: string): Promise<Recorder> {
  const req = new IncomingMessage(new Socket())
  req.method = 'DELETE'
  req.url = `/__gw/admin/api/users/${name}`
  req.headers = { host: HOST, origin: `http://${HOST}` }
  req.push(null)
  const res = new Recorder()
  return handleAdminRequest(req, res, { config, supervisor, user: 'ann' }).then(() => res)
}

function share(token: string): IncomingMessage {
  const socket = new Socket()
  Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' })
  const req = new IncomingMessage(socket)
  req.method = 'POST'
  req.url = REPORT_SHARES_PATH
  req.headers = { authorization: `Bearer ${token}` }
  req.push(Buffer.from(JSON.stringify({
    recipients: ['bob'],
    report: { id: 'report-1', title: 't', payload: { note: 'old-report' } },
  })))
  req.push(null)
  return req
}

function postChild(port: number, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port, method: 'POST', path: '/__share/internal/deliveries',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    }, (res) => {
      res.resume()
      res.once('end', () => { resolve(res.statusCode ?? 0) })
    })
    req.once('error', reject)
    req.end('{"report":"old"}')
  })
}

const PEOPLE = `users:
  - name: ann
    role: admin
  - name: bob
    sessionPrincipalId: ${ADA}
`

describe('tenant runner exit', () => {
  it('does not finish deletion while a slow dsh is still alive, and will not claim the home it leaves behind', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-runner-'))
    roots.push(root)
    const config = deployment(PEOPLE, dshScript(root, 1_500))
    const pool = new Supervisor(config)
    pools.push(pool)
    const home = join(config.tenantRoot, 'bob')
    await pool.ensureReady('bob')
    const token = currentShareToken('bob', ADA)
    if (token === undefined) throw new Error('missing token')
    const pid = Number(readFileSync(join(home, 'child.pid'), 'utf8'))
    const port = pool.running.find(backend => backend.user === 'bob')?.port
    if (port === undefined) throw new Error('missing port')
    const started = Date.now()
    let settled = false
    const deleted = adminDelete(config, pool, 'bob').then(result => { settled = true; return result })
    await new Promise<void>(resolve => { setTimeout(resolve, 400) })
    expect(settled).toBe(false)
    expect(existsSync(home)).toBe(true)
    expect(() => { process.kill(pid, 0) }).not.toThrow()
    const gateway = new Recorder()
    await handleReportShare(share(token), gateway, { config, supervisor: pool })
    expect(gateway.status).toBe(401)
    let childStatus = 0
    const deadline = Date.now() + 1_000
    while (Date.now() < deadline) {
      childStatus = await postChild(port, token)
      if (childStatus === 503) break
      await new Promise<void>(resolve => { setTimeout(resolve, 20) })
    }
    expect(settled).toBe(false)
    expect(childStatus).toBe(503)
    const removed = await deleted
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_200)
    expect(removed.status).toBe(200)
    expect(removed.json().ok).toBe(true)
    expect(existsSync(home)).toBe(false)
    expect(() => { process.kill(pid, 0) }).toThrow()
    await new Promise<void>(resolve => { setTimeout(resolve, 300) })
    expect(existsSync(home)).toBe(false)
    expect(existsSync(join(config.tenantRoot, '.login-deleted-bob'))).toBe(true)

    mkdirSync(join(home, 'received'), { recursive: true })
    const copy = join(home, 'received', 'report.json')
    writeFileSync(copy, 'old-report')
    writeFileSync(config.usersFile, `users:
  - name: ann
    role: admin
  - name: bob
    sessionPrincipalId: ${BOB}
`)
    const restarted = new Supervisor(config)
    pools.push(restarted)
    try {
      await restarted.ensureReady('bob')
      throw new Error('started')
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      expect(message).toMatch(/login was deleted/u)
      expect(message).not.toContain(ADA)
      expect(message).not.toContain(BOB)
    }
    expect(readFileSync(copy, 'utf8')).toBe('old-report')
    const created = new IncomingMessage(new Socket())
    created.method = 'POST'
    created.url = '/__gw/admin/api/users'
    created.headers = { host: HOST, origin: `http://${HOST}` }
    created.push(Buffer.from(JSON.stringify({ users: [{ name: 'bob' }] })))
    created.push(null)
    const refused = new Recorder()
    await handleAdminRequest(created, refused, { config, supervisor: restarted, user: 'ann' })
    expect((refused.json().results as Array<{ ok: boolean }>)[0]?.ok).toBe(false)
    expect(readFileSync(copy, 'utf8')).toBe('old-report')
  }, 10_000)

  it('still starts a legacy home that was never deleted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-runner-'))
    roots.push(root)
    const config = deployment(`users:
  - name: bob
    sessionPrincipalId: ${ADA}
`, dshScript(root, 0))
    const home = join(config.tenantRoot, 'bob')
    const copy = join(home, 'report.json')
    mkdirSync(home, { recursive: true })
    writeFileSync(copy, 'kept')
    const pool = new Supervisor(config)
    pools.push(pool)
    const ready = await pool.ensureReady('bob')
    expect(ready.ready).toBe(true)
    expect(readFileSync(join(home, '.gateway-home-owner'), 'utf8').trim()).toBe(ADA)
    expect(readFileSync(copy, 'utf8')).toBe('kept')
    expect(existsSync(join(config.tenantRoot, '.login-deleted-bob'))).toBe(false)
  })
})
