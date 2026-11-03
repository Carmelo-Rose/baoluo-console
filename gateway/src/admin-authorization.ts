/**
 * Who may use the admin console, and the guards that keep the last one from
 * locking themselves out.
 *
 * WHY THIS IS ITS OWN MODULE. Every function here is called twice on a write
 * path: once by the route that accepts the request, and once by the function
 * that actually edits `users.yaml` or a generated overlay. A route added later
 * that forgets the first call still cannot get past the second. That is the
 * whole reason the checks live apart from the HTTP layer rather than inside it.
 *
 * WHAT THIS IS NOT. A security boundary. `gateway/src/bin.ts` explains why: one
 * Windows account backs every tenant, reads are unrestricted, traffic is plain
 * HTTP. This module governs what the product offers an operator through the
 * console, not what the operating system permits their agent to do.
 *
 * THE LOCKOUT PROBLEM. There is no bootstrap path back in. If the only holder
 * of an admin role loses it, `/__gw/admin` is unreachable for everyone until
 * somebody edits `users.yaml` on the server by hand. Three guards below make
 * that unreachable through the console, and `bin.ts adduser --role` is the
 * recovery channel that does not need the console at all.
 */

import type { IncomingHttpHeaders } from 'node:http'
import type { GatewayConfig } from './config.ts'
import { isConsoleAdmin } from './admin-principal.ts'
import { type GatewayUser, isValidRole, loadUsers, withRole, writeUsers } from './users.ts'

/** Why an admin-console request was refused, and the status that expresses it. */
export type AdminRefusal =
  /** The actor holds no admin role. Rendered as 404 so the console stays invisible to tenants. */
  | 'not-admin'
  /** A state-changing request whose origin could not be proven same-site. */
  | 'cross-origin'
  /** The change would leave the deployment with no admin at all. */
  | 'last-admin'
  /** The actor tried to drop their own admin role. */
  | 'self-demotion'
  /** The role is still referenced by configuration or still assigned to someone. */
  | 'role-in-use'

/** HTTP status each refusal is rendered as. */
const REFUSAL_STATUS: Readonly<Record<AdminRefusal, number>> = Object.freeze({
  // 404, not 403: a tenant who is not an admin must not learn the console exists.
  'not-admin': 404,
  'cross-origin': 403,
  'last-admin': 409,
  'self-demotion': 409,
  'role-in-use': 409,
})

/** A refused admin-console operation, carrying the status the route should send. */
export class AdminAuthorizationError extends Error {
  /** Which guard refused. */
  readonly refusal: AdminRefusal
  /** HTTP status for this refusal. */
  readonly status: number

  /**
   * @param refusal - which guard refused.
   * @param message - operator-facing explanation; never sent for `not-admin`.
   */
  constructor(refusal: AdminRefusal, message: string) {
    super(message)
    this.name = 'AdminAuthorizationError'
    this.refusal = refusal
    this.status = REFUSAL_STATUS[refusal]
  }
}

/**
 * The role a user row actually resolves to. A row without an explicit `role`
 * takes `harness.defaultRole`, which is the same resolution
 * {@link resolveRolePatches} performs when starting that tenant's backend —
 * the console must not disagree with the supervisor about who holds what.
 * @param config - resolved deployment settings.
 * @param user - the user row, or undefined for an unknown name.
 * @returns the effective role name, or undefined when the row does not exist.
 */
export function effectiveRole(config: GatewayConfig, user: GatewayUser | undefined): string | undefined {
  if (user === undefined) return undefined
  return user.role ?? config.defaultRole
}

/**
 * Whether one row of a given user table holds an admin role.
 * @param config - resolved deployment settings.
 * @param users - the table to judge against.
 * @param name - login name.
 * @returns true when that name's effective role is listed in `admin.roles`.
 */
export function isAdminIn(config: GatewayConfig, users: ReadonlyMap<string, GatewayUser>, name: string): boolean {
  const role = effectiveRole(config, users.get(name))
  return role !== undefined && config.adminRoles.includes(role)
}

