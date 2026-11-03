/**
 * The gateway's own login cookie. Same shape as the harness browser-session
 * cookie (packages/client/connection/src/browser-auth.ts) — an HMAC-SHA256
 * signature over a base64url JSON payload — with one addition that is the whole
 * point of this gateway: a subject.
 *
 * No `Secure` attribute: the LAN deployment is plain HTTP, and a Secure cookie
 * would simply never be sent back.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

/** Name of the gateway login cookie. */
export const GATEWAY_COOKIE = 'dsh-gw'

/** Cookie-name prefix the harness backends use; never forwarded to a browser. */
export const BACKEND_COOKIE_PREFIX = 'dsh-auth-'

const PAYLOAD_VERSION = 1
const SECRET_BYTES = 32
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/

/** Authenticated gateway session and its fixed lifetime. */
export interface SessionPayload {
  readonly version: typeof PAYLOAD_VERSION
  readonly user: string
  /** Account incarnation; absent only for a legacy account and its legacy cookie. */
  readonly sessionPrincipalId?: string
  readonly issuedAt: number
  readonly expiresAt: number
}

function encodeBase64Url(value: Uint8Array): string {
  return Buffer.from(value).toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

function decodeBase64Url(value: string): Buffer | undefined {
  if (!BASE64URL_PATTERN.test(value) || value.length % 4 === 1) return undefined
  const padding = '='.repeat((4 - value.length % 4) % 4)
  const decoded = Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/') + padding, 'base64')
  return encodeBase64Url(decoded) === value ? decoded : undefined
}

/**
 * Load the signing secret, creating it on first run.
 * @param file - absolute path of `gateway/.secret`.
 * @returns the 32-byte secret.
 */
export function loadOrCreateSecret(file: string): Buffer {
  try {
    const secret = decodeBase64Url(readFileSync(file, 'utf8').trim())
    if (secret !== undefined && secret.byteLength === SECRET_BYTES) return secret
    throw new Error(`gateway: ${file} does not hold a ${String(SECRET_BYTES)}-byte base64url secret; delete it to mint a new one`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const created = randomBytes(SECRET_BYTES)
  writeFileSync(file, `${encodeBase64Url(created)}\n`, { mode: 0o600 })
  return created
}

function signature(secret: Buffer, body: string): Buffer {
  return createHmac('sha256', secret).update(body).digest()
}

/** A freshly minted session cookie value and its absolute expiry. */
export interface MintedSession {
  /** Cookie value, `v1.<payload>.<signature>`. */
  readonly value: string
  /** Absolute expiry in epoch milliseconds. */
  readonly expiresAt: number
}

/**
 * Mint a signed session for one user.
 * @param secret - the signing secret.
 * @param user - login name to carry as the subject.
 * @param maxAgeMs - cookie lifetime.
 * @returns the cookie value and its expiry.
 */
export function mintSession(secret: Buffer, user: string, maxAgeMs: number, sessionPrincipalId?: string): MintedSession {
  const issuedAt = Date.now()
  const expiresAt = issuedAt + maxAgeMs
  const payload: SessionPayload = {
    version: PAYLOAD_VERSION,
    user,
    ...(sessionPrincipalId === undefined ? {} : { sessionPrincipalId }),
    issuedAt,
    expiresAt,
  }
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'))
  return { value: `v1.${body}.${encodeBase64Url(signature(secret, body))}`, expiresAt }
}

/**
 * Verify a session cookie value.
 * @param secret - the signing secret.
 * @param value - the raw cookie value.
 * @param maxAgeMs - the configured lifetime; a cookie claiming more is refused.
 * @returns the subject and signed lifetime when the signature and window both hold.
 */
export function verifySession(secret: Buffer, value: string, maxAgeMs: number): SessionPayload | undefined {
  const parts = value.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return undefined
  const [, body, encodedSignature] = parts
  if (body === undefined || encodedSignature === undefined) return undefined
  const actual = decodeBase64Url(encodedSignature)
  const expected = signature(secret, body)
  if (actual === undefined || actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) {
    return undefined
  }
  const bodyBytes = decodeBase64Url(body)
  if (bodyBytes === undefined) return undefined
  let decoded: unknown
  try {
    decoded = JSON.parse(bodyBytes.toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof decoded !== 'object' || decoded === null) return undefined
  const payload = decoded as Partial<SessionPayload>
  if (payload.version !== PAYLOAD_VERSION || typeof payload.user !== 'string') return undefined
  if (payload.sessionPrincipalId !== undefined
    && (typeof payload.sessionPrincipalId !== 'string' || payload.sessionPrincipalId.length === 0)) return undefined
  if (!Number.isSafeInteger(payload.issuedAt) || !Number.isSafeInteger(payload.expiresAt)) return undefined
  const { issuedAt = 0, expiresAt = 0 } = payload
  const now = Date.now()
  if (issuedAt > now || expiresAt <= now || expiresAt <= issuedAt || expiresAt - issuedAt > maxAgeMs) return undefined
  return {
    version: PAYLOAD_VERSION,
    user: payload.user,
    ...(payload.sessionPrincipalId === undefined ? {} : { sessionPrincipalId: payload.sessionPrincipalId }),
    issuedAt,
    expiresAt,
  }
}

/**
 * Read one cookie out of a Cookie header without implementing general decoding.
 * @param headerValue - the raw Cookie header, if any.
 * @param name - exact cookie name.
 * @returns the value, or undefined when absent.
 */
export function readCookie(headerValue: string | undefined, name: string): string | undefined {
  if (headerValue === undefined) return undefined
  for (const segment of headerValue.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1 || segment.slice(0, at).trim() !== name) continue
    return segment.slice(at + 1).trim()
  }
  return undefined
}

/**
 * Serialize the gateway session cookie.
 * @param session - the minted value and expiry.
 * @returns a Set-Cookie header value.
 */
export function serializeSessionCookie(session: MintedSession): string {
  const maxAgeSeconds = Math.floor((session.expiresAt - Date.now()) / 1000)
  return `${GATEWAY_COOKIE}=${session.value}; Max-Age=${String(maxAgeSeconds)}; Path=/; `
    + `Expires=${new Date(session.expiresAt).toUTCString()}; HttpOnly; SameSite=Strict`
}

/** Set-Cookie header value that clears the gateway session. */
export function clearedSessionCookie(): string {
  return `${GATEWAY_COOKIE}=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict`
}
