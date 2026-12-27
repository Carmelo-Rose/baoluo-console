import { createHmac } from 'node:crypto'
import type { GatewayUser } from './users.ts'
import { accountSubject } from './account-homes.ts'

/** Separate browser history by account incarnation without exposing the cookie secret. */
export function historyIdentity(secret: Buffer, user: GatewayUser): { historyPrincipalId: string; historyKey: string } | undefined {
  const subject = accountSubject(user)
  if (subject === undefined) return undefined
  const derive = (purpose: string): string => createHmac('sha256', secret)
    .update(JSON.stringify(['dsh-browser-history-v1', purpose, ...subject]))
    .digest('base64url')
  return { historyPrincipalId: derive('principal'), historyKey: derive('encryption-key') }
}
