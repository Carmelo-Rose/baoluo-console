/**
 * In-memory bearer tokens for tenant report sharing.
 *
 * One token per login name, minted when that tenant's backend is launched and
 * kept only in this process. It is not written to disk. Authentication checks
 * the account incarnation (`sessionPrincipalId`): deleting the login name and
 * creating it again invalidates the previous token even if the child process
 * still holds the old value.
 */

import { createHash, randomBytes } from 'node:crypto'
import { loadUsers } from './users.ts'

/** 32 bytes, encoded without padding so the value is a single header token. */
const TOKEN_BYTES = 32

interface Grant {
  readonly name: string
  readonly token: string
  readonly hash: string
  readonly principal: string | undefined
}

const byName = new Map<string, Grant>()
const byHash = new Map<string, Grant>()

/** The account incarnation a launch should bind a token to, when the table can be read. */
export function userPrincipal(config: { usersFile?: string }, name: string): string | undefined {
  if (typeof config.usersFile !== 'string' || config.usersFile === '') return undefined
  try {
    return loadUsers(config.usersFile).get(name)?.sessionPrincipalId
  } catch {
    return undefined
  }
}

/** Drop the token for one login name. A later launch mints a new one. */
export function revokeShareToken(name: string): void {
  const grant = byName.get(name)
  if (grant === undefined) return
  byName.delete(name)
  byHash.delete(grant.hash)
}

/**
 * Mint a token for one launch and replace any previous token for that name.
 * @param name - login name.
 * @param principal - `sessionPrincipalId` at launch; a later change rejects this token.
 * @returns the bearer token handed to that launch only.
 */
export function issueShareToken(name: string, principal: string | undefined): string {
  const token = randomBytes(TOKEN_BYTES).toString('base64url')
  const hash = createHash('sha256').update(token).digest('hex')
  revokeShareToken(name)
  const grant: Grant = { name, token, hash, principal }
  byName.set(name, grant)
  byHash.set(hash, grant)
  return token
}

/** The live token when it still belongs to this incarnation; otherwise none. */
export function currentShareToken(name: string, principal: string | undefined): string | undefined {
  const grant = byName.get(name)
  if (grant === undefined || grant.principal !== principal) return undefined
  return grant.token
}

/** Reuse the current token, or mint one when this name has none for the incarnation. */
export function shareTokenFor(name: string, principal: string | undefined): string {
  return currentShareToken(name, principal) ?? issueShareToken(name, principal)
}

export interface ShareIdentity {
  readonly name: string
  readonly principal: string | undefined
}

/**
 * Resolve a bearer token to the login name it was minted for.
 * A missing user or a changed incarnation returns undefined and drops the grant.
 * @param presented - the raw bearer token.
 * @param usersFile - absolute path of users.yaml.
 */
export function authenticateShareToken(presented: string, usersFile: string): ShareIdentity | undefined {
  if (presented === '') return undefined
  const grant = byHash.get(createHash('sha256').update(presented).digest('hex'))
  if (grant === undefined) return undefined
  let principal: string | undefined
  let exists = false
  try {
    const user = loadUsers(usersFile).get(grant.name)
    exists = user !== undefined
    principal = user?.sessionPrincipalId
  } catch {
    return undefined
  }
  if (!exists || principal !== grant.principal) {
    revokeShareToken(grant.name)
    return undefined
  }
  return { name: grant.name, principal: grant.principal }
}