/**
 * Every login name in a table that holds an admin role.
 * @param config - resolved deployment settings.
 * @param users - the table to scan.
 * @returns the admin login names, sorted, so messages read the same every time.
 */
export function adminNames(config: GatewayConfig, users: ReadonlyMap<string, GatewayUser>): string[] {
  return [...users.keys()].filter(name => isAdminIn(config, users, name)).sort()
}

/**
 * Whether a name is an admin right now. Reads `users.yaml` on every call
 * rather than trusting anything the caller carries: the session cookie holds
 * only a subject, deliberately, so that a role change takes effect on the next
 * request instead of at the user's next sign-in.
 * @param config - resolved deployment settings.
 * @param name - login name from the verified session cookie.
 * @returns true when that name currently holds an admin role.
 */
export function isAdmin(config: GatewayConfig, name: string): boolean {
  return isAdminIn(config, loadUsers(config.usersFile), name)
}

/**
 * Refuse the request unless the actor currently holds an admin role. Called by
 * the route AND by each function that writes, so an unguarded route cannot leak
 * a write path.
 * @param config - resolved deployment settings.
 * @param actor - login name from the verified session cookie.
 * @throws {AdminAuthorizationError} `not-admin` when they do not.
 */
export function assertAdmin(config: GatewayConfig, actor: string): void {
  if (isConsoleAdmin(actor)) return
  if (isAdmin(config, actor)) return
  throw new AdminAuthorizationError(
    'not-admin',
    `gateway admin: ${JSON.stringify(actor)} holds no role in admin.roles`,
  )
}

/** Request fields the same-origin check reads. */
type OriginHeaders = Pick<IncomingHttpHeaders, 'origin' | 'referer' | 'host'>

/** Methods that change nothing and therefore need no origin proof. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * The host a browser-supplied absolute URL points at.
 * @param value - an `Origin` or `Referer` header value.
 * @returns the `host` component, or undefined when the value is unusable —
 *   including the literal `null` a sandboxed document sends.
 */
function originHost(value: string | undefined): string | undefined {
  if (value === undefined || value === 'null') return undefined
  try {
    return new URL(value).host
  } catch {
    return undefined
  }
}

/**
 * Refuse a state-changing request that cannot be proven same-origin. The
 * `dsh-gw` cookie is already `SameSite=Strict`, so this is the second of two
 * independent barriers rather than the only one; it costs one header compare
 * and covers the case where a future change loosens the cookie.
 *
 * An absent `Origin` is refused rather than waved through: every browser sends
 * it on a non-safe cross-document request, so a missing one on a POST is not a
 * browser doing ordinary work.
 * @param headers - the incoming request headers.
 * @param method - the request method.
 * @throws {AdminAuthorizationError} `cross-origin` when the origin is absent,
 *   unparseable, or points somewhere other than the requested host.
 */
export function assertSameOrigin(headers: OriginHeaders, method: string): void {
  if (SAFE_METHODS.has(method.toUpperCase())) return
  const { host } = headers
  const claimed = originHost(headers.origin) ?? originHost(headers.referer)
  if (host !== undefined && claimed === host) return
  throw new AdminAuthorizationError(
    'cross-origin',
    `gateway admin: refusing a ${method} whose origin (${claimed ?? 'absent'})`
    + ` does not match the requested host (${host ?? 'absent'})`,
  )
}

/**
 * The three lockout guards, applied to a proposed replacement user table.
 *
 * Taking the whole proposed table rather than one field of one change is what
 * makes this hard to bypass: a mutation that cannot express itself as "the
 * table afterwards" cannot reach the writer, so a future bulk import or user
 * deletion is covered by construction instead of by remembering to add a case.
 *
 * @param config - resolved deployment settings.
 * @param before - the table as it is on disk now.
 * @param after - the table the caller proposes to write.
 * @param actor - login name performing the change.
 * @throws {AdminAuthorizationError} `self-demotion` when the actor would drop
 *   their own admin role, or `last-admin` when nobody would hold one.
 */
