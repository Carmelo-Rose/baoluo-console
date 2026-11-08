/**
 * The local user table: gateway/users.yaml holding a name, an optional scrypt
 * hash, an optional display name, an optional entitlement role, and the stable
 * session principal for each account incarnation.
 * No directory service, no self-registration — an operator either runs
 * `adduser` and hands the password over, or issues a one-time login link
 * (login-links.ts), which also sets an initial password on a password-free row.
 */

import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import yaml from 'js-yaml'

/** scrypt cost parameters; 128 * N * r = 16 MiB, inside Node's default maxmem. */
const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEY_BYTES = 32
const SALT_BYTES = 16

/**
 * Names double as directory names under the tenant root and as the subject of
 * a signed cookie, so the character set is deliberately narrow: no separators,
 * no spaces, no Windows-reserved punctuation, no leading dot.
 */
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/

/**
 * Role names double as keys of the gateway's `harness.rolePatches` mapping, so
 * they carry the same narrow character set as login names: no separators, no
 * spaces, nothing a YAML key would have to quote.
 */
const ROLE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/

/** One row of the user table. */
export interface GatewayUser {
  /** Login name, also the tenant directory name. */
  readonly name: string
  /** Stable account incarnation, changed only when the name is deleted and recreated. */
  readonly sessionPrincipalId?: string
  /** Encoded scrypt verifier; absent for a link-only account, which cannot sign in with a password. */
  readonly password?: string
  /** Human name shown on gateway pages; the login name stays the stable tenant id. */
  readonly displayName?: string
  /** Entitlement role, resolved against `harness.rolePatches`; absent means the configured default role. */
  readonly role?: string
}

/** The identity fields used to reject writes that outlive an account incarnation. */
export interface UserSubject {
  readonly name: string
  readonly sessionPrincipalId?: string
}

/**
 * Capture the current account subject. The row's presence is part of the
 * comparison: an absent account cannot be treated as a newly created one.
 */
export function captureUserSubject(file: string, name: string): UserSubject {
  const user = loadUsers(file).get(name)
  if (user === undefined) throw new Error(`gateway users: no user named ${JSON.stringify(name)}`)
  return { name, ...(user.sessionPrincipalId === undefined ? {} : { sessionPrincipalId: user.sessionPrincipalId }) }
}

/** Return the current row only when it is still the captured account incarnation. */
export function requireCurrentUserSubject(file: string, expected: UserSubject): GatewayUser {
  const current = loadUsers(file).get(expected.name)
  if (current === undefined || current.sessionPrincipalId !== expected.sessionPrincipalId) {
    throw new Error(`gateway users: account changed while updating ${JSON.stringify(expected.name)}`)
  }
  return current
}

/**
 * Whether a login name is usable as both a cookie subject and a directory name.
 * @param name - the candidate name.
 * @returns true when the name is acceptable.
 */
export function isValidUsername(name: string): boolean {
  return USERNAME_PATTERN.test(name)
}

/**
 * Whether a role name is usable as a `harness.rolePatches` key.
 * @param role - the candidate role.
 * @returns true when the role is acceptable.
 */
export function isValidRole(role: string): boolean {
  return ROLE_PATTERN.test(role)
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolveKey, rejectKey) => {
    scrypt(password, salt, KEY_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (error, key) => {
      if (error) rejectKey(error)
      else resolveKey(key)
    })
  })
}

/**
 * Hash a password into the stored verifier format.
 * @param password - the plaintext, never persisted.
 * @returns `scrypt$N$r$p$<saltBase64>$<hashBase64>`.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  const key = await derive(password, salt)
  return [
    'scrypt', String(SCRYPT_N), String(SCRYPT_R), String(SCRYPT_P),
    salt.toString('base64'), key.toString('base64'),
  ].join('$')
}

/**
 * Verify a password against a stored verifier in constant time.
 * @param password - the submitted plaintext.
 * @param stored - the verifier from users.yaml.
 * @returns true only on an exact match of a well-formed verifier.
 */
