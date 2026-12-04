/** Signed, same-origin destinations preserved through login and account switching. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { VIDEO_REMAKE_INBOX_PATH } from './video-remake.ts'
import { videoRemakeDailyDate } from './video-remake-jalen.ts'

/**
 * Accept only the report page coordinates, never an external redirect.
 * @param value - browser request URL.
 * @returns normalized report destination, or absence.
 */
export function reportDestination(value: string): string | undefined {
  if (!value.startsWith('/?') || value.includes('\\')) return undefined
  const url = new URL(value, 'http://gateway.invalid')
  const session = url.searchParams.get('session')
  const report = url.searchParams.get('report')
  if (session === null || !/^luopan-[a-z0-9-]+-\d{4}-\d{2}-\d{2}$/.test(session)
    || report === null || !/^[1-9]\d{0,8}$/.test(report)) return undefined
  return `/?${new URLSearchParams({ session, report })}`
}

/**
 * Sign a local return target for one gateway-session lifetime.
 * @param secret - gateway signing key.
 * @param destination - normalized report URL or a video-remake inbox path.
 * @param maxAgeMs - deployment session lifetime.
 * @returns signed form value.
 */
export function signLoginReturn(secret: Buffer, destination: string, maxAgeMs: number): string {
  const payload = Buffer.from(JSON.stringify({ destination, expires: Date.now() + maxAgeMs })).toString('base64url')
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`
}

/**
 * Verify a return target before displaying or redirecting to it.
 * @param secret - gateway signing key.
 * @param value - untrusted form or query value.
 * @returns local allowed URL, or absence for invalid or expired values.
 */
export function verifyLoginReturn(secret: Buffer, value: string | null): string | undefined {
  if (value === null || value.length > 2048) return undefined
  const parts = value.split('.')
  if (parts.length !== 2) return undefined
  const payload = parts[0]!
  const signature = Buffer.from(parts[1]!, 'base64url')
  const expected = createHmac('sha256', secret).update(payload).digest()
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) }
  catch (error) { return undefined /* Invalid signed payload is not a redirect. */ }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const { destination, expires } = parsed as Record<string, unknown>
  if (typeof destination !== 'string' || typeof expires !== 'number' || expires < Date.now()) return undefined
  return destination === VIDEO_REMAKE_INBOX_PATH || videoRemakeDailyDate(destination) !== undefined
    ? destination : reportDestination(destination)
}
