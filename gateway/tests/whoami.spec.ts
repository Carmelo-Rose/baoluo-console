import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'
import { ensureUser, hashPassword } from '../src/users.ts'
import { historyIdentity } from '../src/history-identity.ts'

describe('authenticated gateway identity', () => {
  it('keeps a UUID account history stable across profile and password changes and separates deployments', () => {
    const secret = Buffer.alloc(32, 11)
    const account = { name: 'alice', sessionPrincipalId: 'fe738eab-8d19-465a-a659-530212d8c33a', password: 'old', role: 'member' }
    const identity = historyIdentity(secret, account)
    expect(historyIdentity(secret, { ...account, password: 'new', role: 'finance' })).toEqual(identity)
    expect(historyIdentity(Buffer.alloc(32, 12), account)).not.toEqual(identity)
    expect(historyIdentity(secret, { name: 'alice', password: 'scrypt$16384$8$1$bad$hash' })).toBeUndefined()
  })
  it('isolates history for account incarnations and fails closed for unsafe legacy rows', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-history-'))
    const usersFile = join(root, 'users.yaml')
    const password = await hashPassword('same-password')
    const reset = await hashPassword('same-password')
    const writeLegacy = (verifier: string): void => writeFileSync(usersFile, `users:\n  - name: alice\n    password: ${verifier}\n  - name: bob\n    password: ${verifier}\n  - name: no-password\n`)
    writeLegacy(password)
    const config = { listenHost: '127.0.0.1', listenPort: 0, tenantRoot: join(root, 'tenants'), usersFile,
      sessionMaxAgeMs: 86_400_000, defaultRole: 'member', adminRoles: [] } as GatewayConfig
    const secret = Buffer.alloc(32, 11)
    const gateway = new Gateway(config, secret)
    try {
      await gateway.listen()
      const port = (gateway['server'].address() as AddressInfo).port
      const read = async (name: string, principal?: string): Promise<Record<string, unknown>> => {
        const cookie = mintSession(secret, name, config.sessionMaxAgeMs, principal)
        const response = await fetch(`http://127.0.0.1:${port}/__gw/whoami`, { headers: { cookie: `${GATEWAY_COOKIE}=${cookie.value}` }, redirect: 'manual' })
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        return await response.json() as Record<string, unknown>
      }
      const alice = await read('alice')
      const bob = await read('bob')
      expect(alice.historyPrincipalId).not.toBe(bob.historyPrincipalId)
      expect(alice.historyKey).not.toBe(bob.historyKey)
      expect(alice.historyPrincipalId).not.toBe(alice.historyKey)
      for (const value of [alice.historyPrincipalId, alice.historyKey]) {
        expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/)
        expect(Buffer.from(value as string, 'base64url')).toHaveLength(32)
      }
      expect(await read('alice')).toEqual(alice)
      expect(await read('no-password')).not.toHaveProperty('historyKey')
      writeLegacy(reset)
      expect((await read('alice')).historyKey).not.toBe(alice.historyKey)
      writeFileSync(usersFile, 'users:\n')
      ensureUser(usersFile, 'alice')
      const { loadUsers } = await import('../src/users.ts')
      const newPrincipal = loadUsers(usersFile).get('alice')!.sessionPrincipalId!
      const recreated = await read('alice', newPrincipal)
      expect(recreated.historyKey).not.toBe(alice.historyKey)
      const stale = mintSession(secret, 'alice', config.sessionMaxAgeMs)
      expect((await fetch(`http://127.0.0.1:${port}/__gw/whoami`, { headers: { cookie: `${GATEWAY_COOKIE}=${stale.value}` }, redirect: 'manual' })).status).not.toBe(200)
    } finally {
      gateway['supervisor'].shutdown()
      gateway['server'].closeAllConnections()
      await new Promise<void>(resolve => { gateway['server'].close(() => { resolve() }) })
      rmSync(root, { recursive: true, force: true })
    }
  })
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
      gateway.close()
      await gateway.awaitShutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
