/**
 * Workbench share picker: the directory, the launch environment, and the
 * loopback report-share route. Tokens are generated in the test and are not
 * asserted as literals.
 */

import { createServer, IncomingMessage, request as httpRequest, type Server, ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Socket, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { handleReportShare, REPORT_SHARES_PATH } from '../src/report-shares.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'
import { authenticateShareToken, issueShareToken, revokeShareToken } from '../src/share-token.ts'
import { launchSignature, Supervisor, tenantLaunch, type TenantBackend } from '../src/supervisor.ts'

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const OTTO_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const OTTO_B = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'

const roots: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function deployment(yaml: string): GatewayConfig {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-share-'))
  roots.push(root)
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, yaml)
  return {
    usersFile,
    tenantRoot: join(root, 'tenants'),
    consoleSettingsFile: join(root, 'console-settings.yaml'),
    listenHost: '127.0.0.1',
    listenPort: 9090,
    sessionMaxAgeMs: 86_400_000,
    defaultRole: 'member',
    adminRoles: ['admin'],
  } as GatewayConfig
}

class Recorder extends ServerResponse {
  status = 0
  body = ''

  constructor() {
    super(new IncomingMessage(new Socket()))
  }

  override writeHead(status: number): this {
    this.status = status
    return this
  }

  override end(chunk?: unknown): this {
    if (typeof chunk === 'string') this.body += chunk
    else if (Buffer.isBuffer(chunk)) this.body += chunk.toString('utf8')
    return this
  }
}

function incoming(method: string, raw: string, headers: Record<string, string>, remote = '127.0.0.1'): IncomingMessage {
  const socket = new Socket()
  Object.defineProperty(socket, 'remoteAddress', { value: remote })
  const req = new IncomingMessage(socket)
  req.method = method
  req.url = REPORT_SHARES_PATH
  req.headers = headers
  if (raw !== '') req.push(Buffer.from(raw))
  req.push(null)
  req.complete = true
  return req
}

function pool(config: GatewayConfig, backend: TenantBackend): { supervisor: Supervisor, seen: string[] } {
  const seen: string[] = []
  const supervisor = new class extends Supervisor {
    override async ensureReady(user: string): Promise<TenantBackend> {
      seen.push(user)
      return backend
    }
  }(config)
  return { supervisor, seen }
}

