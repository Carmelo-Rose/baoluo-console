import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { issueLoginCredentials, consumeLoginLink } from '../src/login-links.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, verifySession } from '../src/session-cookie.ts'
import { ensureUser, loadUsers, resolveLoginUser, upsertUser, verifyPassword, writeUsers } from '../src/users.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function deployment(): GatewayConfig {
  const root = mkdtempSync(join(tmpdir(), 'baoluo-login-credentials-'))
  roots.push(root)
  return {
    listenHost: '127.0.0.1', listenPort: 0, tenantRoot: join(root, 'tenants'),
    usersFile: join(root, 'users.yaml'), loginLinksFile: join(root, 'links.json'),
    loginLinkTtlMs: 3_600_000, sessionMaxAgeMs: 86_400_000,
  } as GatewayConfig
}

describe('initial password with login links', () => {
  it('sets a hashed password, preserves user fields, and keeps links single-use', async () => {
    const config = deployment()
    ensureUser(config.usersFile, 'linchenggou', { displayName: '林成钩', role: 'member' })
    const first = await issueLoginCredentials(config, 'linchenggou')
    const users = loadUsers(config.usersFile)
    expect(first.initialPassword).toBe('111111')
    expect(users.get('linchenggou')).toMatchObject({ name: 'linchenggou', displayName: '林成钩', role: 'member' })
    expect(await verifyPassword('111111', users.get('linchenggou')?.password)).toBe(true)
    expect(readFileSync(config.usersFile, 'utf8')).not.toContain('111111')
    const second = await issueLoginCredentials(config, 'linchenggou')
    expect(second.initialPassword).toBeNull()
    expect(loadUsers(config.usersFile).get('linchenggou')?.password).toBe(users.get('linchenggou')?.password)
    expect(consumeLoginLink(config, first.token)).toBeUndefined()
    expect(consumeLoginLink(config, second.token)).toEqual({ user: 'linchenggou', sessionPrincipalId: users.get('linchenggou')?.sessionPrincipalId })
    expect(consumeLoginLink(config, second.token)).toBeUndefined()
  })

  it('preserves a custom password and rejects unregistered accounts', async () => {
    const config = deployment()
    await upsertUser(config.usersFile, 'existing', 'custom-password')
    const before = loadUsers(config.usersFile).get('existing')?.password
    expect((await issueLoginCredentials(config, 'existing')).initialPassword).toBeNull()
    expect(loadUsers(config.usersFile).get('existing')?.password).toBe(before)
    expect(await verifyPassword('111111', before)).toBe(false)
    await expect(issueLoginCredentials(config, 'missing')).rejects.toThrow(/no user named/)
  })

  it('keeps independent changes when password derivation overlaps another update', async () => {
    const config = deployment()
    ensureUser(config.usersFile, 'one')
    const issuing = issueLoginCredentials(config, 'one')
    ensureUser(config.usersFile, 'one', { displayName: '更新姓名' })
    ensureUser(config.usersFile, 'two')
    await issuing
    const users = loadUsers(config.usersFile)
    expect(users.get('one')?.displayName).toBe('更新姓名')
    expect(users.has('two')).toBe(true)
  })
})

describe('account names and Chinese names', () => {
  it('rejects a deleted account’s old session and link after the name is reused', async () => {
    const config = deployment()
    ensureUser(config.usersFile, 'member')
    const link = await issueLoginCredentials(config, 'member')
    const oldId = loadUsers(config.usersFile).get('member')!.sessionPrincipalId
    const gateway = new Gateway(config, Buffer.alloc(32, 7))
    try {
      await gateway.listen()
      const base = `http://127.0.0.1:${(gateway['server'].address() as AddressInfo).port}`
      const login = await fetch(base + '/__gw/login', { method: 'POST', redirect: 'manual',
        body: new URLSearchParams({ user: 'member', password: '111111' }) })
      expect(login.status).toBe(302)
      const cookie = login.headers.get('set-cookie')!.split(';')[0]!
      expect((await fetch(base + '/__gw/whoami', { headers: { cookie }, redirect: 'manual' })).status).toBe(200)
      const users = loadUsers(config.usersFile)
      users.delete('member')
      writeUsers(config.usersFile, users)
      ensureUser(config.usersFile, 'member')
      expect(loadUsers(config.usersFile).get('member')!.sessionPrincipalId).not.toBe(oldId)
      expect((await fetch(base + '/__gw/whoami', { headers: { cookie }, redirect: 'manual' })).status).not.toBe(200)
      expect((await fetch(base + '/__gw/link?' + new URLSearchParams({ t: link.token }))).status).toBe(410)
    } finally {
      gateway['supervisor'].shutdown()
      gateway['server'].closeAllConnections()
      await new Promise<void>(resolve => { gateway['server'].close(() => resolve()) })
    }
  })

  it('gives exact account names priority and never selects between duplicate display names', () => {
    const users = new Map([
      ['one', { name: 'one', displayName: '张三' }],
      ['two', { name: 'two', displayName: '张三' }],
      ['three', { name: 'three', displayName: 'one' }],
    ])
    expect(resolveLoginUser(users, '张三')).toEqual({ kind: 'ambiguous' })
    expect(resolveLoginUser(users, ' one ')).toEqual({ kind: 'found', user: users.get('one') })
    expect(resolveLoginUser(users, '')).toEqual({ kind: 'missing' })
    expect(resolveLoginUser(users, 'unknown')).toEqual({ kind: 'missing' })
  })

  it('signs both names into the canonical account and refuses wrong passwords and duplicate names over HTTP', async () => {
    const config = deployment()
    ensureUser(config.usersFile, 'linchenggou', { displayName: '林成钩' })
    await issueLoginCredentials(config, 'linchenggou')
    const secret = Buffer.alloc(32, 7)
    const gateway = new Gateway(config, secret)
    try {
      await gateway.listen()
      const base = `http://127.0.0.1:${(gateway['server'].address() as AddressInfo).port}`
      const login = (user: string, password = '111111') => fetch(base + '/__gw/login', {
        method: 'POST', body: new URLSearchParams({ user, password }), redirect: 'manual',
      })
      expect(await (await fetch(base + '/__gw/login')).text()).toContain('账户名或姓名')
      for (const name of ['linchenggou', ' 林成钩 ']) {
        const response = await login(name)
        expect(response.status).toBe(302)
        const cookie = response.headers.get('set-cookie')!.split(';')[0]!
        const session = verifySession(secret, cookie.slice(`${GATEWAY_COOKIE}=`.length), config.sessionMaxAgeMs)
        expect(session?.user).toBe('linchenggou')
        expect(await (await fetch(base + '/__gw/whoami', { headers: { cookie } })).json()).toMatchObject({ name: 'linchenggou' })
      }
      for (const [name, password] of [['林成钩', 'wrong-password'], ['不存在', '111111']]) {
        const response = await login(name!, password)
        expect(response.status).toBe(401)
        expect(response.headers.get('set-cookie')).toBeNull()
      }
      ensureUser(config.usersFile, 'another', { displayName: '林成钩' })
      const duplicate = await login('林成钩')
      expect(duplicate.status).toBe(401)
      expect(await duplicate.text()).toContain('姓名重复')
      expect(duplicate.headers.get('set-cookie')).toBeNull()
      expect((await login('linchenggou')).status).toBe(302)
    } finally {
      gateway['supervisor'].shutdown()
      gateway['server'].closeAllConnections()
      await new Promise<void>(resolve => { gateway['server'].close(() => resolve()) })
    }
  })
})
