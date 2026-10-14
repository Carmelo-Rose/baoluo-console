/**
 * Bounded request-body reading, shared by the login form and the admin API.
 *
 * Both callers need the same property: a body that exceeds the cap destroys
 * the request rather than buffering it, because neither a login nor a
 * permission edit has any legitimate large form.
 */

import type { IncomingMessage } from 'node:http'
const cachedBodies = new WeakMap<IncomingMessage, string>()

/** Preserve the authenticated bytes for the existing management dispatcher. */
export function cacheBody(req: IncomingMessage, body: string): void {
  cachedBodies.set(req, body)
}

/**
 * Read a request body, refusing anything past the cap.
 * @param req - the incoming request.
 * @param maxBytes - hard cap; the request is destroyed once it is exceeded.
 * @returns the body as text, or undefined when it was too large or errored.
 */
export function readBody(req: IncomingMessage, maxBytes: number): Promise<string | undefined> {
  const cached = cachedBodies.get(req)
  if (cached !== undefined) return Promise.resolve(Buffer.byteLength(cached) <= maxBytes ? cached : undefined)
  return new Promise((settle) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        req.destroy()
        settle(undefined)
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => { settle(Buffer.concat(chunks).toString('utf8')) })
    req.once('error', () => { settle(undefined) })
  })
}
