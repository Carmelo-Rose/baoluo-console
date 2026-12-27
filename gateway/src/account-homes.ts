import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { GatewayConfig } from './config.ts'
import type { GatewayUser } from './users.ts'

/** Keep the exact deployed finance and browser-history identity inputs. */
export function accountSubject(user: GatewayUser): string[] | undefined {
  // Legacy accounts have no incarnation UUID. Their salted verifier changes on
  // reset, which safely makes their old history inaccessible. A passwordless
  // legacy account has no safe incarnation identifier and must fail closed.
  const parts = user.password?.split('$')
  const salt = parts?.[4] ?? ''
  const safeLegacy = parts?.length === 6 && parts[0] === 'scrypt'
    && /^[A-Za-z0-9+/]{22}==$/.test(salt) && Buffer.from(salt, 'base64').length === 16
  return user.sessionPrincipalId === undefined
    ? !safeLegacy ? undefined : ['legacy', user.name, user.password!]
    : ['principal', user.name, user.sessionPrincipalId]
}

/** Derive a distinct storage namespace for each account incarnation. */
export function financeAccountKey(user: GatewayUser): string {
  const subject = accountSubject(user)
  if (subject === undefined) throw new Error('gateway: finance account has no safe incarnation identity')
  return createHash('sha256').update(JSON.stringify(['finance-home-v1', ...subject])).digest('hex')
}

export function financeHome(root: string, user: GatewayUser): string {
  return join(root, 'homes', financeAccountKey(user), user.name)
}

/** No role in this key: the natural-week quota follows the same account across roles. */
export function usageScope(config: GatewayConfig, user: GatewayUser): string | undefined {
  const subject = accountSubject(user)
  if (!subject) return undefined
  return createHash('sha256').update(JSON.stringify([
    'conversation-quota-v1', config.tenantRoot, config.financeRoot ?? null, ...subject,
  ])).digest('hex')
}

export function usageProjectionFile(config: GatewayConfig, user: GatewayUser): string | undefined {
  const scope = usageScope(config, user)
  return scope && join(dirname(config.consoleSettingsFile), 'conversation-quota', scope + '.json')
}
