import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'

const DAY_MS = 24 * 60 * 60 * 1000

describe('gateway upgrade sockets', () => {
  it('survives a client reset while the tenant backend is still starting', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-upgrade-'))
    const usersFile = join(root, 'users.yaml')
    writeFileSync(usersFile, 'users:\n  - name: jalen\n')
    const config = {
      listenHost: '127.0.0.1',
      listenPort: 0,
      tenantRoot: join(root, 'tenants'),
      usersFile,
      sessionMaxAgeMs: 30 * DAY_MS,
    } as GatewayConfig
    const secret = Buffer.alloc(32, 7)
    const gateway = new Gateway(config, secret)
    try {
      await gateway.listen()
      // The backend never becomes ready, like a tenant whose start is still running.
      let backendStarting!: () => void
      const starting = new Promise<void>((resolve) => { backendStarting = resolve })
      vi.spyOn(gateway['supervisor'], 'ensureReady').mockImplementation(() => {
        backendStarting()
        return new Promise(() => undefined)
      })
      // Registered after the gateway's own listener, so it sees the socket as the gateway left it.
      let errorListeners = -1
      const serverSideClosed = new Promise<void>((resolve) => {
        gateway['server'].once('upgrade', (_req, socket) => {
          errorListeners = socket.listenerCount('error')
          socket.once('close', () => { resolve() })
        })
      })
      const address = gateway['server'].address() as AddressInfo
      const cookie = mintSession(secret, 'jalen', 7 * DAY_MS)
      const client = connect(address.port, '127.0.0.1')
      client.on('error', () => undefined)
      client.write([
        'GET /api/remote.mux HTTP/1.1',
        'Host: 127.0.0.1',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        `Cookie: ${GATEWAY_COOKIE}=${cookie.value}`,
        '',
        '',
      ].join('\r\n'))
      await starting
      client.resetAndDestroy()
      await serverSideClosed

      // An unhandled ECONNRESET on the raw socket would have thrown by now and ended the process.
      expect(errorListeners).toBeGreaterThan(0)
      const alive = await fetch(`http://127.0.0.1:${String(address.port)}/__gw/login`)
      expect(alive.status).toBeLessThan(500)
    } finally {
      vi.restoreAllMocks()
      gateway['supervisor'].shutdown()
      gateway['server'].closeAllConnections()
      await new Promise<void>((resolve) => { gateway['server'].close(() => { resolve() }) })
      rmSync(root, { recursive: true, force: true })
    }
  })
})
