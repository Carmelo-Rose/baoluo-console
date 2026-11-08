/**
 * Bounded request-body reading, shared by every route that accepts a body.
 *
 * A body past the cap is not kept: buffered chunks are dropped and further
 * bytes are discarded. The socket stays open so the caller can answer 413.
 * Discarding stops after DISCARD_LIMIT extra bytes; the 413 response closes.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

const cachedBodies = new WeakMap<IncomingMessage, string>()

/** Body exceeded its cap. Callers answer with {@link sendPayloadTooLarge}. */
export const BODY_TOO_LARGE: unique symbol = Symbol('body too large')

/** Extra bytes drained after the cap before reading stops. */
const DISCARD_LIMIT = 1024 * 1024

export class PayloadTooLargeError extends Error {
  constructor() {
    super('payload too large')
    this.name = 'PayloadTooLargeError'
  }
}

/** Preserve the authenticated bytes for the existing management dispatcher. */
export function cacheBody(req: IncomingMessage, body: string): void {
  cachedBodies.set(req, body)
}

/** 413 JSON. `Connection: close` so a paused oversized upload cannot linger. */
export function sendPayloadTooLarge(res: ServerResponse): void {
  const payload = Buffer.from(JSON.stringify({ error: 'payload too large' }))
  res.writeHead(413, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(payload.length),
    connection: 'close',
  })
  res.end(payload)
}

/**
 * Read a request body, refusing anything past the cap.
 * @param req - the incoming request.
 * @param maxBytes - hard cap. Excess is discarded, not buffered.
 * @returns the body as text, {@link BODY_TOO_LARGE} when it was too large, or undefined on error.
 */
export function readBody(req: IncomingMessage, maxBytes: number): Promise<string | typeof BODY_TOO_LARGE | undefined> {
  const cached = cachedBodies.get(req)
  if (cached !== undefined) return Promise.resolve(Buffer.byteLength(cached) <= maxBytes ? cached : BODY_TOO_LARGE)
  return new Promise((settle) => {
    const chunks: Buffer[] = []
    let received = 0
    let settled = false
    const finish = (value: string | typeof BODY_TOO_LARGE | undefined): void => {
      if (settled) return
      settled = true
      chunks.length = 0
      settle(value)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      received += chunk.length
      if (received > maxBytes) {
        chunks.length = 0
        // ponytail: one global discard ceiling; a per-route cap if a caller needs a shorter drain
        if (received > maxBytes + DISCARD_LIMIT) {
          req.pause()
          finish(BODY_TOO_LARGE)
        }
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => {
      finish(received > maxBytes ? BODY_TOO_LARGE : Buffer.concat(chunks).toString('utf8'))
    })
    req.once('error', () => { finish(received > maxBytes ? BODY_TOO_LARGE : undefined) })
  })
}