export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
  if (stored === undefined) return false
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, rawN, rawR, rawP, rawSalt, rawHash] = parts
  const cost = { N: Number(rawN), r: Number(rawR), p: Number(rawP) }
  if (!Number.isInteger(cost.N) || !Number.isInteger(cost.r) || !Number.isInteger(cost.p)) return false
  if (cost.N < 1024 || cost.N > 1_048_576 || cost.r < 1 || cost.r > 32 || cost.p < 1 || cost.p > 16) return false
  const salt = Buffer.from(rawSalt ?? '', 'base64')
  const expected = Buffer.from(rawHash ?? '', 'base64')
  if (salt.byteLength === 0 || expected.byteLength === 0) return false
  const actual = await new Promise<Buffer | undefined>((resolveKey) => {
    scrypt(password, salt, expected.byteLength, cost, (error, key) => { resolveKey(error ? undefined : key) })
  })
  if (actual === undefined || actual.byteLength !== expected.byteLength) return false
  return timingSafeEqual(actual, expected)
}

function parseUsers(content: string, file: string): Map<string, GatewayUser> {
  const parsed: unknown = yaml.load(content)
  const rows = typeof parsed === 'object' && parsed !== null && 'users' in parsed
    ? (parsed as { users: unknown }).users
    : undefined
  if (rows === undefined || rows === null) return new Map()
  if (!Array.isArray(rows)) throw new Error(`gateway users: ${file} must declare a "users" list`)
  const users = new Map<string, GatewayUser>()
  for (const row of rows as unknown[]) {
    if (typeof row !== 'object' || row === null) throw new Error(`gateway users: ${file} has a non-mapping entry`)
    const { name, password, displayName, role, sessionPrincipalId } = row as {
      name?: unknown; password?: unknown; displayName?: unknown; role?: unknown; sessionPrincipalId?: unknown
    }
    if (typeof name !== 'string') throw new Error(`gateway users: ${file} entries need a string "name"`)
    if (password !== undefined && typeof password !== 'string') {
      throw new Error(`gateway users: ${JSON.stringify(name)} has a non-string "password"`)
    }
    if (displayName !== undefined && typeof displayName !== 'string') {
      throw new Error(`gateway users: ${JSON.stringify(name)} has a non-string "displayName"`)
    }
    if (!isValidUsername(name)) {
      throw new Error(`gateway users: ${JSON.stringify(name)} is not a valid login name (a-z, 0-9, dot, dash, underscore; max 32)`)
    }
    if (role !== undefined && typeof role !== 'string') {
      throw new Error(`gateway users: ${JSON.stringify(name)} has a non-string "role"`)
    }
    if (role !== undefined && !isValidRole(role)) {
      throw new Error(`gateway users: ${JSON.stringify(role)} is not a valid role name (a-z, 0-9, dot, dash, underscore; max 32)`)
    }
    if (sessionPrincipalId !== undefined && (typeof sessionPrincipalId !== 'string' || !isSessionPrincipalId(sessionPrincipalId))) {
      throw new Error(`gateway users: ${JSON.stringify(name)} has an invalid sessionPrincipalId`)
    }
    if (typeof sessionPrincipalId === 'string' && [...users.values()].some(user => user.sessionPrincipalId === sessionPrincipalId)) {
      throw new Error(`gateway users: duplicate sessionPrincipalId`)
    }
    users.set(name, withFields({ name }, { password, displayName, role, sessionPrincipalId }))
  }
  return users
}

/** Build a row, leaving out every field whose value is undefined. */
const SESSION_PRINCIPAL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

export function isSessionPrincipalId(value: string): boolean {
  return SESSION_PRINCIPAL_ID_PATTERN.test(value)
}

function withFields(
  base: { name: string },
  fields: {
    password?: string | undefined
    displayName?: string | undefined
    role?: string | undefined
    sessionPrincipalId?: string | undefined
  },
): GatewayUser {
  return {
    ...base,
    ...fields.sessionPrincipalId === undefined ? {} : { sessionPrincipalId: fields.sessionPrincipalId },
    ...fields.password === undefined ? {} : { password: fields.password },
    ...fields.displayName === undefined ? {} : { displayName: fields.displayName },
    ...fields.role === undefined ? {} : { role: fields.role },
  }
}

/**
 * Copy of a row with its role replaced; undefined clears it back to the default role.
 * @param row - the existing row.
 * @param role - the new role, or undefined.
 * @returns the updated row.
 */
