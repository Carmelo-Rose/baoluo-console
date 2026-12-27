import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { GatewayConfig } from '../src/config.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'
import { releaseMediaKind } from '../src/video-remake.ts'

describe('release feature permissions', () => {
  // The demonstration follows both the video feature and the actual submission
  // permission. Operator status alone never grants access to its media.
  it('protects remake demonstrations and rechecks permissions after backend startup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-gw-remake-features-'))
    const usersFile = join(root, 'users.yaml')
    const member = join(root, 'member.yml'), disabled = join(root, 'disabled.yml')
    const featureCatalogFile = join(root, 'features.yaml')
    const users = 'users:\n  - name: alice\n    role: member\n  - name: operator\n    role: member\n'
      + '  - name: blocked\n    role: disabled\n  - name: plain\n    role: member\n'
    writeFileSync(usersFile, users)
    writeFileSync(member, '[]\n')
    writeFileSync(disabled, '- id: video-remake\n  disabled: true\n')
    // A catalog ID named video-remake must never grant access on its own.
    writeFileSync(featureCatalogFile, 'features:\n  - id: generate-video\n    kind: tool\n    name: Video\n'
      + '    rows: [tool-generate-video, video-remake]\n  - id: video-remake\n    kind: tool\n'
      + '    name: Other\n    rows: [unrelated]\n')
    const config = {
      listenHost: '127.0.0.1', listenPort: 0, tenantRoot: join(root, 'tenants'), usersFile,
      sessionMaxAgeMs: 86_400_000, defaultRole: 'member', adminRoles: ['admin'],
      featureCatalogFile, patches: [], rolePatches: { member: [member], disabled: [disabled] },
      consoleOverlayDir: '', consoleStateFile: join(root, 'state.yaml'), consoleSettingsFile: join(root, 'settings.yaml'),
      videoRemake: { submitters: ['alice', 'blocked'], submitterRoles: [], operators: ['operator'],
        stateDir: join(root, 'state'), deliveryDir: join(root, 'delivery'), notificationTokenFile: join(root, 'notify'),
        maxSourceBytes: 1024, maxImageBytes: 1024, maxJobBytes: 2048 },
    } as GatewayConfig
    const seen: string[] = []
    const backend = createServer((req, res) => {
      seen.push(req.url ?? '')
      res.writeHead(req.headers.range ? 206 : 200, { 'cache-control': 'private, max-age=300', 'content-type': 'video/mp4' })
      res.end(req.method === 'HEAD' ? undefined : 'synthetic media')
    })
    await new Promise<void>(resolve => { backend.listen(0, '127.0.0.1', resolve) })
    const backendPort = (backend.address() as AddressInfo).port
    const secret = Buffer.alloc(32, 13)
    const gateway = new Gateway(config, secret)
    const supervisor = gateway['supervisor']
    const ready = vi.spyOn(supervisor, 'ensureReady').mockImplementation(async user => ({
      user, port: backendPort, home: root, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true,
    }))
    try {
      await gateway.listen()
      const origin = 'http://127.0.0.1:' + String((gateway['server'].address() as AddressInfo).port)
      const cookie = (name: string) => ({ cookie: GATEWAY_COOKIE + '=' + mintSession(secret, name, config.sessionMaxAgeMs).value })
      const media = '/release-media/2026-12-27/video-remake/demo.mp4'
      const features = (name: string) => fetch(origin + '/__gw/release-features', { headers: cookie(name) })
      const request = (name: string, path = media, method = 'GET', range = false) =>
        fetch(origin + path, { method, headers: { ...cookie(name), ...(range ? { range: 'bytes=0-2' } : {}) } })
      expect(await (await features('alice')).json()).toEqual({ features: ['generate-video', 'video-remake'] })
      for (const name of ['operator', 'blocked', 'plain']) {
        const ids = (await (await features(name)).json() as { features: string[] }).features
        expect(ids).not.toContain('video-remake')
        expect((await request(name)).status).toBe(403)
        expect((await request(name, media.replace('demo.mp4', 'cover.jpg'), 'HEAD')).status).toBe(403)
        expect((await request(name, media, 'GET', true)).status).toBe(403)
      }
      expect((await fetch(origin + media)).status).toBe(403)
      expect(seen).toEqual([])
      const allowed = await request('alice', media, 'GET', true)
      expect(allowed.status).toBe(206)
      expect(allowed.headers.get('cache-control')).toBe('private, no-store')
      expect((await request('alice', media, 'HEAD')).headers.get('cache-control')).toBe('private, no-store')
      writeFileSync(member, 'invalid: [\n')
      expect((await features('alice')).status).toBe(503)
      expect((await request('alice')).status).toBe(403)
      writeFileSync(member, '[]\n')
      ready.mockImplementationOnce(async user => {
        writeFileSync(usersFile, users.replace('name: alice', 'name: removed'))
        return { user, port: backendPort, home: root, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true }
      })
      expect((await request('alice')).status).toBe(403)
    } finally {
      ready.mockRestore()
      gateway.close()
      await gateway.awaitShutdown()
      backend.closeAllConnections()
      await new Promise<void>(resolve => { backend.close(() => resolve()) })
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects ambiguous release-media spellings and protects decoded remake names', () => {
    const kind = (path: string) => releaseMediaKind(path, new URL(path, 'http://gateway.invalid').pathname)
    expect(kind('/release-media/2026-12-27/%76ideo-remake/cover.jpg')).toBe('remake')
    for (const path of [
      '/release-media/2026-12-27/Video-remake/cover.jpg',
      '/release-media/2026-12-27/video-remake%2fcover.jpg',
      '/release-media/2026-12-27/video-remake/cover.jpg%3Asecret',
      '/%72elease-media/2026-12-27/video-remake/cover.jpg',
      '/x/../release-media/2026-12-27/video-remake/cover.jpg',
    ]) expect(kind(path)).toBe('invalid')
  })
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
      gateway.close()
      await gateway.awaitShutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