async function fakeBackend(): Promise<{ backend: TenantBackend, captured: { path?: string, authorization?: string | string[], cookie?: string, body: string } }> {
  const captured: { path?: string, authorization?: string | string[], cookie?: string, body: string } = { body: '' }
  const server = createServer((req, res) => {
    captured.path = req.url
    captured.authorization = req.headers.authorization
    captured.cookie = req.headers.cookie
    req.on('data', (chunk: Buffer) => { captured.body += chunk.toString('utf8') })
    req.once('end', () => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end('{}')
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  const backend: TenantBackend = {
    user: 'nils',
    home: '',
    port: (server.address() as AddressInfo).port,
    cookies: new Map([['dsh-auth-nils', 'recipient-session']]),
    activeSockets: 0,
    lastActivity: 0,
    ready: true,
  }
  return { backend, captured }
}

const PEOPLE = `users:
  - name: mina
    displayName: "Mina"
  - name: nils
    displayName: "Nils"
`

function shareBody(recipients: string[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ...extra,
    recipients,
    report: {
      id: 'report-id-9f3a',
      title: 'title-should-not-be-logged',
      payload: { secret: 'payload-should-not-be-logged' },
    },
  })
}

function postReport(port: number, token: string, body: string): Promise<{ status: number, headers: IncomingMessage['headers'], body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: REPORT_SHARES_PATH,
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function stop(gateway: Gateway): Promise<void> {
  gateway['supervisor'].shutdown()
  gateway['server'].closeAllConnections()
  await new Promise<void>(resolve => { gateway['server'].close(() => { resolve() }) })
}

describe('GET /__gw/directory', () => {
  it('returns only name and displayName for every gateway user, and 401 when signed out', async () => {
    const config = deployment(`users:
  - name: cara
  - name: ada
    displayName: "王小明"
    role: member
    password: scrypt$should-not-leak
    sessionPrincipalId: ${ADA}
  - name: bob
    role: admin
    sessionPrincipalId: ${BOB}
`)
    config.listenPort = 0
    const secret = Buffer.alloc(32, 4)
    const gateway = new Gateway(config, secret)
    try {
      await gateway.listen()
      const port = (gateway['server'].address() as AddressInfo).port
      const url = `http://127.0.0.1:${String(port)}/__gw/directory`
      const anonymous = await fetch(url, { redirect: 'manual' })
      expect(anonymous.status).toBe(401)
      expect(anonymous.headers.get('cache-control')).toBe('no-store')
      expect(await anonymous.text()).not.toContain('王小明')

      const spoofed = await fetch(url, { redirect: 'manual', headers: { 'x-forwarded-user': 'ada' } })
      expect(spoofed.status).toBe(401)

      const cookie = mintSession(secret, 'ada', config.sessionMaxAgeMs, ADA)
      const listed = await fetch(url, {
        redirect: 'manual',
        headers: { cookie: `${GATEWAY_COOKIE}=${cookie.value}` },
      })
      expect(listed.status).toBe(200)
      expect(listed.headers.get('cache-control')).toBe('no-store')
      expect(await listed.json()).toEqual({
        users: [
          { name: 'ada', displayName: '王小明' },
          { name: 'bob', displayName: '' },
          { name: 'cara', displayName: '' },
        ],
      })

      writeFileSync(config.usersFile, `users:
  - name: cara
  - name: ada
    displayName: "王小明"
    sessionPrincipalId: ${ADA}
`)
      const afterDelete = await fetch(url, {
        redirect: 'manual',
        headers: { cookie: `${GATEWAY_COOKIE}=${cookie.value}` },
      })
      expect(afterDelete.status).toBe(200)
      expect(await afterDelete.json()).toEqual({
        users: [
          { name: 'ada', displayName: '王小明' },
          { name: 'cara', displayName: '' },
        ],
      })
      expect(gateway['supervisor'].running).toEqual([])
    } finally {
      await stop(gateway)
    }
  })
})

describe('tenant launch share environment', () => {
  const record = { user: 'envuser', home: '/tenants/envuser', port: 3123 }
  const managed = {
    workspacesRoot: '/tenants/envuser/workspaces',
    scratchRoot: '/tenants/envuser/scratch',
    retiredRoot: '/tenants/envuser/retired-workspaces',
  }
  const composition = { rolePatches: [] as const, isAdmin: false }

  it('sets the three gateway variables and replaces inherited ones', () => {
    const keys = ['DSH_GATEWAY_USER', 'DSH_GATEWAY_SHARE_TOKEN', 'DSH_GATEWAY_INTERNAL_URL'] as const
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
    process.env.DSH_GATEWAY_USER = 'inherited-user'
    process.env.DSH_GATEWAY_SHARE_TOKEN = 'inherited-token'
    process.env.DSH_GATEWAY_INTERNAL_URL = 'http://inherited.invalid'
    try {
      const config = {
        repoRoot: '/repo',
        patches: ['/patches/tenant.cordis.patch.yml'],
        consoleSettingsFile: '/state/settings.yaml',
        tempRoot: '',
        listenPort: 9090,
        tenantRoot: '/tenants',
      } as GatewayConfig
      const launched = tenantLaunch(config, record, managed, composition)
      expect(launched.env.DSH_GATEWAY_USER).toBe('envuser')
      expect(launched.env.DSH_GATEWAY_INTERNAL_URL).toBe('http://127.0.0.1:9090')
      const token = launched.env.DSH_GATEWAY_SHARE_TOKEN ?? ''
      expect(token === 'inherited-token').toBe(false)
      expect(Buffer.from(token, 'base64url').byteLength >= 32).toBe(true)

      const other = randomBytes(32).toString('base64url')
      const replaced = tenantLaunch(config, record, managed, composition, other)
      expect(replaced.env.DSH_GATEWAY_SHARE_TOKEN === other).toBe(true)
      expect(replaced.env.DSH_GATEWAY_USER).toBe('envuser')
      expect(launchSignature(launched.args, launched.env)).toBe(launchSignature(replaced.args, replaced.env))
    } finally {
      for (const key of keys) {
        const value = saved[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

describe('POST /__gw/internal/report-shares', () => {
  it('returns 401 without a usable token and 404 off loopback', async () => {
    const config = deployment(PEOPLE)
    const token = issueShareToken('mina', undefined)
    const { backend } = await fakeBackend()
    const { supervisor, seen } = pool(config, backend)
    const send = async (headers: Record<string, string>, remote = '127.0.0.1'): Promise<number> => {
      const res = new Recorder()
      await handleReportShare(incoming('POST', shareBody(['nils']), headers, remote), res, { config, supervisor })
      return res.status
    }
    expect(await send({})).toBe(401)
    expect(await send({ authorization: 'Bearer not-the-token' })).toBe(401)
    expect(await send({ authorization: `Basic ${token}` })).toBe(401)
    expect(await send({ authorization: `Bearer ${token}`, cookie: 'dsh-gw=browser' }, '203.0.113.10')).toBe(404)
    expect(seen).toEqual([])
    expect(authenticateShareToken(token, config.usersFile)?.name).toBe('mina')
  })

  it('takes the sender from the token and delivers with the recipient bearer', async () => {
    const config = deployment(PEOPLE)
    const token = issueShareToken('mina', undefined)
    const recipientToken = issueShareToken('nils', undefined)
    const { backend, captured } = await fakeBackend()
    const { supervisor, seen } = pool(config, backend)
    const lines: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => { lines.push(args.map(part => String(part)).join(' ')) }
    const res = new Recorder()
    try {
      await handleReportShare(incoming('POST', JSON.stringify({
        from: { name: 'nils' },
        note: 'not forwarded',
        recipients: ['nils', 'nils'],
        report: {
          id: 'report-id-9f3a',
          title: 'title-should-not-be-logged',
          extra: true,
          payload: { secret: 'payload-should-not-be-logged' },
        },
      }), {
        authorization: `Bearer ${token}`,
        cookie: 'dsh-gw=browser-session; dsh-auth-nils=stolen',
        'x-forwarded-user': 'nils',
      }), res, { config, supervisor })
    } finally {
      console.log = original
    }
    expect(res.status).toBe(200)
    const reply = JSON.parse(res.body) as { results: Array<Record<string, unknown>> }
    expect(Object.keys(reply)).toEqual(['results'])
    expect(reply.results).toEqual([{ name: 'nils', ok: true, error: '' }])
    expect(Object.keys(reply.results[0] ?? {}).sort()).toEqual(['error', 'name', 'ok'])
    expect(seen).toEqual(['nils'])
    expect(captured.path).toBe('/__share/internal/deliveries')
    expect(captured.cookie).toBe('dsh-auth-nils=recipient-session')
    expect(captured.authorization === `Bearer ${recipientToken}`).toBe(true)
    expect(captured.authorization === `Bearer ${token}`).toBe(false)
    const delivered = JSON.parse(captured.body) as { from: Record<string, unknown>, report: Record<string, unknown> }
    expect(Object.keys(delivered).sort()).toEqual(['from', 'report'])
    expect(Object.keys(delivered.from).sort()).toEqual(['displayName', 'name'])
    expect(Object.keys(delivered.report).sort()).toEqual(['id', 'payload', 'title'])
    expect(delivered).toEqual({
      from: { name: 'mina', displayName: 'Mina' },
      report: {
        id: 'report-id-9f3a',
        title: 'title-should-not-be-logged',
        payload: { secret: 'payload-should-not-be-logged' },
      },
    })
    const audit = lines.filter(line => line.includes('report-share'))
    expect(audit.length).toBe(1)
    const line = audit[0] ?? ''
    expect(line.includes('"mina"')).toBe(true)
    expect(line.includes('"nils"')).toBe(true)
    expect(line.includes('report-id-9f3a')).toBe(true)
    expect(line.includes('title-should-not-be-logged')).toBe(false)
    expect(line.includes('payload-should-not-be-logged')).toBe(false)
    expect(line.includes(token)).toBe(false)
    expect(line.includes(recipientToken)).toBe(false)
  })

  it('fails an unknown recipient without failing the others', async () => {
    const config = deployment(PEOPLE)
    const token = issueShareToken('mina', undefined)
    issueShareToken('nils', undefined)
    const { backend } = await fakeBackend()
    const { supervisor, seen } = pool(config, backend)
    const res = new Recorder()
    await handleReportShare(incoming('POST', shareBody(['ghost', 'nils']), {
      authorization: `Bearer ${token}`,
    }), res, { config, supervisor })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({
      results: [
        { name: 'ghost', ok: false, error: 'unknown user' },
        { name: 'nils', ok: true, error: '' },
      ],
    })
    expect(seen).toEqual(['nils'])
  })

  it('rejects a share to the sender', async () => {
    const config = deployment(PEOPLE)
    const token = issueShareToken('mina', undefined)
    issueShareToken('nils', undefined)
    const { backend } = await fakeBackend()
    const { supervisor, seen } = pool(config, backend)
    const res = new Recorder()
    await handleReportShare(incoming('POST', shareBody(['mina', 'nils']), {
      authorization: `Bearer ${token}`,
    }), res, { config, supervisor })
    expect(JSON.parse(res.body)).toEqual({
      results: [
        { name: 'mina', ok: false, error: 'cannot share with yourself' },
        { name: 'nils', ok: true, error: '' },
      ],
    })
    expect(seen).toEqual(['nils'])
  })

  it('does not call a recipient whose launch has no share token', async () => {
    const config = deployment(`users:
  - name: mina
  - name: idle
`)
    const token = issueShareToken('mina', undefined)
    revokeShareToken('idle')
    const { backend, captured } = await fakeBackend()
    const { supervisor, seen } = pool(config, backend)
    const res = new Recorder()
    await handleReportShare(incoming('POST', shareBody(['idle']), {
      authorization: `Bearer ${token}`,
    }), res, { config, supervisor })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({
      results: [{ name: 'idle', ok: false, error: 'backend unavailable' }],
    })
    expect(seen).toEqual(['idle'])
    expect(captured.path).toBeUndefined()
  })

  it('does not deliver into an account whose incarnation changed while starting', async () => {
    const config = deployment(`users:
  - name: mina
    sessionPrincipalId: ${ADA}
  - name: nils
    sessionPrincipalId: ${OTTO_A}
`)
    const token = issueShareToken('mina', ADA)
    issueShareToken('nils', OTTO_A)
    const { backend, captured } = await fakeBackend()
    const seen: string[] = []
    const supervisor = new class extends Supervisor {
      override async ensureReady(user: string): Promise<TenantBackend> {
        seen.push(user)
        writeFileSync(config.usersFile, `users:
  - name: mina
    sessionPrincipalId: ${ADA}
  - name: nils
    sessionPrincipalId: ${OTTO_B}
`)
        issueShareToken(user, OTTO_B)
        return backend
      }
    }(config)
    const res = new Recorder()
    await handleReportShare(incoming('POST', shareBody(['nils']), {
      authorization: `Bearer ${token}`,
    }), res, { config, supervisor })
    expect(JSON.parse(res.body)).toEqual({
      results: [{ name: 'nils', ok: false, error: 'backend unavailable' }],
    })
    expect(seen).toEqual(['nils'])
    expect(captured.path).toBeUndefined()
  })

  it('does not start a recipient deleted before their turn', async () => {
    const config = deployment(`users:
  - name: mina
    sessionPrincipalId: ${ADA}
  - name: nils
    sessionPrincipalId: ${OTTO_A}
  - name: otto
    sessionPrincipalId: ${OTTO_B}
`)
    const token = issueShareToken('mina', ADA)
    issueShareToken('nils', OTTO_A)
    const { backend } = await fakeBackend()
    const seen: string[] = []
    const supervisor = new class extends Supervisor {
      override async ensureReady(user: string): Promise<TenantBackend> {
        seen.push(user)
        writeFileSync(config.usersFile, `users:
  - name: mina
    sessionPrincipalId: ${ADA}
  - name: nils
    sessionPrincipalId: ${OTTO_A}
`)
        return backend
      }
    }(config)
    const res = new Recorder()
    await handleReportShare(incoming('POST', shareBody(['nils', 'otto']), {
      authorization: `Bearer ${token}`,
    }), res, { config, supervisor })
    expect(JSON.parse(res.body)).toEqual({
      results: [
        { name: 'nils', ok: true, error: '' },
        { name: 'otto', ok: false, error: 'unknown user' },
      ],
    })
    expect(seen).toEqual(['nils'])
  })

  it('sends an empty displayName when the sender has none', async () => {
    const config = deployment(`users:
  - name: mina
  - name: nils
`)
    const token = issueShareToken('mina', undefined)
    issueShareToken('nils', undefined)
    const { backend, captured } = await fakeBackend()
    const { supervisor } = pool(config, backend)
    const res = new Recorder()
    await handleReportShare(incoming('POST', shareBody(['nils']), {
      authorization: `Bearer ${token}`,
    }), res, { config, supervisor })
    expect(JSON.parse(captured.body)).toEqual({
      from: { name: 'mina', displayName: '' },
      report: {
        id: 'report-id-9f3a',
        title: 'title-should-not-be-logged',
        payload: { secret: 'payload-should-not-be-logged' },
      },
    })
    expect(res.status).toBe(200)
  })

  it('rejects a body over 2MB', async () => {
    const config = deployment(PEOPLE)
    const token = issueShareToken('mina', undefined)
    const { backend } = await fakeBackend()
    const { supervisor, seen } = pool(config, backend)
    const raw = JSON.stringify({
      recipients: ['nils'],
      report: { id: 'r', title: 't', payload: 'x'.repeat(MAX_OVER) },
    })
    const res = new Recorder()
    await handleReportShare(incoming('POST', raw, { authorization: `Bearer ${token}` }), res, { config, supervisor })
    expect(res.status).toBe(413)
    expect(seen).toEqual([])
  })

  it('rejects the previous token after the account is deleted and created again', async () => {
    const config = deployment(`users:
  - name: otto
    sessionPrincipalId: ${OTTO_A}
  - name: nils
`)
    const previous = issueShareToken('otto', OTTO_A)
    writeFileSync(config.usersFile, `users:
  - name: otto
    sessionPrincipalId: ${OTTO_B}
  - name: nils
`)
    const { backend } = await fakeBackend()
    const { supervisor, seen } = pool(config, backend)
    const stale = new Recorder()
    await handleReportShare(incoming('POST', shareBody(['nils']), {
      authorization: `Bearer ${previous}`,
    }), stale, { config, supervisor })
    expect(stale.status).toBe(401)
    expect(seen).toEqual([])

    const minted = issueShareToken('otto', OTTO_B)
    const fresh = new Recorder()
    await handleReportShare(incoming('POST', shareBody(['otto']), {
      authorization: `Bearer ${minted}`,
    }), fresh, { config, supervisor })
    expect(fresh.status).toBe(200)
    expect(JSON.parse(fresh.body)).toEqual({
      results: [{ name: 'otto', ok: false, error: 'cannot share with yourself' }],
    })
    expect(previous === minted).toBe(false)
  })

  it('rejects a token replaced by a later launch of the same account', async () => {
    const config = deployment(PEOPLE)
    const first = issueShareToken('mina', undefined)
    const second = issueShareToken('mina', undefined)
    const { backend } = await fakeBackend()
    const { supervisor } = pool(config, backend)
    const stale = new Recorder()
    await handleReportShare(incoming('POST', shareBody(['mina']), {
      authorization: `Bearer ${first}`,
    }), stale, { config, supervisor })
    expect(stale.status).toBe(401)
    const current = new Recorder()
    await handleReportShare(incoming('POST', shareBody(['mina']), {
      authorization: `Bearer ${second}`,
    }), current, { config, supervisor })
    expect(current.status).toBe(200)
  })

  it('does not accept a browser cookie on the public listener in place of the bearer token', async () => {
    const config = deployment(`users:
  - name: ada
    sessionPrincipalId: ${ADA}
`)
    config.listenPort = 0
    const secret = Buffer.alloc(32, 6)
    const gateway = new Gateway(config, secret)
    try {
      await gateway.listen()
      const port = (gateway['server'].address() as AddressInfo).port
      const cookie = mintSession(secret, 'ada', config.sessionMaxAgeMs, ADA)
      const response = await fetch(`http://127.0.0.1:${String(port)}${REPORT_SHARES_PATH}`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          cookie: `${GATEWAY_COOKIE}=${cookie.value}`,
        },
        body: shareBody(['ada']),
      })
      expect(response.status).toBe(401)
      expect(response.headers.get('cache-control')).toBe('no-store')
    } finally {
      await stop(gateway)
    }
  })

  it('returns 413 and the JSON body on a real socket when the body exceeds 2MiB', async () => {
    const config = deployment(PEOPLE)
    const token = issueShareToken('mina', undefined)
    issueShareToken('nils', undefined)
    const { backend } = await fakeBackend()
    const { supervisor } = pool(config, backend)
    const server = createServer((req, res) => {
      handleReportShare(req, res, { config, supervisor }).catch(() => {
        if (!res.headersSent) res.destroy()
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (server.address() as AddressInfo).port
    const send = (body: string) => postReport(port, token, body)

    const ok = await send(shareBody(['nils']))
    expect(ok.status).toBe(200)
    expect(JSON.parse(ok.body)).toEqual({ results: [{ name: 'nils', ok: true, error: '' }] })

    const oversized = JSON.stringify({
      recipients: ['nils'],
      report: { id: 'r', title: 't', payload: 'x'.repeat(MAX_OVER) },
    })
    expect(Buffer.byteLength(oversized) > MAX_OVER).toBe(true)
    const tooBig = await send(oversized)
    expect(tooBig.status).toBe(413)
    expect(tooBig.headers.connection).toBe('close')
    expect(JSON.parse(tooBig.body)).toEqual({ error: 'payload too large' })
  })
})

/** Body cap. The JSON wrapper puts a payload of this size over the limit. */
const MAX_OVER = 2 * 1024 * 1024
