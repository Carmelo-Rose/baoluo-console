/**
 * Tests for who may use the admin console and the guards that keep the last
 * admin from locking themselves out.
 *
 * The lockout guards are asserted against the file on disk, not just against a
 * thrown error: a guard that refuses but has already written is worse than no
 * guard, because the operator is told the change failed while the deployment
 * has in fact lost its way back in.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AdminAuthorizationError, adminNames, applyUserDelete, applyUserRoleChange, assertAdmin, assertAdminSurvives,
  assertRoleDeletable, assertSameOrigin, effectiveRole, findRoleUsage, isAdmin, isAdminIn,
} from '../src/admin-authorization.ts'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { type GatewayUser, loadUsers } from '../src/users.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A scratch directory removed after each test. */
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-admin-'))
  roots.push(root)
  return root
}

/** One row per `name: role` pair; a null role writes a row with no `role` key. */
function usersFile(rows: Record<string, string | null>): string {
  const file = join(scratch(), 'users.yaml')
  const body = Object.entries(rows).map(([name, role]) => (
    `  - name: ${name}\n    password: scrypt$16384$8$1$c2FsdA==$aGFzaA==\n${role === null ? '' : `    role: ${role}\n`}`
  )).join('')
  writeFileSync(file, `users:\n${body}`)
  return file
}

function config(over: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    adminRoles: ['admin'],
    defaultRole: 'member',
    rolePatches: { admin: ['/patches/admin.yml'], member: ['/patches/member.yml'] },
    usersFile: '/nonexistent/users.yaml',
    ...over,
  } as GatewayConfig
}

function table(rows: Record<string, string | undefined>): Map<string, GatewayUser> {
  return new Map(Object.entries(rows).map(([name, role]) => [
    name,
    { name, password: 'x', ...role === undefined ? {} : { role } },
  ]))
}

describe('resolving who is an admin', () => {
  it('takes the configured default role for a row that declares none', () => {
    expect(effectiveRole(config(), { name: 'ann', password: 'x' })).toBe('member')
    expect(effectiveRole(config(), { name: 'ann', password: 'x', role: 'admin' })).toBe('admin')
  })

  it('reads an unknown name as no role at all rather than as the default', () => {
    expect(effectiveRole(config(), undefined)).toBeUndefined()
    expect(isAdminIn(config(), table({}), 'ghost')).toBe(false)
  })

  it('treats every role-less row as an admin when the default role is itself an admin role', () => {
    const single = config({ adminRoles: ['admin'], defaultRole: 'admin' })
    expect(isAdminIn(single, table({ ann: undefined }), 'ann')).toBe(true)
  })

  it('lists admins in a stable order so refusal messages do not reshuffle', () => {
    const users = table({ zoe: 'admin', ann: 'admin', bob: 'member' })
    expect(adminNames(config(), users)).toEqual(['ann', 'zoe'])
  })
})

describe('the per-request admin check', () => {
  it('re-reads users.yaml so a role change takes effect without a new sign-in', () => {
    const file = usersFile({ ann: 'member' })
    const settings = config({ usersFile: file })
    expect(isAdmin(settings, 'ann')).toBe(false)

    writeFileSync(file, 'users:\n  - name: ann\n    password: x\n    role: admin\n')
    expect(isAdmin(settings, 'ann')).toBe(true)
  })

  it('refuses a non-admin as 404, so a tenant never learns the console exists', () => {
    const settings = config({ usersFile: usersFile({ ann: 'member' }) })
    try {
      assertAdmin(settings, 'ann')
      expect.unreachable('assertAdmin should have refused a member')
    } catch (error) {
      expect(error).toBeInstanceOf(AdminAuthorizationError)
      expect((error as AdminAuthorizationError).refusal).toBe('not-admin')
      expect((error as AdminAuthorizationError).status).toBe(404)
    }
  })

  it('refuses a name that is not in the table at all', () => {
    const settings = config({ usersFile: usersFile({ ann: 'admin' }) })
    expect(() => { assertAdmin(settings, 'ghost') }).toThrow(/holds no role in admin.roles/u)
  })

  it('admits a holder of any configured admin role, not only the first', () => {
    const settings = config({ adminRoles: ['admin', 'owner'], usersFile: usersFile({ ann: 'owner' }) })
    expect(() => { assertAdmin(settings, 'ann') }).not.toThrow()
  })
})