export function assertAdminSurvives(
  config: GatewayConfig,
  before: ReadonlyMap<string, GatewayUser>,
  after: ReadonlyMap<string, GatewayUser>,
  actor: string,
): void {
  // Console protects its own last administrator. Business roles cannot lock it out.
  if (isConsoleAdmin(actor)) return
  // Checked before the population count so that an operator demoting themselves
  // is told to ask a colleague, rather than being told the deployment would run
  // out of admins — which is true but not the useful half of the answer.
  if (isAdminIn(config, before, actor) && !isAdminIn(config, after, actor)) {
    throw new AdminAuthorizationError(
      'self-demotion',
      `gateway admin: ${JSON.stringify(actor)} cannot drop their own admin role;`
      + ' ask another admin to do it, so the console is never left without a way back in',
    )
  }
  if (adminNames(config, after).length > 0) return
  throw new AdminAuthorizationError(
    'last-admin',
    'gateway admin: refusing a change that would leave nobody holding a role in admin.roles'
    + ` (${config.adminRoles.join(', ')}); the console has no bootstrap path, so recovery would mean`
    + ` editing ${config.usersFile} on the server by hand`,
  )
}

/**
 * Change one person's entitlement role through the console.
 *
 * The second of the two gates: this calls {@link assertAdmin} itself rather
 * than trusting that the route did, so the check cannot be lost by adding a
 * route that forgets it. The unguarded primitive the CLI uses is
 * {@link upsertUser}, which must keep working when no admin exists yet.
 *
 * Nothing here restarts anything. The supervisor re-reads `users.yaml` when it
 * starts a tenant backend, so a role change reaches a person already running
 * only after their backend is stopped — the console has to say so and offer
 * that restart, or an operator will believe a saved change took effect.
 *
 * @param config - resolved deployment settings.
 * @param actor - login name from the verified session cookie.
 * @param target - login name whose role changes.
 * @param nextRole - the role to assign, or undefined to fall back to `defaultRole`.
 * @param consoleRoleBases - console-created roles mapped to the role each
 *   copies, i.e. {@link resolveRolePatches}'s second source of truth for
 *   which roles exist. Omitting it validates against `harness.rolePatches`
 *   only, which is correct for a deployment with no console-created roles.
 * @throws {AdminAuthorizationError} when the actor is not an admin, or when a
 *   lockout guard refuses.
 * @throws {Error} when the target does not exist, or the role is malformed or
 *   defined in neither `harness.rolePatches` nor `consoleRoleBases`.
 */
export function applyUserRoleChange(
  config: GatewayConfig,
  actor: string,
  target: string,
  nextRole: string | undefined,
  consoleRoleBases: ReadonlyMap<string, string> = new Map(),
): void {
  assertAdmin(config, actor)
  const before = loadUsers(config.usersFile)
  const row = before.get(target)
  if (row === undefined) throw new Error(`gateway admin: no user named ${JSON.stringify(target)}`)
  if (nextRole !== undefined && !isValidRole(nextRole)) {
    throw new Error(`gateway admin: ${JSON.stringify(nextRole)} is not a valid role name`)
  }
  // A role with no `harness.rolePatches` entry and no console-created base is
  // not a weaker role, it is a backend that refuses to start (see
  // resolveRolePatches, which accepts exactly these two sources — a role the
  // console created by copying another one is not in `harness.rolePatches` at
  // all). Catching the typo here is the difference between a rejected form
  // and a tenant who cannot log in. An empty `rolePatches` table means the
  // deployment predates roles entirely, and every tenant already runs the one
  // shared composition.
  const resolved = nextRole ?? config.defaultRole
  if (
    Object.keys(config.rolePatches).length > 0
    && config.rolePatches[resolved] === undefined
    && !consoleRoleBases.has(resolved)
  ) {
    const known = new Set([...Object.keys(config.rolePatches), ...consoleRoleBases.keys()])
    throw new Error(
      `gateway admin: role ${JSON.stringify(resolved)} has no harness.rolePatches entry;`
      + ` known roles are ${[...known].sort().join(', ')}`,
    )
  }

  const after = new Map(before)
  after.set(target, withRole(row, nextRole))
  assertAdminSurvives(config, before, after, actor)
  writeUsers(config.usersFile, after)
}

