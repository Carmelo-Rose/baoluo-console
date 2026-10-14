import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession, verifySession } from '../src/session-cookie.ts'

const DAY_MS = 24 * 60 * 60 * 1000

describe('gateway session lifetime', () => {
  it('replaces a valid shorter cookie after the configured lifetime increases', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-session-'))
    const usersFile = join(root, 'users.yaml')
    writeFileSync(usersFile, 'users:\n  - name: jalen\n')
    const config = {
      listenHost: '127.0.0.1',
      listenPort: 0,
      tenantRoot: join(root, 'tenants'),
      usersFile,
      sessionMaxAgeMs: 365 * DAY_MS,
    } as GatewayConfig
    const secret = Buffer.alloc(32, 7)
    const gateway = new Gateway(config, secret)
    try {
      await gateway.listen()
      const address = gateway['server'].address() as AddressInfo
      const login = `http://127.0.0.1:${String(address.port)}/__gw/login`
      const oldCookie = mintSession(secret, 'jalen', 7 * DAY_MS)
      const renewed = await fetch(login, { headers: { cookie: `${GATEWAY_COOKIE}=${oldCookie.value}` } })
      const setCookie = renewed.headers.get('set-cookie')
      expect(renewed.status).toBe(200)
      expect(setCookie).toContain(`${GATEWAY_COOKIE}=v1.`)
      const value = setCookie?.split(';', 1)[0]?.slice(`${GATEWAY_COOKIE}=`.length)
      expect(value).toBeDefined()
      const session = verifySession(secret, value!, config.sessionMaxAgeMs)
      expect(session?.user).toBe('jalen')
      expect((session?.expiresAt ?? 0) - (session?.issuedAt ?? 0)).toBe(config.sessionMaxAgeMs)

      const alreadyLong = await fetch(login, { headers: { cookie: `${GATEWAY_COOKIE}=${value}` } })
      expect(alreadyLong.headers.get('set-cookie')).toBeNull()

      const expired = mintSession(secret, 'jalen', -DAY_MS)
      const refused = await fetch(login, { headers: { cookie: `${GATEWAY_COOKIE}=${expired.value}` } })
      expect(refused.headers.get('set-cookie')).toBeNull()
    } finally {
      gateway['supervisor'].shutdown()
      gateway['server'].closeAllConnections()
      await new Promise<void>((resolve) => { gateway['server'].close(() => { resolve() }) })
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('gateway status marker', () => {
  it('identifies the gateway without a session and does not expose identity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-status-'))
    const config = {
      listenHost: '127.0.0.1',
      listenPort: 0,
      tenantRoot: join(root, 'tenants'),
      usersFile: join(root, 'users.yaml'),
      sessionMaxAgeMs: DAY_MS,
    } as GatewayConfig
    writeFileSync(config.usersFile, 'users:\n  - name: jalen\n')
    const gateway = new Gateway(config, Buffer.alloc(32, 9))
    try {
      await gateway.listen()
      const address = gateway['server'].address() as AddressInfo
      const base = `http://127.0.0.1:${String(address.port)}`
      const response = await fetch(`${base}/__gw/status`)
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({ gateway: true })

      const deniedMethod = await fetch(`${base}/__gw/status`, { method: 'POST' })
      expect(deniedMethod.status).toBe(405)
      expect(deniedMethod.headers.get('allow')).toBe('GET, HEAD')
    } finally {
      gateway['supervisor'].shutdown()
      gateway['server'].closeAllConnections()
      await new Promise<void>((resolve) => { gateway['server'].close(() => { resolve() }) })
      rmSync(root, { recursive: true, force: true })
    }
  })
})
