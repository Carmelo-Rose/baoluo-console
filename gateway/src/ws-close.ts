/**
 * Server-to-client WebSocket close frames written onto a raw upgraded socket.
 * The gateway relays WebSocket bytes without parsing them, so announcing a
 * deliberate restart means writing one RFC 6455 close frame by hand.
 */

/** RFC 6455 registry code 1012 "Service Restart": the peer is restarting and will be back shortly. */
export const SERVICE_RESTART_CLOSE_CODE = 1012

/** Largest close reason that still fits a control frame (125-byte payload minus the 2-byte code). */
const MAX_REASON_BYTES = 123

/**
 * Encode one unmasked close frame, the form a server sends.
 * @param code - close status code.
 * @param reason - short UTF-8 explanation, at most 123 bytes.
 * @returns the complete frame bytes.
 */
export function closeFrame(code: number, reason = ''): Buffer {
  const text = Buffer.from(reason, 'utf8')
  if (text.length > MAX_REASON_BYTES) throw new RangeError('gateway: WebSocket close reason exceeds 123 bytes')
  const frame = Buffer.alloc(4 + text.length)
  frame[0] = 0x88 // FIN + close opcode
  frame[1] = 2 + text.length
  frame.writeUInt16BE(code, 2)
  text.copy(frame, 4)
  return frame
}