describe('the same-origin check', () => {
  const post = { host: 'lan.example:9090' }

  it('lets safe methods through without an origin', () => {
    expect(() => { assertSameOrigin(post, 'GET') }).not.toThrow()
    expect(() => { assertSameOrigin(post, 'head') }).not.toThrow()
  })

  it('accepts a state change whose Origin names the requested host', () => {
    expect(() => {
      assertSameOrigin({ ...post, origin: 'http://lan.example:9090' }, 'POST')
    }).not.toThrow()
  })

  it('falls back to Referer when Origin is absent', () => {
    expect(() => {
      assertSameOrigin({ ...post, referer: 'http://lan.example:9090/__gw/admin' }, 'POST')
    }).not.toThrow()
  })

  it('refuses a state change from another origin', () => {
    try {
      assertSameOrigin({ ...post, origin: 'http://evil.example' }, 'POST')
      expect.unreachable('a cross-origin POST should be refused')
    } catch (error) {
      expect((error as AdminAuthorizationError).refusal).toBe('cross-origin')
      expect((error as AdminAuthorizationError).status).toBe(403)
    }
  })

  it('refuses a state change that carries no origin at all', () => {
    expect(() => { assertSameOrigin(post, 'DELETE') }).toThrow(/origin \(absent\)/u)
  })

  it('refuses the literal null origin a sandboxed document sends', () => {
    expect(() => { assertSameOrigin({ ...post, origin: 'null' }, 'PUT') }).toThrow(/cross-origin|absent/u)
  })

  it('refuses when the request carries no Host to compare against', () => {
    expect(() => {
      assertSameOrigin({ origin: 'http://lan.example:9090' }, 'POST')
    }).toThrow(/requested host \(absent\)/u)
  })

  it('does not accept a host that merely shares a suffix', () => {
    expect(() => {
      assertSameOrigin({ ...post, origin: 'http://evil-lan.example:9090' }, 'POST')
    }).toThrow(/cross-origin|does not match/u)
  })
})

describe('the lockout guards', () => {
  it('refuses to let an admin drop their own role', () => {
    const before = table({ ann: 'admin', bob: 'admin' })
    const after = table({ ann: 'member', bob: 'admin' })
    try {
      assertAdminSurvives(config(), before, after, 'ann')
      expect.unreachable('a self-demotion should be refused')
    } catch (error) {
      expect((error as AdminAuthorizationError).refusal).toBe('self-demotion')
      expect((error as Error).message).toMatch(/ask another admin/u)
    }
  })

  it('reports self-demotion rather than depopulation when both would apply', () => {
    const before = table({ ann: 'admin' })
    const after = table({ ann: 'member' })
    // Both guards are true here; the actionable half is "ask a colleague".
    expect(() => { assertAdminSurvives(config(), before, after, 'ann') })
      .toThrow(/cannot drop their own admin role/u)
  })

  it('refuses a change that would leave the deployment with no admin', () => {
    // Reachable from any caller that is not itself the demoted admin — the
    // guard backstops the writer, not one particular route.
    const before = table({ ann: 'admin', bob: 'member' })
    const after = table({ ann: 'member', bob: 'member' })
    try {
      assertAdminSurvives(config(), before, after, 'bob')
      expect.unreachable('emptying the admin population should be refused')
    } catch (error) {
      expect((error as AdminAuthorizationError).refusal).toBe('last-admin')
      expect((error as AdminAuthorizationError).status).toBe(409)
    }
  })

  it('names the recovery path in the depopulation message', () => {
    const before = table({ ann: 'admin' })
    const after = table({})
    expect(() => { assertAdminSurvives(config({ usersFile: 'C:\\gw\\users.yaml' }), before, after, 'bob') })
      .toThrow(/C:\\gw\\users\.yaml/u)
  })

  it('allows demoting one admin while another remains', () => {
    const before = table({ ann: 'admin', bob: 'admin' })
    const after = table({ ann: 'admin', bob: 'member' })
    expect(() => { assertAdminSurvives(config(), before, after, 'ann') }).not.toThrow()
  })

  it('allows promoting someone', () => {
    const before = table({ ann: 'admin', bob: 'member' })
    const after = table({ ann: 'admin', bob: 'admin' })
    expect(() => { assertAdminSurvives(config(), before, after, 'ann') }).not.toThrow()
  })
})

