import { createHmac } from 'node:crypto'
import type { GatewayUser } from './users.ts'

/** Separate browser history by account incarnation without exposing the cookie secret. */
export function historyIdentity(secret: Buffer, user: GatewayUser): { historyPrincipalId: string; historyKey: string } | undefined {
  // Legacy accounts have no incarnation UUID. Their salted verifier changes on
  // reset, which safely makes their old history inaccessible. A passwordless
  // legacy account has no safe incarnation identifier and must fail closed.
  const parts = user.password?.split('$')
  const salt = parts?.[4] ?? ''
  const safeLegacy = parts?.length === 6 && parts[0] === 'scrypt'
    && /^[A-Za-z0-9+/]{22}==$/.test(salt) && Buffer.from(salt, 'base64').length === 16
  const subject = user.sessionPrincipalId === undefined
    ? !safeLegacy ? undefined : ['legacy', user.name, user.password!]
    : ['principal', user.name, user.sessionPrincipalId]
  if (subject === undefined) return undefined
  const derive = (purpose: string): string => createHmac('sha256', secret)
    .update(JSON.stringify(['dsh-browser-history-v1', purpose, ...subject]))
    .digest('base64url')
  return { historyPrincipalId: derive('principal'), historyKey: derive('encryption-key') }
}
