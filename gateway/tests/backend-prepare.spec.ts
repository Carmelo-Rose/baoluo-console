/**
 * Cold-start waiting page and POST /__gw/prepare.
 *
 * A document whose backend is not ready must answer immediately. The prepare
 * route is the only thing that starts a backend, and it only starts the
 * session account, sharing one in-flight start across tabs.
 */

import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import type { GatewayConfig } from '../src/config.ts'
import { renderWaitingPage } from '../src/login-page.ts'
import { beginStopHold, endStopHold } from '../src/luopan-holds.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'
import { BackendsBusyError, type TenantBackend } from '../src/supervisor.ts'
import { upsertUser } from '../src/users.ts'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: spawnMock,
}))

const DAY_MS = 24 * 60 * 60 * 1000

/** A backend child that never prints a readiness line unless a test emits one. */
class FakeBackend extends EventEmitter {
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly pid: number | undefined = undefined

  kill(): boolean {
    return true
  }
}

function deployment(root: string, startupTimeoutMs = 30_000): GatewayConfig {
  return {
    listenHost: '127.0.0.1',
    listenPort: 0,
    tenantRoot: join(root, 'tenants'),
    tenantTemplate: '',
    tempRoot: '',
    basePort: 47200,
    portSpan: 32,
    startupTimeoutMs,
    idleTimeoutMs: 0,
    maxActiveBackends: 4,
    repoRoot: root,
    nodeExecutable: process.execPath,
    patches: [],
    rolePatches: {},
    defaultRole: 'member',
    adminRoles: ['admin'],
    sessionMaxAgeMs: 7 * DAY_MS,
    loginLinkTtlMs: DAY_MS,
    loginLinksFile: join(root, 'login-links.json'),
    usersFile: join(root, 'users.yaml'),
    secretFile: join(root, '.secret'),
    consoleOverlayDir: '',
    consoleStateFile: join(root, 'console-state.yaml'),
    consoleSettingsFile: join(root, 'console-settings.yaml'),
    auditFile: join(root, 'audit.jsonl'),
    entitlementCatalogFile: join(root, 'entitlement-catalog.json'),
    featureCatalogFile: join(root, 'features.yaml'),
  }
}

function sessionCookie(secret: Buffer, user = 'jalen', maxAgeMs = 7 * DAY_MS): string {
  return `${GATEWAY_COOKIE}=${mintSession(secret, user, maxAgeMs).value}`
}

async function listen(gateway: Gateway): Promise<string> {
  await gateway.listen()
  const address = gateway['server'].address() as AddressInfo
  return `http://127.0.0.1:${String(address.port)}`
}

async function closeGateway(gateway: Gateway): Promise<void> {
  const closed = new Promise<void>(resolve => { gateway['server'].once('close', () => { resolve() }) })
  gateway.close()
  await Promise.all([closed, gateway.awaitShutdown()])
}

