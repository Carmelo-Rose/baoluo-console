import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'

describe('authenticated gateway identity', () => {
  it('returns the current business role independently of Console eligibility', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-whoami-'))
    const usersFile = join(root, 'users.yaml')
    const writeUsers = (adminRole: string): void => {
      writeFileSync(usersFile, `users:\n  - name: alice\n    displayName: Alice\n    role: ${adminRole}\n  - name: bob\n  - name: carol\n    role: operator\n`)
    }
    writeUsers('admin')
    const config = {
      listenHost: '127.0.0.1', listenPort: 0, tenantRoot: join(root, 'tenants'), usersFile,
      sessionMaxAgeMs: 86_400_000, defaultRole: 'member', adminRoles: ['operator'],
    } as GatewayConfig
    const secret = Buffer.alloc(32, 11)
    const gateway = new Gateway(config, secret)
    try {
      await gateway.listen()
      const port = (gateway['server'].address() as AddressInfo).port
      const url = `http://127.0.0.1:${String(port)}/__gw/whoami`
      const read = async (name: string): Promise<Response> => {
        const cookie = mintSession(secret, name, config.sessionMaxAgeMs)
        return fetch(url, { headers: { cookie: `${GATEWAY_COOKIE}=${cookie.value}` }, redirect: 'manual' })
      }
      const anonymous = await fetch(url, { redirect: 'manual' })
      expect(anonymous.status).not.toBe(200)
      expect(await anonymous.text()).not.toContain('admin')

      const admin = await read('alice')
      expect(admin.status).toBe(200)
      expect(admin.headers.get('cache-control')).toBe('no-store')
      expect(await admin.json()).toEqual({ name: 'alice', displayName: 'Alice', role: 'admin', console: false })
      expect(await (await read('bob')).json()).toEqual({ name: 'bob', displayName: '', role: 'member', console: false })
      expect(await (await read('carol')).json()).toEqual({ name: 'carol', displayName: '', role: 'operator', console: true })

      writeUsers('member')
      expect(await (await read('alice')).json()).toEqual({ name: 'alice', displayName: 'Alice', role: 'member', console: false })
    } finally {
      gateway['supervisor'].shutdown()
      gateway['server'].closeAllConnections()
      await new Promise<void>(resolve => { gateway['server'].close(() => { resolve() }) })
      rmSync(root, { recursive: true, force: true })
    }
  })
})