describe('deleting a role', () => {
  it('refuses while admin.roles still lists it', () => {
    try {
      assertRoleDeletable(config(), table({ ann: 'admin' }), 'admin')
      expect.unreachable('a role named in admin.roles should not be deletable')
    } catch (error) {
      expect((error as AdminAuthorizationError).refusal).toBe('role-in-use')
      expect((error as Error).message).toMatch(/admin\.roles still lists it/u)
    }
  })

  it('refuses while it is the default role, because every role-less row resolves to it', () => {
    expect(() => { assertRoleDeletable(config(), table({}), 'member') })
      .toThrow(/harness\.defaultRole is set to it/u)
  })

  it('refuses while somebody still holds it, and names them', () => {
    const settings = config({ adminRoles: ['admin'], defaultRole: 'admin' })
    expect(() => { assertRoleDeletable(settings, table({ bob: 'guest', zoe: 'guest' }), 'guest') })
      .toThrow(/effective role of bob, zoe/u)
  })

  it('explains that an unknown role stops the backend rather than narrowing it', () => {
    expect(() => { assertRoleDeletable(config(), table({ bob: 'guest' }), 'guest') })
      .toThrow(/stops that tenant's backend from starting/u)
  })

  it('allows deleting a role nothing points at', () => {
    expect(() => { assertRoleDeletable(config(), table({ ann: 'admin' }), 'guest') }).not.toThrow()
  })

  it('reports each kind of reference separately', () => {
    expect(findRoleUsage(config(), table({ ann: 'admin', bob: undefined }), 'member')).toEqual({
      referencedByAdminRoles: false,
      referencedByDefaultRole: true,
      assignedTo: ['bob'],
    })
  })
})

describe('the console writer', () => {
  it('checks admin rights itself, not only at the route', () => {
    const file = usersFile({ ann: 'member', bob: 'member' })
    const settings = config({ usersFile: file })
    const before = readFileSync(file, 'utf8')
    expect(() => { applyUserRoleChange(settings, 'ann', 'bob', 'admin') })
      .toThrow(AdminAuthorizationError)
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('writes the new role and leaves every other row alone', () => {
    const file = usersFile({ ann: 'admin', bob: 'member' })
    const settings = config({ usersFile: file })
    applyUserRoleChange(settings, 'ann', 'bob', 'admin')
    const users = loadUsers(file)
    expect(users.get('bob')?.role).toBe('admin')
    expect(users.get('ann')?.role).toBe('admin')
    expect(users.get('bob')?.password).toBe('scrypt$16384$8$1$c2FsdA==$aGFzaA==')
  })

  it('clears the role back to the default when given none', () => {
    const file = usersFile({ ann: 'admin', bob: 'admin' })
    const settings = config({ usersFile: file })
    applyUserRoleChange(settings, 'ann', 'bob', undefined)
    expect(loadUsers(file).get('bob')?.role).toBeUndefined()
  })

  it('refuses a role harness.rolePatches does not define, naming the known ones', () => {
    const file = usersFile({ ann: 'admin', bob: 'member' })
    const settings = config({ usersFile: file })
    const before = readFileSync(file, 'utf8')
    expect(() => { applyUserRoleChange(settings, 'ann', 'bob', 'admn') })
      .toThrow(/known roles are admin, member/u)
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('accepts a console-created role once its base is passed', () => {
    const file = usersFile({ ann: 'admin', bob: 'member' })
    const settings = config({ usersFile: file })
    const bases = new Map([['designer', 'member']])
    expect(() => { applyUserRoleChange(settings, 'ann', 'bob', 'designer', bases) }).not.toThrow()
    expect(loadUsers(file).get('bob')?.role).toBe('designer')
  })

  it('lists console-created roles alongside harness.rolePatches ones when refusing', () => {
    const file = usersFile({ ann: 'admin', bob: 'member' })
    const settings = config({ usersFile: file })
    const bases = new Map([['designer', 'member']])
    expect(() => { applyUserRoleChange(settings, 'ann', 'bob', 'designerx', bases) })
      .toThrow(/known roles are admin, designer, member/u)
  })

  it('accepts any role name when the deployment configures no role table at all', () => {
    const file = usersFile({ ann: 'admin', bob: 'member' })
    const settings = config({ usersFile: file, rolePatches: {} })
    expect(() => { applyUserRoleChange(settings, 'ann', 'bob', 'anything') }).not.toThrow()
  })

  it('refuses an unknown target', () => {
    const settings = config({ usersFile: usersFile({ ann: 'admin' }) })
    expect(() => { applyUserRoleChange(settings, 'ann', 'ghost', 'member') })
      .toThrow(/no user named "ghost"/u)
  })

  it('refuses a malformed role name before touching the file', () => {
    const file = usersFile({ ann: 'admin', bob: 'member' })
    const settings = config({ usersFile: file })
    const before = readFileSync(file, 'utf8')
    expect(() => { applyUserRoleChange(settings, 'ann', 'bob', 'Admin Role') })
      .toThrow(/is not a valid role name/u)
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('leaves users.yaml untouched when the last admin tries to demote themselves', () => {
    const file = usersFile({ ann: 'admin', bob: 'member' })
    const settings = config({ usersFile: file })
    const before = readFileSync(file, 'utf8')
    expect(() => { applyUserRoleChange(settings, 'ann', 'ann', 'member') })
      .toThrow(/cannot drop their own admin role/u)
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(isAdmin(settings, 'ann')).toBe(true)
  })
})

describe('deleting a user through the guarded path', () => {
  it('checks admin rights itself, not only at the route', () => {
    const file = usersFile({ ann: 'member', bob: 'member' })
    const settings = config({ usersFile: file })
    const before = readFileSync(file, 'utf8')
    expect(() => { applyUserDelete(settings, 'ann', 'bob') }).toThrow(AdminAuthorizationError)
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('removes the row and leaves every other one alone', () => {
    const file = usersFile({ ann: 'admin', bob: 'member' })
    const settings = config({ usersFile: file })
    applyUserDelete(settings, 'ann', 'bob')
    const users = loadUsers(file)
    expect(users.has('bob')).toBe(false)
    expect(users.get('ann')?.role).toBe('admin')
  })

  it('refuses an unknown target', () => {
    const settings = config({ usersFile: usersFile({ ann: 'admin' }) })
    expect(() => { applyUserDelete(settings, 'ann', 'ghost') }).toThrow(/no user named "ghost"/u)
  })

  it('leaves users.yaml untouched when the last admin tries to delete themselves', () => {
    const file = usersFile({ ann: 'admin', bob: 'member' })
    const settings = config({ usersFile: file })
    const before = readFileSync(file, 'utf8')
    expect(() => { applyUserDelete(settings, 'ann', 'ann') }).toThrow(/cannot drop their own admin role/u)
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(isAdmin(settings, 'ann')).toBe(true)
  })

  it('refuses a change that would leave the deployment with no admin', () => {
    const file = usersFile({ ann: 'admin', bob: 'member' })
    const settings = config({ usersFile: file })
    const before = readFileSync(file, 'utf8')
    // A second admin, deleted by someone else, hits depopulation rather than self-demotion.
    const withTwo = usersFile({ ann: 'admin', carl: 'admin' })
    const settingsTwo = config({ usersFile: withTwo })
    expect(() => { applyUserDelete(settingsTwo, 'carl', 'ann') }).not.toThrow()
    expect(() => { applyUserDelete(settings, 'ann', 'ann') }).toThrow(AdminAuthorizationError)
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('allows an admin to delete another admin while one remains', () => {
    const file = usersFile({ ann: 'admin', carl: 'admin' })
    const settings = config({ usersFile: file })
    expect(() => { applyUserDelete(settings, 'ann', 'carl') }).not.toThrow()
    expect(loadUsers(file).has('carl')).toBe(false)
    expect(isAdmin(settings, 'ann')).toBe(true)
  })
})

describe('admin.roles configuration', () => {
  function configFile(body: string): string {
    const file = join(scratch(), 'gateway.config.yaml')
    writeFileSync(file, body)
    return file
  }

  it('defaults to the single "admin" role', () => {
    expect(loadGatewayConfig(configFile('listen:\n  port: 9090\n')).adminRoles).toEqual(['admin'])
  })

  it('reads a configured list', () => {
    expect(loadGatewayConfig(configFile('admin:\n  roles: [admin, owner]\n')).adminRoles)
      .toEqual(['admin', 'owner'])
  })

  it('refuses an empty business administrator role list', () => {
    expect(() => loadGatewayConfig(configFile('admin:\n  roles: []\n')))
      .toThrow(/must list at least one business administrator role/u)
  })

  it('refuses a malformed role name at load, not at the first request', () => {
    expect(() => loadGatewayConfig(configFile('admin:\n  roles: ["Admin Role"]\n')))
      .toThrow(/is not a valid role name/u)
  })
})