export function withRole(row: GatewayUser, role: string | undefined): GatewayUser {
  return withFields({ name: row.name }, {
    password: row.password,
    displayName: row.displayName,
    role,
    sessionPrincipalId: row.sessionPrincipalId,
  })
}

/**
 * The name a gateway page shows for a login name.
 * @param users - the loaded table.
 * @param name - login name.
 * @returns `显示名（login）` when a display name is set, else the login name.
 */
export function labelOf(users: ReadonlyMap<string, GatewayUser>, name: string): string {
  const displayName = users.get(name)?.displayName
  return displayName === undefined || displayName === '' ? name : `${displayName}（${name}）`
}

/** Result of looking up a submitted account name or display name. */
export type LoginUser =
  | { readonly kind: 'found'; readonly user: GatewayUser }
  | { readonly kind: 'missing' | 'ambiguous' }

/**
 * Resolve an account name first, otherwise an exact, unique display name.
 * @param users - current user table.
 * @param input - submitted account name or display name; surrounding spaces are ignored.
 * @returns the canonical user, or a missing/ambiguous result.
 */
export function resolveLoginUser(users: ReadonlyMap<string, GatewayUser>, input: string): LoginUser {
  const name = input.trim()
  if (name === '') return { kind: 'missing' }
  const account = users.get(name)
  if (account !== undefined) return { kind: 'found', user: account }
  let matched: GatewayUser | undefined
  for (const user of users.values()) {
    if (user.displayName?.trim() !== name) continue
    if (matched !== undefined) return { kind: 'ambiguous' }
    matched = user
  }
  return matched === undefined ? { kind: 'missing' } : { kind: 'found', user: matched }
}

/**
 * Set an initial password only when a registered account has no verifier.
 * @param file - absolute path of users.yaml.
 * @param name - registered account name.
 * @param password - initial plaintext password to hash.
 * @returns whether the initial password was set; existing passwords are preserved.
 */
export async function ensureInitialPassword(file: string, expected: UserSubject, password: string): Promise<boolean> {
  const previous = requireCurrentUserSubject(file, expected)
  if (previous.password !== undefined) return false
  const verifier = await hashPassword(password)
  const users = loadUsers(file)
  const current = users.get(expected.name)
  if (current === undefined || current.sessionPrincipalId !== expected.sessionPrincipalId) {
    throw new Error(`gateway users: account changed while updating ${JSON.stringify(expected.name)}`)
  }
  if (current.password !== undefined) return false
  users.set(expected.name, { ...current, password: verifier })
  writeUsers(file, users)
  return true
}

/**
 * Read the user table. A missing file is an empty table, so the gateway can
 * start before anyone has been added.
 * @param file - absolute path of users.yaml.
 * @returns login name to row.
 */
