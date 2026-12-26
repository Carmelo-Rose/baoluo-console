import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'

describe('release feature permissions', () => {
  it('uses only the authenticated account and refuses unresolved overlays', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-release-features-'))
    const usersFile = join(root, 'users.yaml')
    const member = join(root, 'member.yml')
    const admin = join(root, 'admin.yml')
    const featureCatalogFile = join(root, 'features.yaml')
    writeFileSync(usersFile, 'users:\n  - name: alice\n    role: admin\n  - name: bob\n    role: member\n')
    writeFileSync(featureCatalogFile, 'features:\n  - id: image2\n    kind: chip\n    name: Image2\n    rows: [ui-image2, tool-generate-image]\n')
    writeFileSync(member, '- id: ui-image2\n  disabled: true\n')
    writeFileSync(admin, '[]\n')
    const config = {
      listenHost: '127.0.0.1', listenPort: 0, tenantRoot: join(root, 'tenants'), usersFile,
      sessionMaxAgeMs: 86_400_000, defaultRole: 'member', adminRoles: ['admin'],
      featureCatalogFile, patches: [], rolePatches: { admin: [admin], member: [member] },
      consoleOverlayDir: '', consoleStateFile: join(root, 'state.yaml'), consoleSettingsFile: join(root, 'settings.yaml'),
    } as GatewayConfig
    const secret = Buffer.alloc(32, 11)
    const gateway = new Gateway(config, secret)
    try {
      await gateway.listen()
      const port = (gateway['server'].address() as AddressInfo).port
      const url = `http://127.0.0.1:${String(port)}/__gw/release-features`
      const read = (name: string): Promise<Response> => {
        const cookie = mintSession(secret, name, config.sessionMaxAgeMs)
        return fetch(url + '?user=alice', { headers: { cookie: `${GATEWAY_COOKIE}=${cookie.value}` }, redirect: 'manual' })
      }
      expect((await fetch(url, { redirect: 'manual' })).status).toBe(401)
      const allowed = await read('alice')
      expect(allowed.headers.get('cache-control')).toBe('no-store')
      expect(await allowed.json()).toEqual({ features: ['image2'] })
      expect(await (await read('bob')).json()).toEqual({ features: [] })
      writeFileSync(member, 'invalid: [\n')
      expect((await read('bob')).status).toBe(503)
    } finally {
      gateway['supervisor'].shutdown()
      gateway['server'].closeAllConnections()
      await new Promise<void>(resolve => { gateway['server'].close(() => { resolve() }) })
      rmSync(root, { recursive: true, force: true })
    }
  })
})
