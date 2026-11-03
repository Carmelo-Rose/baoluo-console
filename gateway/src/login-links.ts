/**
 * One-time login links: the password-free way in.
 *
 * An admin issues a link for a login name (console or `bin.ts link`), sends it
 * to that person over WeCom, and opening it on their computer signs them in.
 * The gateway cookie then lasts `session.maxAgeHours`, so a link is needed
 * again only after signing out or on a new browser.
 *
 * Only a SHA-256 of each token is stored, so reading the state file does not
 * hand out working links. A link is single-use and expires; issuing a new one
 * for the same person revokes the previous one. Consuming happens on POST
 * only: chat apps prefetch URLs for link previews, and a GET that consumed
 * the token would burn it before the person ever clicked.
 */

import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { GatewayConfig } from './config.ts'
import { DEFAULT_MEMBER_PASSWORD, captureUserSubject, ensureInitialPassword, requireCurrentUserSubject } from './users.ts'
import type { UserSubject } from './users.ts'

/** Path the link points at: GET shows a confirm page, POST consumes and signs in. */
export const LOGIN_LINK_PATH = '/__gw/link'

const TOKEN_BYTES = 32
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

interface StoredLink {
  readonly user: string
  readonly sessionPrincipalId?: string
  readonly expiresAt: number
}

/** The account incarnation a valid, unconsumed link will sign in as. */
export interface LoginLinkSubject {
  readonly user: string
  readonly sessionPrincipalId?: string
}

type LinkTable = Record<string, StoredLink>

/** A freshly issued link token. */
export interface IssuedLoginLink {
  /** The secret token; shown once, never stored. */
  readonly token: string
  /** Absolute expiry in epoch milliseconds. */
  readonly expiresAt: number
}

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function load(file: string): LinkTable {
  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const parsed: unknown = JSON.parse(content)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const table: LinkTable = {}
  const now = Date.now()
  for (const [hash, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null) continue
    const { user, sessionPrincipalId, expiresAt } = entry as Partial<StoredLink>
    // Expired rows are dropped on every read, so the file never grows unbounded.
    if (typeof user === 'string' && typeof expiresAt === 'number' && expiresAt > now
      && (sessionPrincipalId === undefined || (typeof sessionPrincipalId === 'string' && sessionPrincipalId !== ''))) {
      table[hash] = { user, expiresAt, ...(sessionPrincipalId === undefined ? {} : { sessionPrincipalId }) }
    }
  }
  return table
}

function save(file: string, table: LinkTable): void {
  const staging = `${file}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(staging, `${JSON.stringify(table, null, 2)}\n`, { mode: 0o600 })
  renameSync(staging, file)
}

/**
 * Issue a link for one user, revoking any link they still had outstanding.
 * @param config - resolved deployment settings.
 * @param user - login name the link signs in as.
 * @returns the token (to put in the URL) and its expiry.
 */
export function issueLoginLink(config: GatewayConfig, subject: UserSubject): IssuedLoginLink {
  const current = requireCurrentUserSubject(config.usersFile, subject)
  const { name: user, sessionPrincipalId } = current
  const table = load(config.loginLinksFile)
  for (const [hash, entry] of Object.entries(table)) {
    if (entry.user === user) delete table[hash]
  }
  const token = randomBytes(TOKEN_BYTES).toString('base64url')
  const expiresAt = Date.now() + config.loginLinkTtlMs
  table[digest(token)] = {
    user,
    ...(sessionPrincipalId === undefined ? {} : { sessionPrincipalId }),
    expiresAt,
  }
  save(config.loginLinksFile, table)
  return { token, expiresAt }
}

/**
 * Issue a one-time link and give password-free accounts the initial password 111111.
 * @param config - resolved deployment settings.
 * @param user - registered account name.
 * @returns the link and newly set plaintext password; null means an existing password was kept.
 */
export async function issueLoginCredentials(config: GatewayConfig, user: string): Promise<IssuedLoginLink & { initialPassword: string | null }> {
  const initialPassword = DEFAULT_MEMBER_PASSWORD
  const subject = captureUserSubject(config.usersFile, user)
  const initialized = await ensureInitialPassword(config.usersFile, subject, initialPassword)
  return {
    ...issueLoginLink(config, subject),
    initialPassword: initialized ? initialPassword : null,
  }
}

/**
 * The user a still-valid token would sign in as, without consuming it.
 * @param config - resolved deployment settings.
 * @param token - the token from the URL.
 * @returns the login name, or undefined for an unknown, used or expired token.
 */
export function peekLoginLink(config: GatewayConfig, token: string | null | undefined): LoginLinkSubject | undefined {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return undefined
  const entry = load(config.loginLinksFile)[digest(token)]
  return entry === undefined ? undefined : {
    user: entry.user,
    ...(entry.sessionPrincipalId === undefined ? {} : { sessionPrincipalId: entry.sessionPrincipalId }),
  }
}

/**
 * Revoke every outstanding link for one user, e.g. because their account was
 * just deleted. A no-op when none exist.
 * @param config - resolved deployment settings.
 * @param user - login name.
 */
export function revokeLoginLinks(config: GatewayConfig, user: string): void {
  const table = load(config.loginLinksFile)
  let changed = false
  for (const [hash, entry] of Object.entries(table)) {
    if (entry.user === user) { delete table[hash]; changed = true }
  }
  if (changed) save(config.loginLinksFile, table)
}

/**
 * Consume a token: it signs in exactly once.
 * @param config - resolved deployment settings.
 * @param token - the token from the confirm form.
 * @returns the login name, or undefined for an unknown, used or expired token.
 */
export function consumeLoginLink(config: GatewayConfig, token: string | null | undefined): LoginLinkSubject | undefined {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return undefined
  const table = load(config.loginLinksFile)
  const hash = digest(token)
  const entry = table[hash]
  if (entry === undefined) return undefined
  delete table[hash]
  save(config.loginLinksFile, table)
  return {
    user: entry.user,
    ...(entry.sessionPrincipalId === undefined ? {} : { sessionPrincipalId: entry.sessionPrincipalId }),
  }
}