describe('the cold-start waiting page', () => {
  const roots: string[] = []
  const gateways: Gateway[] = []
  const servers: HttpServer[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    spawnMock.mockReset()
    for (const gateway of gateways.splice(0)) await closeGateway(gateway)
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  async function start(startupTimeoutMs?: number): Promise<{ gateway: Gateway; base: string; secret: Buffer }> {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-prepare-'))
    roots.push(root)
    writeFileSync(join(root, 'users.yaml'), 'users:\n  - name: jalen\n')
    const secret = Buffer.alloc(32, 4)
    const gateway = new Gateway(deployment(root, startupTimeoutMs), secret)
    gateways.push(gateway)
    const base = await listen(gateway)
    return { gateway, base, secret }
  }

  it('returns the waiting page immediately for a document, including after login', async () => {
    const { gateway, base, secret } = await start()
    const root = gateway['config'].usersFile
    await upsertUser(root, 'jalen', 'password1')
    const ensure = vi.spyOn(gateway['supervisor'], 'ensureReady')
    const loggedOut = await fetch(`${base}/projects/demo?tab=1`, { redirect: 'manual', headers: { accept: 'text/html' } })
    expect(loggedOut.status).toBe(302)
    expect(loggedOut.headers.get('location')).toBe('/__gw/login')

    const login = await fetch(`${base}/__gw/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'user=jalen&password=password1',
    })
    expect(login.status).toBe(302)
    expect(login.headers.get('location')).toBe('/')
    const cookie = login.headers.get('set-cookie')?.split(';', 1)[0]
    expect(cookie).toContain(`${GATEWAY_COOKIE}=`)

    const page = await fetch(`${base}/projects/demo?tab=1`, { headers: { cookie, accept: 'text/html' } })
    expect(page.status).toBe(200)
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.url).toBe(`${base}/projects/demo?tab=1`)
    const html = await page.text()
    expect(html).toContain('>Baoluo</p>')
    expect(html).toContain('正在准备')
    expect(html).toContain('location.pathname + location.search + location.hash')
    expect(html.match(/<span><\/span>/g)).toHaveLength(3)
    expect(ensure).not.toHaveBeenCalled()

    const again = await fetch(`${base}/projects/demo?tab=1`, { headers: { cookie, accept: 'text/html' } })
    expect(again.status).toBe(200)
    expect(await again.text()).toContain('正在准备')
    expect(ensure).not.toHaveBeenCalled()
  })

  it('matches the shared spinner spec and does not show a percentage', () => {
    const html = renderWaitingPage()
    expect(html).toContain('SpinKit')
    expect(html).toContain('Tobias Ahlin')
    expect(html).toContain('MIT License')
    expect(html).toContain('font-size: 24px')
    expect(html).toContain('font-weight: 600')
    expect(html).toContain('font-family: system-ui, sans-serif')
    expect(html).not.toContain('@font-face')
    expect(html).not.toContain('fonts.googleapis')
    expect(html).toContain('margin-top: 16px')
    expect(html).toContain('width: 10px; height: 10px')
    expect(html).toContain('gap: 6px')
    expect(html).toContain('border-radius: 50%')
    expect(html).toContain('animation: baoluo-three-bounce 1.4s ease-in-out infinite both')
    expect(html).toContain('animation-play-state: running')
    expect(html).toContain('animation-delay: -0.32s')
    expect(html).toContain('animation-delay: -0.16s')
    expect(html).toContain('animation-delay: 0s')
    expect(html).toContain('0%, 80%, 100% { transform: scale(0); }')
    expect(html).toContain('40% { transform: scale(1); }')
    expect(html).toContain('background: #FFFFFF; color: #1F2937')
    expect(html).toContain('background-color: #1F2937')
    expect(html).toContain('background: #111827; color: #E5E7EB')
    expect(html).toContain('background-color: #E5E7EB')
    expect(html).toContain('color-scheme: light')
    expect(html).toContain('color-scheme: dark')
    expect(html).toContain('prefers-color-scheme: dark')
    expect(html).toContain('data-theme="dark"')
    expect(html).toContain("localStorage.getItem('baoluo-theme')")
    expect(html).toContain('prefers-reduced-motion: reduce')
    expect(html).toContain('opacity: 0.6')
    expect(html).toContain('font-size: 14px')
    expect(html).toContain('opacity: 0.75')
    expect(html).not.toContain('百分比')
    expect(html).not.toMatch(/\d+\s*%\s*(完成|加载|进度)/u)
  })

  it('reloads the original address after prepare, and stops on failure, busy, and expiry', async () => {
    const html = renderWaitingPage()
    expect(html).toContain('var target = location.pathname + location.search + location.hash')
    expect(html).toContain('location.reload()')
    const url = 'http://127.0.0.1/projects/demo?tab=1#row'
    async function boot(fetchImpl: () => Promise<Response> | Promise<never>): Promise<{ status: string; detail: string; replaced: string[]; retryHref: string | null; retryHidden: boolean; signInHidden: boolean; actionsHidden: boolean; theme: string | null; spinning: boolean }> {
      const replaced: string[] = []
      const parsed = new JSDOM(html)
      const sources = [...parsed.window.document.querySelectorAll('script')]
        .map(script => (script.textContent ?? '').replace('location.reload()', 'window.__go(target)'))
      const holder = parsed.window.document.createElement('div')
      holder.innerHTML = parsed.window.document.body.innerHTML
      for (const script of holder.querySelectorAll('script')) script.remove()
      const dom = new JSDOM(`<!doctype html><html><body>${holder.innerHTML}</body></html>`, {
        url,
        runScripts: 'dangerously',
        pretendToBeVisual: true,
      })
      const view = dom.window as unknown as Window & { __go?: (next: string) => void }
      view.localStorage.setItem('baoluo-theme', 'dark')
      view.fetch = fetchImpl as typeof dom.window.fetch
      // A same-document location.replace does not reload; the page calls location.reload.
      view.__go = (next: string) => { replaced.push(next) }
      for (const source of sources) {
        const script = view.document.createElement('script')
        script.textContent = source
        view.document.body.appendChild(script)
      }
      await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
      return {
        status: view.document.getElementById('status')?.textContent ?? '',
        detail: view.document.getElementById('detail')?.textContent ?? '',
        replaced,
        retryHref: view.document.getElementById('retry')?.getAttribute('href') ?? null,
        signInHidden: view.document.getElementById('sign-in')?.hidden ?? true,
        retryHidden: view.document.getElementById('retry')?.hidden ?? true,
        actionsHidden: view.document.getElementById('actions')?.hidden ?? true,
        theme: view.document.documentElement.getAttribute('data-theme'),
        spinning: view.document.querySelector('.dots')?.classList.contains('is-stopped') !== true,
      }
    }
    const json = (status: number, body: unknown): Promise<Response> => Promise.resolve(new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }))

    const ready = await boot(() => json(200, { ready: true }))
    expect(ready.replaced).toEqual(['/projects/demo?tab=1#row'])
    expect(ready.retryHref).toBe('/projects/demo?tab=1#row')
    expect(ready.status).toBe('正在准备')
    expect(ready.spinning).toBe(true)
    expect(ready.actionsHidden).toBe(true)
    expect(ready.theme).toBe('dark')

    const expired = await boot(() => json(401, { error: 'expired' }))
    expect(expired.status).toBe('登录过期')
    expect(expired.detail).toContain('重新登录')
    expect(expired.retryHidden).toBe(true)
    expect(expired.signInHidden).toBe(false)
    expect(expired.actionsHidden).toBe(false)
    expect(expired.spinning).toBe(false)
    expect(expired.replaced).toEqual([])

    const busy = await boot(() => json(503, { error: 'busy', message: '当前同时在线的会话已达上限，请稍后重试，或让暂时不用的同事关掉页面。' }))
    expect(busy.status).toBe('繁忙')
    expect(busy.detail).toContain('上限')
    expect(busy.retryHidden).toBe(false)
    expect(busy.spinning).toBe(false)
    expect(busy.replaced).toEqual([])

    const failed = await boot(() => json(502, { error: 'failed', message: 'gateway: backend for jalen exited with code 1 before becoming ready' }))
    expect(failed.status).toBe('失败')
    expect(failed.detail).toContain('exited with code 1')
    expect(failed.retryHidden).toBe(false)
    expect(failed.signInHidden).toBe(true)
    expect(failed.spinning).toBe(false)
    expect(failed.replaced).toEqual([])
  })

  it('proxies a document once the backend is ready, preserving the path and query', async () => {
    const { gateway, base, secret } = await start()
    const backend = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><title>app</title><p>${req.url ?? ''}</p>`)
    })
    servers.push(backend)
    await new Promise<void>((resolve) => { backend.listen(0, '127.0.0.1', () => { resolve() }) })
    const port = (backend.address() as AddressInfo).port
    const record = {
      user: 'jalen',
      home: gateway['config'].tenantRoot,
      port,
      cookies: new Map<string, string>(),
      activeSockets: 0,
      lastActivity: Date.now(),
      ready: true,
    } as TenantBackend
    vi.spyOn(gateway['supervisor'], 'isReady').mockReturnValue(true)
    vi.spyOn(gateway['supervisor'], 'ensureReady').mockResolvedValue(record)
    const response = await fetch(`${base}/projects/demo?tab=1`, {
      headers: { cookie: sessionCookie(secret), accept: 'text/html' },
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('/projects/demo?tab=1')
    expect(response.headers.get('content-type')).toContain('text/html')
  })

  it('still starts the backend for a non-document request', async () => {
    const { gateway, base, secret } = await start()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const ensure = vi.spyOn(gateway['supervisor'], 'ensureReady').mockImplementation(() => gate.then(() => {
      throw new Error('gateway: backend for jalen exited with code 1 before becoming ready')
    }))
    const pending = fetch(`${base}/api/health`, { headers: { cookie: sessionCookie(secret), accept: 'application/json' } })
    await vi.waitFor(() => { expect(ensure).toHaveBeenCalledWith('jalen') })
    release()
    const response = await pending
    expect(response.status).toBe(502)
    expect(await response.text()).not.toContain('正在准备')
  })
})

describe('POST /__gw/prepare', () => {
  const roots: string[] = []
  const gateways: Gateway[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    spawnMock.mockReset()
    for (const gateway of gateways.splice(0)) await closeGateway(gateway)
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  async function start(startupTimeoutMs?: number): Promise<{ gateway: Gateway; base: string; secret: Buffer }> {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-prepare-'))
    roots.push(root)
    writeFileSync(join(root, 'users.yaml'), 'users:\n  - name: jalen\n')
    const secret = Buffer.alloc(32, 5)
    const gateway = new Gateway(deployment(root, startupTimeoutMs), secret)
    gateways.push(gateway)
    return { gateway, base: await listen(gateway), secret }
  }

  it('shares one start across concurrent requests for the same account', async () => {
    const { gateway, base, secret } = await start()
    const supervisor = gateway['supervisor']
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    supervisor['start'] = (record: TenantBackend) => {
      calls += 1
      return gate.then(() => {
        record.ready = true
        record.child = new FakeBackend() as unknown as TenantBackend['child']
        return record
      })
    }
    let entered = 0
    const original = supervisor.ensureReady.bind(supervisor)
    vi.spyOn(supervisor, 'ensureReady').mockImplementation((user: string) => {
      entered += 1
      return original(user)
    })
    const headers = {
      cookie: sessionCookie(secret),
      accept: 'application/json',
      'content-type': 'application/json',
    }
    const first = fetch(`${base}/__gw/prepare`, { method: 'POST', headers, body: '{}' })
    const second = fetch(`${base}/__gw/prepare`, { method: 'POST', headers, body: '{"user":"jalen"}' })
    await vi.waitFor(() => { expect(entered).toBe(2) })
    expect(calls).toBe(1)
    release()
    const [left, right] = await Promise.all([first, second])
    expect(left.status).toBe(200)
    expect(right.status).toBe(200)
    expect(await left.json()).toEqual({ ready: true })
    expect(await right.json()).toEqual({ ready: true })
    expect(calls).toBe(1)
    expect(supervisor.isReady('jalen')).toBe(true)
  })

  it('shares the pending runner only while its reservation matches the starting generation', async () => {
    const { gateway } = await start()
    const supervisor = gateway['supervisor']
    const root = gateway['config'].tenantRoot
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let holdId: string | undefined
    supervisor['start'] = async record => {
      record.child = Object.assign(new FakeBackend(), { pid: 12345 }) as unknown as TenantBackend['child']
      holdId = beginStopHold(root, record.user, 12345)
      supervisor['stopIds'].set(record.user, holdId)
      entered.resolve()
      await release.promise
      record.ready = true
      return record
    }
    try {
      const first = supervisor.ensureReady('jalen')
      await entered.promise
      supervisor['stopIds'].delete('jalen')
      await expect(supervisor.ensureReady('jalen')).rejects.toThrow(/unconfirmed backend stop/u)
      supervisor['stopIds'].set('jalen', holdId!)
      const second = supervisor.ensureReady('jalen')
      await new Promise<void>(resolve => setImmediate(resolve))
      release.resolve()
      expect(await second).toBe(await first)
    } finally {
      release.resolve()
      const record = supervisor['backends'].get('jalen')
      if (record !== undefined) delete record.child
      if (holdId !== undefined) endStopHold(root, 'jalen', holdId)
    }
  })

  it('refuses to start or query another account', async () => {
    const { gateway, base, secret } = await start()
    const ensure = vi.spyOn(gateway['supervisor'], 'ensureReady')
    const headers = {
      cookie: sessionCookie(secret, 'jalen'),
      accept: 'application/json',
      'content-type': 'application/json',
    }
    const byQuery = await fetch(`${base}/__gw/prepare?user=other`, { method: 'POST', headers, body: '{}' })
    expect(byQuery.status).toBe(403)
    expect(await byQuery.json()).toMatchObject({ error: 'forbidden' })
    const byBody = await fetch(`${base}/__gw/prepare`, { method: 'POST', headers, body: '{"user":"other"}' })
    expect(byBody.status).toBe(403)
    const mixed = await fetch(`${base}/__gw/prepare?user=other`, { method: 'POST', headers, body: '{"user":"jalen"}' })
    expect(mixed.status).toBe(403)
    expect(ensure).not.toHaveBeenCalled()
    expect(gateway['supervisor'].isReady('other')).toBe(false)
    expect(gateway['supervisor'].isReady('jalen')).toBe(false)
  })

  it('rejects a missing session and an expired one', async () => {
    const { gateway, base, secret } = await start()
    const ensure = vi.spyOn(gateway['supervisor'], 'ensureReady')
    const missing = await fetch(`${base}/__gw/prepare`, { method: 'POST' })
    expect(missing.status).toBe(401)
    expect(await missing.text()).toContain('/__gw/login')
    const expired = await fetch(`${base}/__gw/prepare`, {
      method: 'POST',
      headers: { cookie: sessionCookie(secret, 'jalen', -DAY_MS), 'content-type': 'application/json' },
      body: '{}',
    })
    expect(expired.status).toBe(401)
    expect(ensure).not.toHaveBeenCalled()
    const wrongMethod = await fetch(`${base}/__gw/prepare`, { headers: { cookie: sessionCookie(secret) } })
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('POST')
  })

  it('reports a full pool as busy and a startup failure as failed', async () => {
    const { gateway, base, secret } = await start()
    const headers = { cookie: sessionCookie(secret), accept: 'application/json', 'content-type': 'application/json' }
    vi.spyOn(gateway['supervisor'], 'ensureReady')
      .mockRejectedValueOnce(new BackendsBusyError(4))
      .mockRejectedValueOnce(new Error('gateway: backend for jalen exited with code 1 before becoming ready'))
    const busy = await fetch(`${base}/__gw/prepare`, { method: 'POST', headers, body: '{}' })
    expect(busy.status).toBe(503)
    expect(busy.headers.get('retry-after')).toBe('30')
    expect(await busy.json()).toMatchObject({ error: 'busy' })
    const failed = await fetch(`${base}/__gw/prepare`, { method: 'POST', headers, body: '{}' })
    expect(failed.status).toBe(502)
    const body = await failed.json() as { error: string; message: string }
    expect(body.error).toBe('failed')
    expect(body.message).toContain('exited with code 1')
  })

  it('uses the configured startup timeout instead of waiting forever', async () => {
    const { gateway, base, secret } = await start(200)
    spawnMock.mockImplementation(() => new FakeBackend())
    const started = Date.now()
    const response = await fetch(`${base}/__gw/prepare`, {
      method: 'POST',
      headers: { cookie: sessionCookie(secret), accept: 'application/json', 'content-type': 'application/json' },
      body: '{}',
    })
    const elapsed = Date.now() - started
    expect(response.status).toBe(502)
    const body = await response.json() as { error: string; message: string }
    expect(body.error).toBe('failed')
    expect(body.message).toContain('was not ready within')
    expect(elapsed).toBeLessThan(2_000)
    expect(gateway['supervisor'].isReady('jalen')).toBe(false)
  })
})