/**
 * Remove one person from users.yaml through the guarded path.
 *
 * This decides only whether the row may come out of the table — the same
 * lockout guard {@link applyUserRoleChange} uses, so deleting the last admin
 * or deleting yourself while you hold the only admin role is refused exactly
 * like demoting them would be. Everything the row owned outside users.yaml
 * (a running backend, the tenant directory, outstanding login links, luopan
 * recipient entries) is the caller's responsibility once this returns —
 * `admin-routes.ts` orchestrates that cleanup.
 * @param config - resolved deployment settings.
 * @param actor - login name from the verified session cookie.
 * @param target - login name to remove.
 * @throws {AdminAuthorizationError} when the actor is not an admin, or when a
 *   lockout guard refuses.
 * @throws {Error} when the target does not exist.
 */
export function applyUserDelete(config: GatewayConfig, actor: string, target: string): void {
  const before = loadUsers(config.usersFile)
  const after = prepareUserDelete(config, actor, target, before)
  writeUsers(config.usersFile, after)
}

/** Validate and prepare a user deletion without reading or writing any files. */
export function prepareUserDelete(
  config: GatewayConfig,
  actor: string,
  target: string,
  before: ReadonlyMap<string, GatewayUser>,
): Map<string, GatewayUser> {
  if (!isConsoleAdmin(actor) && !isAdminIn(config, before, actor)) {
    throw new AdminAuthorizationError(
      'not-admin',
      `gateway admin: ${JSON.stringify(actor)} holds no role in admin.roles`,
    )
  }
  if (!before.has(target)) throw new Error(`gateway admin: no user named ${JSON.stringify(target)}`)
  const after = new Map(before)
  after.delete(target)
  assertAdminSurvives(config, before, after, actor)
  return after
}

/** Everything that still points at a role, and therefore blocks deleting it. */
export interface RoleUsage {
  /** True when `admin.roles` still lists the role. */
  readonly referencedByAdminRoles: boolean
  /** True when `harness.defaultRole` is the role, making it every unset row's role. */
  readonly referencedByDefaultRole: boolean
  /** Login names whose effective role is this one, sorted. */
  readonly assignedTo: readonly string[]
}

/**
 * Find everything that still depends on a role.
 * @param config - resolved deployment settings.
 * @param users - the current user table.
 * @param role - the role being considered for deletion.
 * @returns each kind of reference found; all empty when the role is unused.
 */
export function findRoleUsage(
  config: GatewayConfig,
  users: ReadonlyMap<string, GatewayUser>,
  role: string,
): RoleUsage {
  return {
    referencedByAdminRoles: config.adminRoles.includes(role),
    referencedByDefaultRole: config.defaultRole === role,
    assignedTo: [...users.values()]
      .filter(user => effectiveRole(config, user) === role)
      .map(user => user.name)
      .sort(),
  }
}

/**
 * Refuse deleting a role anything still points at. `harness.rolePatches` treats
 * an unknown role as a hard failure — see {@link resolveRolePatches} — so
 * deleting one out from under a user does not degrade their entitlements, it
 * stops their backend from starting at all.
 * @param config - resolved deployment settings.
 * @param users - the current user table.
 * @param role - the role being deleted.
 * @throws {AdminAuthorizationError} `role-in-use` naming what still refers to it.
 */
export function assertRoleDeletable(
  config: GatewayConfig,
  users: ReadonlyMap<string, GatewayUser>,
  role: string,
): void {
  const usage = findRoleUsage(config, users, role)
  const reasons: string[] = []
  if (usage.referencedByAdminRoles) reasons.push('admin.roles still lists it')
  if (usage.referencedByDefaultRole) reasons.push('harness.defaultRole is set to it')
  if (usage.assignedTo.length > 0) reasons.push(`it is the effective role of ${usage.assignedTo.join(', ')}`)
  if (reasons.length === 0) return
  throw new AdminAuthorizationError(
    'role-in-use',
    `gateway admin: refusing to delete role ${JSON.stringify(role)} because ${reasons.join('; ')}.`
    + ' An unknown role stops that tenant\'s backend from starting rather than narrowing it,'
    + ' so the references have to go first',
  )
}
