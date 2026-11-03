/**
 * Tests for password-free sign-in: one-time login links, link-only rows in
 * users.yaml, and first-start provisioning of a tenant home from a template.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { consumeLoginLink, issueLoginLink, peekLoginLink } from '../src/login-links.ts'
import { provisionTenantHome } from '../src/tenant-template.ts'
import { captureUserSubject, ensureUser, labelOf, loadUsers, upsertUser, verifyPassword } from '../src/users.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-links-'))
  roots.push(root)
  return root
}

function deployment(ttlMs = 3_600_000): GatewayConfig {
  const root = scratch()
  const usersFile = join(root, 'users.yaml')
  ensureUser(usersFile, 'zhangsan')
  ensureUser(usersFile, 'lisi')
  return { usersFile, loginLinksFile: join(root, 'login-links.json'), loginLinkTtlMs: ttlMs } as GatewayConfig
}

function issue(config: GatewayConfig, name: string) {
  return issueLoginLink(config, captureUserSubject(config.usersFile, name))
}

function linkSubject(config: GatewayConfig, name: string) {
  return { user: name, sessionPrincipalId: captureUserSubject(config.usersFile, name).sessionPrincipalId }
}

describe('one-time login links', () => {
  it('signs in exactly once, and a peek does not consume', () => {
    const config = deployment()
    const { token } = issue(config, 'zhangsan')
    expect(peekLoginLink(config, token)).toEqual(linkSubject(config, 'zhangsan'))
    expect(peekLoginLink(config, token)).toEqual(linkSubject(config, 'zhangsan'))
    expect(consumeLoginLink(config, token)).toEqual(linkSubject(config, 'zhangsan'))
    expect(consumeLoginLink(config, token)).toBeUndefined()
    expect(peekLoginLink(config, token)).toBeUndefined()
  })

  it('revokes the previous link when a new one is issued for the same person', () => {
    const config = deployment()
    const first = issue(config, 'zhangsan')
    const other = issue(config, 'lisi')
    const second = issue(config, 'zhangsan')
    expect(consumeLoginLink(config, first.token)).toBeUndefined()
    expect(consumeLoginLink(config, other.token)).toEqual(linkSubject(config, 'lisi'))
    expect(consumeLoginLink(config, second.token)).toEqual(linkSubject(config, 'zhangsan'))
  })

  it('refuses an expired, malformed or unknown token', () => {
    const expired = deployment(-1)
    const { token } = issue(expired, 'zhangsan')
    expect(consumeLoginLink(expired, token)).toBeUndefined()

    const config = deployment()
    issue(config, 'zhangsan')
    expect(consumeLoginLink(config, null)).toBeUndefined()
    expect(consumeLoginLink(config, 'short')).toBeUndefined()
    expect(consumeLoginLink(config, 'A'.repeat(43))).toBeUndefined()
  })

  it('stores only token digests', () => {
    const config = deployment()
    const { token } = issue(config, 'zhangsan')
    expect(readFileSync(config.loginLinksFile, 'utf8')).not.toContain(token)
  })
})

describe('link-only users', () => {
  it('round-trips a row with a display name and no password', async () => {
    const file = join(scratch(), 'users.yaml')
    expect(ensureUser(file, 'zhangsan', { displayName: '张三', role: 'admin' })).toBe(false)
    const row = loadUsers(file).get('zhangsan')
    expect(row).toEqual({ name: 'zhangsan', displayName: '张三', role: 'admin', sessionPrincipalId: expect.any(String) })
    expect(await verifyPassword('anything-at-all', row?.password)).toBe(false)
    expect(labelOf(loadUsers(file), 'zhangsan')).toBe('张三（zhangsan）')
    expect(labelOf(loadUsers(file), 'nobody')).toBe('nobody')
  })

  it('keeps an existing password and display name across updates', async () => {
    const file = join(scratch(), 'users.yaml')
    await upsertUser(file, 'lisi', 'correct horse', 'member')
    expect(ensureUser(file, 'lisi', { displayName: '李四' })).toBe(true)
    await upsertUser(file, 'lisi', 'battery staple')
    const row = loadUsers(file).get('lisi')
    expect(row?.displayName).toBe('李四')
    expect(row?.role).toBe('member')
    expect(await verifyPassword('battery staple', row?.password)).toBe(true)
  })

  it('refuses an unusable login name', () => {
    expect(() => ensureUser(join(scratch(), 'users.yaml'), '张三')).toThrow(/not a valid login name/u)
  })
})

describe('tenant template provisioning', () => {
  function template(): string {
    const dir = join(scratch(), '_template')
    mkdirSync(join(dir, 'profiles', 'web'), { recursive: true })
    mkdirSync(join(dir, 'workspaces', 'someone'), { recursive: true })
    writeFileSync(join(dir, 'settings.yaml'), 'agent-presets:\n  default: standard\n')
    writeFileSync(join(dir, 'profiles', 'web', 'cordis.patch.yml'), '- id: llm-deepseek\n  disabled: true\n')
    writeFileSync(join(dir, '.credentials.yaml'), [
      'version: 1',
      'refs:',
      '  ARK_API_KEY: shared-key',
      'records:',
      '  client-connection/browser-session:',
      '    kind: opaque',
      '    payload:',
      '      secret: one-backend-only',
      '',
    ].join('\n'))
    return dir
  }

  it('copies the template, keeps shared refs, and drops per-backend records and runtime state', () => {
    const source = template()
    const home = join(scratch(), 'tenants', 'zhangsan')
    mkdirSync(join(home, '..'), { recursive: true })
    expect(provisionTenantHome(source, home)).toBe(true)
    expect(readFileSync(join(home, 'settings.yaml'), 'utf8')).toContain('standard')
    expect(existsSync(join(home, 'profiles', 'web', 'cordis.patch.yml'))).toBe(true)
    expect(existsSync(join(home, 'workspaces'))).toBe(false)
    const credentials = readFileSync(join(home, '.credentials.yaml'), 'utf8')
    expect(credentials).toContain('shared-key')
    expect(credentials).not.toContain('one-backend-only')
    expect(credentials).not.toContain('records')
    // The template itself is left untouched.
    expect(readFileSync(join(source, '.credentials.yaml'), 'utf8')).toContain('one-backend-only')
  })

  it('never re-provisions an existing home', () => {
    const home = join(scratch(), 'zhangsan')
    mkdirSync(home)
    writeFileSync(join(home, 'settings.yaml'), 'mine\n')
    expect(provisionTenantHome(template(), home)).toBe(false)
    expect(readFileSync(join(home, 'settings.yaml'), 'utf8')).toBe('mine\n')
  })

  it('fails loudly on a missing template and leaves nothing behind', () => {
    const parent = scratch()
    const home = join(parent, 'zhangsan')
    expect(() => provisionTenantHome(join(parent, 'missing'), home)).toThrow(/not a directory/u)
    expect(readdirSync(parent)).toEqual([])
  })
})