export function loadUsers(file: string): Map<string, GatewayUser> {
  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
    throw new Error(`gateway users: cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return parseUsers(content, file)
}

/**
 * Rewrite the whole table. Extracted so every writer emits the same shape: the
 * file is regenerated from the parsed rows on each change, so a hand-added
 * comment does not survive a write and the format cannot drift between the CLI
 * and the admin console.
 * @param file - absolute path of users.yaml.
 * @param users - the complete table to persist.
 */
export function writeUsers(file: string, users: ReadonlyMap<string, GatewayUser>): void {
  const rows = [...users.values()].sort((left, right) => left.name.localeCompare(right.name))
  // displayName is free text (usually Chinese); a JSON string is a valid YAML
  // double-quoted scalar, so it round-trips without a YAML emitter.
  const body = rows.map(user => (
    `  - name: ${user.name}\n`
    + (user.sessionPrincipalId === undefined ? '' : `    sessionPrincipalId: ${user.sessionPrincipalId}\n`)
    + (user.displayName === undefined ? '' : `    displayName: ${JSON.stringify(user.displayName)}\n`)
    + (user.password === undefined ? '' : `    password: ${user.password}\n`)
    + (user.role === undefined ? '' : `    role: ${user.role}\n`)
  )).join('')
  writeFileSync(file, `# Gateway user table. Managed by \`bin.ts adduser\`; keep it out of git.\nusers:\n${body}`, { mode: 0o600 })
}

/**
 * Add or replace one user, preserving the rest of the table.
 *
 * This is the primitive the operator-side CLI writes through, and it carries no
 * admin check on purpose: `bin.ts adduser --role admin` is the recovery channel
 * that mints the first admin, and must keep working when no admin exists and
 * therefore nobody could authorize it. The console's own writer
 * (`applyUserRoleChange` in admin-authorization.ts) is the guarded path.
 * @param file - absolute path of users.yaml.
 * @param name - login name.
 * @param password - plaintext to hash.
 * @param role - entitlement role to set; omitted keeps whatever the row had.
 * @returns whether an existing row was replaced.
 */
export async function upsertUser(file: string, name: string, password: string, role?: string): Promise<boolean> {
  if (!isValidUsername(name)) {
    throw new Error(`gateway users: ${JSON.stringify(name)} is not a valid login name (a-z, 0-9, dot, dash, underscore; max 32)`)
  }
  if (role !== undefined && !isValidRole(role)) {
    throw new Error(`gateway users: ${JSON.stringify(role)} is not a valid role name (a-z, 0-9, dot, dash, underscore; max 32)`)
  }
  if (password.length < 8) throw new Error('gateway users: password must be at least 8 characters')
  const before = loadUsers(file)
  const previous = before.get(name)
  const replaced = previous !== undefined
  const expectedPrincipalId = previous?.sessionPrincipalId
  const verifier = await hashPassword(password)
  // Hashing yields to the event loop. Reload after it and compare incarnation
  // before changing anything, so deletion/recreation cannot inherit this write.
  const users = loadUsers(file)
  const current = users.get(name)
  if ((previous === undefined && current !== undefined)
    || (previous !== undefined && (current === undefined || current.sessionPrincipalId !== expectedPrincipalId))) {
    throw new Error(`gateway users: account changed while updating ${JSON.stringify(name)}`)
  }
  // Apply to the latest row so concurrent profile/role changes and updates to
  // other users survive the password hash operation.
  users.set(name, withFields({ name }, {
    password: verifier,
    displayName: current?.displayName,
    role: role ?? current?.role,
    sessionPrincipalId: current === undefined ? randomUUID() : current.sessionPrincipalId,
  }))
  writeUsers(file, users)
  return replaced
}

/** Fixed password used only for member initialization and explicit default resets. */
export const DEFAULT_MEMBER_PASSWORD = '111111'

/** Reset an existing member without relaxing ordinary password validation. */
export async function resetUserPasswordToDefault(file: string, name: string): Promise<void> {
  const expected = captureUserSubject(file, name)
  const verifier = await hashPassword(DEFAULT_MEMBER_PASSWORD)
  const users = loadUsers(file)
  const current = users.get(name)
  if (current === undefined || current.sessionPrincipalId !== expected.sessionPrincipalId) {
    throw new Error(`gateway users: account changed while updating ${JSON.stringify(name)}`)
  }
  users.set(name, { ...current, password: verifier })
  writeUsers(file, users)
}

/**
 * Add a link-only user, or update an existing row's display name and role.
 * An existing password is kept, so this never locks anybody out.
 * @param file - absolute path of users.yaml.
 * @param name - login name, also the tenant directory name.
 * @param changes - display name and role to set; omitted fields keep what the row had.
 * @returns whether the row already existed.
 */
export function ensureUser(file: string, name: string, changes: { displayName?: string; role?: string } = {}): boolean {
  if (!isValidUsername(name)) {
    throw new Error(`gateway users: ${JSON.stringify(name)} is not a valid login name (a-z, 0-9, dot, dash, underscore; max 32)`)
  }
  if (changes.role !== undefined && !isValidRole(changes.role)) {
    throw new Error(`gateway users: ${JSON.stringify(changes.role)} is not a valid role name (a-z, 0-9, dot, dash, underscore; max 32)`)
  }
  const displayName = changes.displayName?.trim()
  if (displayName !== undefined && displayName.length > 64) throw new Error('gateway users: display name must be at most 64 characters')
  const users = loadUsers(file)
  const previous = users.get(name)
  users.set(name, withFields({ name }, {
    password: previous?.password,
    displayName: displayName === undefined || displayName === '' ? previous?.displayName : displayName,
    role: changes.role ?? previous?.role,
    sessionPrincipalId: previous === undefined ? randomUUID() : previous.sessionPrincipalId,
  }))
  writeUsers(file, users)
  return previous !== undefined
}
