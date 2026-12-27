/**
 * Tests for the admin console's HTTP surface.
 *
 * The two properties that matter most here are negative ones: a non-admin must
 * get a response indistinguishable from any unserved path, and a state change
 * whose origin cannot be proven must not happen. Both are asserted on the
 * response a caller actually receives, not on an internal call.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { IncomingMessage, ServerResponse, type OutgoingHttpHeader, type OutgoingHttpHeaders } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleAdminRequest, isAdminPath } from '../src/admin-routes.ts'
import { resetTenantLifecycleForTests } from '../src/tenant-lifecycle.ts'
import { effectiveLuopan, effectiveReasoningEffort, effectiveTenantTemplate } from '../src/console-settings.ts'
import { modelProviderLaunch, modelProvidersFile, putModelProvider, syncModelCredentials } from '../src/model-providers.ts'
import { consumeLoginLink, issueLoginLink } from '../src/login-links.ts'
import { authenticateShareToken, issueShareToken } from '../src/share-token.ts'
import { captureUserSubject } from '../src/users.ts'
import * as tenantTemplate from '../src/tenant-template.ts'
import { loadUsers } from '../src/users.ts'
import { loadConsoleState, saveConsoleState } from '../src/admin-entitlements.ts'
import type { GatewayConfig } from '../src/config.ts'
import { Supervisor, tenantLaunch, launchSignature, type TenantBackend } from '../src/supervisor.ts'
import { assertTenantHomeClaim, provisionTenantHome } from '../src/tenant-template.ts'
import { isJsExpr, loadCordisYaml } from '../src/cordis-yaml.ts'

const roots: string[] = []

afterEach(() => {
  resetTenantLifecycleForTests()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const HOST = 'lan.example:9090'

it('hides publisher management from tenant sessions including business administrators', async () => {
  const config = deployment(ADMIN_AND_MEMBER)
  for (const user of ['ann', 'bob']) {
    expect((await call(config, user, request('GET', '/__gw/admin/api/storage'))).status).toBe(404)
    expect((await call(config, user, request('POST', '/__gw/admin/api/storage/actions', {
      origin: 'http://' + HOST, body: { action: 'index.refresh', target: 'products' },
    }))).status).toBe(404)
  }
})

const CATALOG = {
  keys: [{
    key: 'image2.model',
    group: 'media',
    groupName: 'Media',
    groupNameZh: '媒体',
    module: 'image2',
    moduleName: 'Image workbench',
    moduleNameZh: '图片工作台',
    axisName: 'Models',
    axisNameZh: '可用模型',
    valueKind: 'string',
    values: ['gpt-image-2.5'],
  }],
}

function deployment(users: string): GatewayConfig {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gw-routes-'))
  roots.push(root)
  mkdirSync(join(root, 'generated'), { recursive: true })

  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, users)
  const catalogFile = join(root, 'entitlement-catalog.json')
  writeFileSync(catalogFile, JSON.stringify(CATALOG))

  const shared = join(root, 'shared.cordis.patch.yml')
  writeFileSync(shared, [
    '- id: entitlement-policy',
    "  name: '@deepseek-ai/dsh-entitlement-policy'",
    '  config:',
    '    allow:',
    "      image2.model: ['gpt-image-2.5']",
    '',
  ].join('\n'))

  const memberOverlay = join(root, 'member.cordis.patch.yml')
  writeFileSync(memberOverlay, [
    '- id: entitlement-policy',
    "  name: '@deepseek-ai/dsh-entitlement-policy'",
    '  config:',
    '    allow:',
    "      image2.model: ['gpt-image-2.5']",
    '',
  ].join('\n'))
  const adminOverlay = join(root, 'admin.cordis.patch.yml')
  writeFileSync(adminOverlay, '[]\n')

  return {
    usersFile,
    entitlementCatalogFile: catalogFile,
    consoleStateFile: join(root, 'console-state.yaml'),
    auditFile: join(root, 'audit.jsonl'),
    loginLinksFile: join(root, 'login-links.json'),
    consoleSettingsFile: join(root, 'console-settings.yaml'),
    publishedDir: join(root, 'published'),
    tenantTemplate: '',
    luopan: {
      tokenFile: join(root, 'token'),
      lanes: { main: { recipients: [{ user: 'bob', workspace: '' }], scopePrefixes: ['video_order'] } },
    },
    loginLinkTtlMs: 3_600_000,
    consoleOverlayDir: join(root, 'generated'),
    featureCatalogFile: join(root, 'features.yaml'),
    patches: [shared],
    rolePatches: { admin: [adminOverlay], member: [memberOverlay] },
    defaultRole: 'member',
    adminRoles: ['admin'],
    listenHost: '0.0.0.0',
    listenPort: 9090,
    tenantRoot: join(root, 'tenants'),
    tempRoot: '',
    basePort: 31000,
    portSpan: 16,
    startupTimeoutMs: 30_000,
    idleTimeoutMs: 0,
    maxActiveBackends: 8,
    repoRoot: root,
    nodeExecutable: process.execPath,
    sessionMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
    secretFile: join(root, '.secret'),
  } as GatewayConfig
}

const ADMIN_AND_MEMBER = 'users:\n  - name: ann\n    password: x\n    role: admin\n'
  + '  - name: bob\n    password: x\n    role: member\n'

function request(method: string, url: string, options: { origin?: string; body?: unknown } = {}): IncomingMessage {
  const req = new IncomingMessage(new Socket())
  req.method = method
  req.url = url
  req.headers = {
    host: HOST,
    ...options.origin === undefined ? {} : { origin: options.origin },
  }
  if (options.body !== undefined) req.push(Buffer.from(JSON.stringify(options.body)))
  req.push(null)
  return req
}

/**
 * A real `ServerResponse` over an unconnected socket, with the writes recorded
 * rather than serialized, so nothing reaches a wire.
 */
class Recorder extends ServerResponse {
  status = 0
  override headersSent = false
  headers: Record<string, string> = {}
  body = ''

  constructor() {
    super(new IncomingMessage(new Socket()))
  }

  override writeHead(
    status: number,
    reasonOrHeaders?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
    headers?: OutgoingHttpHeaders | OutgoingHttpHeader[],
  ): this {
    this.status = status
    this.headersSent = true
    const record = typeof reasonOrHeaders === 'string' ? headers : reasonOrHeaders
    if (record !== undefined) Object.assign(this.headers, record)
    return this
  }

  override write(chunk: unknown): boolean {
    this.body += String(chunk)
    return true
  }

  override end(chunk?: unknown): this {
    if (chunk !== undefined) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    return this
  }

  json(): Record<string, unknown> {
    return JSON.parse(this.body) as Record<string, unknown>
  }
}

/**
 * A `Supervisor` whose pool is what the case names: nothing spawns, and a
 * restart only records the tenant it was asked to stop.
 */
class FakeSupervisor extends Supervisor {
  /** How many times the whole gateway was announced as restarting. */
  announced = 0

  constructor(config: GatewayConfig, private readonly pool: readonly TenantBackend[], private readonly restarts: string[]) {
    super(config)
  }

  override announceRestartAll(): number {
    this.announced += 1
    return 2
  }

  override get running(): readonly TenantBackend[] {
    return this.pool
  }

  override stopTenant(user: string): boolean {
    this.restarts.push(user)
    return true
  }
}

function supervisor(config: GatewayConfig, running: TenantBackend[] = [], stopped: string[] = []): Supervisor {
  return new FakeSupervisor(config, running, stopped)
}

async function call(
  config: GatewayConfig,
  user: string,
  req: IncomingMessage,
  pool: Supervisor = supervisor(config),
): Promise<Recorder> {
  const res = new Recorder()
  await handleAdminRequest(req, res, { config, supervisor: pool, user })
  return res
}

describe('path ownership', () => {
  it('claims the console and everything under it, and nothing else', () => {
    expect(isAdminPath('/__gw/admin')).toBe(true)
    expect(isAdminPath('/__gw/admin/api/roles')).toBe(true)
    expect(isAdminPath('/__gw/adminsomething')).toBe(false)
    expect(isAdminPath('/__gw/login')).toBe(false)
    expect(isAdminPath('/')).toBe(false)
  })
})

describe('a caller who is not an admin', () => {
  it('gets a 404 that does not mention the console', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'bob', request('GET', '/__gw/admin'))
    expect(res.status).toBe(404)
    expect(res.body).not.toMatch(/管理台/u)
    expect(res.body).not.toMatch(/admin/iu)
  })

  it('gets the same 404 from the API, not a JSON error that confirms it exists', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'bob', request('GET', '/__gw/admin/api/roles'))
    expect(res.status).toBe(404)
    expect(res.headers['content-type']).toMatch(/text\/html/u)
  })

  it('cannot write either', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'bob', request('POST', '/__gw/admin/api/roles', {
      origin: `http://${HOST}`,
      body: { name: 'intern', copyFrom: 'member' },
    }))
    expect(res.status).toBe(404)
    expect(() => readFileSync(config.consoleStateFile, 'utf8')).toThrow()
  })
})

describe('model provider settings', () => {
  const draft = { name: 'Mock Vendor', api: 'openai-completions', baseURL: 'https://mock.example/v1', models: ['mock-chat'], apiKey: 'fake-test-key-only' }

  it('saves a route for tenant model calls without exposing or overwriting its key', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const endpoint = '/__gw/admin/api/settings/model-providers'
    const added = await call(config, 'ann', request('POST', endpoint, { origin: `http://${HOST}`, body: draft }))
    expect(added.status).toBe(200)
    expect(added.body).not.toContain(draft.apiKey)
    const id = (added.json().provider as { id: string }).id
    const settings = await call(config, 'ann', request('GET', '/__gw/admin/api/settings'))
    expect(settings.body).not.toContain(draft.apiKey)
    expect((settings.json().modelProviders as { hasKey: boolean }[])[0]?.hasKey).toBe(true)
    expect(readFileSync(modelProvidersFile(config), 'utf8')).toContain(draft.apiKey)

    const duplicate = await call(config, 'ann', request('POST', endpoint, { origin: `http://${HOST}`, body: draft }))
    expect(duplicate.status).toBe(400)
    expect(duplicate.body).not.toContain(draft.apiKey)
    const edited = await call(config, 'ann', request('PUT', `${endpoint}/${id}`, { origin: `http://${HOST}`, body: { ...draft, name: 'Updated Vendor', apiKey: '' } }))
    expect(edited.status).toBe(200)
    expect(readFileSync(modelProvidersFile(config), 'utf8')).toContain(draft.apiKey)

    const launch = modelProviderLaunch(config)
    const patch = readFileSync(launch.patch!, 'utf8')
    expect(patch).toContain(id)
    expect(patch).toContain('mock-chat')
    expect(patch).not.toContain(draft.apiKey)
    const rows = loadCordisYaml(patch) as { id: string; config: { providers: Record<string, unknown> } }[]
    expect(rows[0]?.id).toBe('llm-pi-ai')
    expect(rows[0]?.config.providers[id]).toBeDefined()
    expect(JSON.stringify(launch.env)).not.toContain(draft.apiKey)
    const home = join(config.tenantRoot, 'bob')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  OTHER_KEY: preserved\nrecords:\n  llm-pi-ai/mock:\n    kind: api-key\n')
    syncModelCredentials(config, home)
    const credentials = readFileSync(join(home, '.credentials.yaml'), 'utf8')
    expect(credentials).toContain(draft.apiKey)
    expect(credentials).toContain('OTHER_KEY: preserved')
    expect(credentials).toContain('llm-pi-ai/mock')
    mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), '- id: llm-pi-ai\n  config:\n    providers:\n      user-route:\n        api: openai-completions\n        baseURL: !!js "process.env.USER_MODEL_BASE_URL || \'https://user.example/v1\'"\n        models:\n          - id: user-model\n')
    const record = { user: 'bob', home, port: 31001 }
    const managed = { workspacesRoot: join(home, 'workspaces'), scratchRoot: join(home, 'scratch'), retiredRoot: join(home, 'retired-workspaces') }
    const plan = tenantLaunch(config, record, managed, { rolePatches: [], isAdmin: false })
    const tenantPatch = join(home, 'baoluo-model-providers.cordis.patch.yml')
    expect(plan.args).toContain(tenantPatch)
    const tenantRows = loadCordisYaml(readFileSync(tenantPatch, 'utf8')) as { config: { providers: Record<string, unknown> } }[]
    expect(tenantRows[0]?.config.providers['user-route']).toBeDefined()
    expect(tenantRows[0]?.config.providers[id]).toBeDefined()
    expect(isJsExpr((tenantRows[0]?.config.providers['user-route'] as { baseURL: unknown }).baseURL)).toBe(true)
    expect(JSON.stringify(plan.env)).not.toContain(draft.apiKey)
    const signature = launchSignature(plan.args, plan.env)
    putModelProvider(config, 'ann', { ...draft, name: 'Updated Vendor', apiKey: 'rotated-test-key-only' }, id)
    const rotated = tenantLaunch(config, record, managed, { rolePatches: [], isAdmin: false })
    expect(launchSignature(rotated.args, rotated.env)).not.toBe(signature)
    const denied = await call(config, 'bob', request('POST', endpoint, { origin: `http://${HOST}`, body: draft }))
    expect(denied.status).toBe(404)
    expect(readFileSync(config.auditFile, 'utf8')).not.toContain(draft.apiKey)

    const deleted = await call(config, 'ann', request('DELETE', `${endpoint}/${id}`, { origin: `http://${HOST}` }))
    expect(deleted.status).toBe(200)
    expect(modelProviderLaunch(config).patch).toBeUndefined()
    syncModelCredentials(config, home)
    expect(readFileSync(join(home, '.credentials.yaml'), 'utf8')).not.toContain(draft.apiKey)
  })

  it('rejects malformed endpoints and model IDs before saving', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const endpoint = '/__gw/admin/api/settings/model-providers'
    for (const body of [
      { ...draft, baseURL: 'http://outside.example/v1' },
      { ...draft, baseURL: 'https://user:pass@mock.example/v1' },
      { ...draft, models: ['same', 'same'] },
    ]) {
      const response = await call(config, 'ann', request('POST', endpoint, { origin: `http://${HOST}`, body }))
      expect(response.status).toBe(400)
      expect(response.body).not.toContain(draft.apiKey)
    }
    expect(existsSync(modelProvidersFile(config))).toBe(false)
  })
})

describe('the admin check is re-read per request', () => {
  it('lets a promotion take effect without a new sign-in', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    expect((await call(config, 'bob', request('GET', '/__gw/admin'))).status).toBe(404)

    writeFileSync(config.usersFile, 'users:\n  - name: ann\n    password: x\n    role: admin\n'
      + '  - name: bob\n    password: x\n    role: admin\n')

    const res = await call(config, 'bob', request('GET', '/__gw/admin'))
    expect(res.status).toBe(200)
    expect(res.body).toMatch(/Baoluo 管理台/u)
  })
})

describe('the same-origin check', () => {
  it('refuses a state change from another origin', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('POST', '/__gw/admin/api/roles', {
      origin: 'http://evil.example',
      body: { name: 'intern', copyFrom: 'member' },
    }))
    expect(res.status).toBe(403)
    expect(() => readFileSync(config.consoleStateFile, 'utf8')).toThrow()
  })

  it('refuses a state change with no origin at all', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('POST', '/__gw/admin/api/roles', {
      body: { name: 'intern', copyFrom: 'member' },
    }))
    expect(res.status).toBe(403)
  })

  it('does not require an origin on a read', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    expect((await call(config, 'ann', request('GET', '/__gw/admin/api/status'))).status).toBe(200)
  })
})

describe('GET /api/roles', () => {
  it('returns the catalog and the data in one round trip', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const payload = (await call(config, 'ann', request('GET', '/__gw/admin/api/roles'))).json()
    expect((payload.catalog as { keys: unknown[] }).keys).toHaveLength(1)
    expect((payload.roles as { name: string }[]).map(role => role.name)).toEqual(['admin', 'member'])
    expect((payload.users as { name: string }[]).map(user => user.name)).toEqual(['ann', 'bob'])
    expect(payload.writable).toBe(true)
  })

  it('exposes only active primary and reference models as role options', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const primaryEntry = {
      ...CATALOG.keys[0],
      values: ['gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.5-sunburst', 'gpt-image-2.6', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'],
    }
    const referenceEntry = {
      ...primaryEntry,
      key: 'image2.referenceModel',
      values: ['gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.6', 'nano-banana-2-lite', 'nano-banana-2', 'nano-banana-2.1', 'nano-banana-3'],
    }
    writeFileSync(config.entitlementCatalogFile, JSON.stringify({ keys: [primaryEntry, referenceEntry] }))

    const payload = (await call(config, 'ann', request('GET', '/__gw/admin/api/roles'))).json()
    expect(payload.catalog).toEqual({
      keys: [
        { ...primaryEntry, values: ['gpt-image-2.5', 'gpt-image-2.5-sunburst', 'gpt-image-2.6', 'gpt-image-2.6-sunburst'] },
        { ...referenceEntry, values: ['gpt-image-2.5', 'gpt-image-2.6', 'nano-banana-2-lite', 'nano-banana-2.1', 'nano-banana-3'] },
      ],
    })
  })

  it('includes the shared tenant overlay in the per-key sources, not only the role layers', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const payload = (await call(config, 'ann', request('GET', '/__gw/admin/api/roles'))).json()
    const member = (payload.roles as { name: string; layers: { layer: string }[] }[])
      .find(role => role.name === 'member')
    expect(member?.layers.map(layer => layer.layer)).toEqual(['shared', 'role'])
  })

  it('reports the finance runtime base separately from the console copy base', async () => {
    const fixture = deployment(ADMIN_AND_MEMBER)
    const financeOverlay = join(fixture.consoleOverlayDir, 'finance-source.yml')
    writeFileSync(financeOverlay, '[]\n')
    const config = {
      ...fixture,
      financeRoleBase: 'member',
      rolePatches: { ...fixture.rolePatches, finance: [financeOverlay] },
    }
    saveConsoleState(config, { roles: [{ name: 'intern', base: 'finance', isProtected: false }] })

    const payload = (await call(config, 'ann', request('GET', '/__gw/admin/api/roles'))).json()
    const roles = payload.roles as { name: string; base?: string; inheritedFrom?: string; isProtected: boolean; layers: { file: string }[] }[]
    const finance = roles.find(role => role.name === 'finance')
    expect(finance).toMatchObject({ name: 'finance', isProtected: true, inheritedFrom: 'member' })
    expect(finance?.base).toBeUndefined()
    expect(finance?.layers.some(layer => layer.file === fixture.rolePatches.member?.[0])).toBe(true)
    expect(roles.find(role => role.name === 'intern')).toMatchObject({ base: 'finance', inheritedFrom: 'finance' })
    expect(roles.find(role => role.name === 'member')?.inheritedFrom).toBeUndefined()

    const deletion = await call(config, 'ann', request('DELETE', '/__gw/admin/api/roles/finance', { origin: `http://${HOST}` }))
    expect(deletion.status).toBeGreaterThanOrEqual(400)
    expect(String(deletion.json().error)).toMatch(/defined by harness.rolePatches/u)
  })

  it('does not infer inheritance for an explicitly configured finance role', async () => {
    const fixture = deployment(ADMIN_AND_MEMBER)
    const config = { ...fixture, rolePatches: { ...fixture.rolePatches, finance: [] } }
    const payload = (await call(config, 'ann', request('GET', '/__gw/admin/api/roles'))).json()
    const finance = (payload.roles as { name: string; inheritedFrom?: string }[]).find(role => role.name === 'finance')
    expect(finance?.inheritedFrom).toBeUndefined()
  })

  it('reports the console as read-only when no overlay directory is configured', async () => {
    const config = { ...deployment(ADMIN_AND_MEMBER), consoleOverlayDir: '' }
    const payload = (await call(config, 'ann', request('GET', '/__gw/admin/api/roles'))).json()
    expect(payload.writable).toBe(false)
  })

  it('counts how many people hold each role', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const payload = (await call(config, 'ann', request('GET', '/__gw/admin/api/roles'))).json()
    const roles = payload.roles as { name: string; holders: number }[]
    expect(roles.find(role => role.name === 'admin')?.holders).toBe(1)
    expect(roles.find(role => role.name === 'member')?.holders).toBe(1)
  })
})

describe('changing a user', () => {
  it('writes a role change and names what it affects', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/users/bob', {
      origin: `http://${HOST}`,
      body: { role: 'admin' },
    }))
    expect(res.status).toBe(200)
    expect(readFileSync(config.usersFile, 'utf8')).toMatch(/name: bob\n\s+password: x\n\s+role: admin/u)
  })

  it('refuses the last admin demoting themselves, and writes nothing', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const before = readFileSync(config.usersFile, 'utf8')
    const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/users/ann', {
      origin: `http://${HOST}`,
      body: { role: 'member' },
    }))
    expect(res.status).toBe(409)
    expect(String(res.json().error)).toMatch(/cannot drop their own admin role/u)
    expect(readFileSync(config.usersFile, 'utf8')).toBe(before)
  })

  it('records a password reset as not having revoked anything', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/users/bob', {
      origin: `http://${HOST}`,
      body: { password: 'correct horse battery staple' },
    }))
    expect(res.status).toBe(200)
    expect(readFileSync(config.auditFile, 'utf8')).toMatch(/existing sessions were NOT revoked/u)
  })

  it('refuses a body that changes nothing', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/users/bob', {
      origin: `http://${HOST}`,
      body: {},
    }))
    expect(res.status).toBe(400)
  })

  it('assigns a role the console created by copying another one', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const created = await call(config, 'ann', request('POST', '/__gw/admin/api/roles', {
      origin: `http://${HOST}`,
      body: { name: 'designer', copyFrom: 'member' },
    }))
    expect(created.status).toBe(200)

    const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/users/bob', {
      origin: `http://${HOST}`,
      body: { role: 'designer' },
    }))
    expect(res.status).toBe(200)
    expect(readFileSync(config.usersFile, 'utf8')).toMatch(/name: bob\n\s+password: x\n\s+role: designer/u)
  })
})

describe('deleting a user', () => {
  it('removes the row, stops any running backend, and erases the tenant directory', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const home = join(config.tenantRoot, 'bob')
    mkdirSync(join(home, 'workspaces'), { recursive: true })
    writeFileSync(join(home, 'workspaces', 'note.txt'), 'hi')
    const stopped: string[] = []
    const res = await call(
      config, 'ann', request('DELETE', '/__gw/admin/api/users/bob', { origin: `http://${HOST}` }),
      supervisor(config, [], stopped),
    )
    expect(res.status).toBe(200)
    expect(loadUsers(config.usersFile).has('bob')).toBe(false)
    expect(stopped).toEqual(['bob'])
    expect(existsSync(home)).toBe(false)
    expect((res.json().done as string[])).toContain('租户目录已删除')
  })

  it('recreates the same login on a new home that has none of the deleted copy', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const home = join(config.tenantRoot, 'bob')
    const copy = join(home, 'received', 'report.json')
    mkdirSync(join(home, 'received'), { recursive: true })
    writeFileSync(copy, 'old-copy')
    const deleted = await call(config, 'ann', request('DELETE', '/__gw/admin/api/users/bob', { origin: `http://${HOST}` }))
    expect(deleted.status).toBe(200)
    expect(existsSync(copy)).toBe(false)

    const created = await call(config, 'ann', request('POST', '/__gw/admin/api/users', {
      origin: `http://${HOST}`,
      body: { users: [{ name: 'bob' }] },
    }))
    expect(created.status).toBe(200)
    expect((created.json().results as { ok: boolean }[])[0]?.ok).toBe(true)
    expect(existsSync(copy)).toBe(false)

    const template = join(config.repoRoot, 'template')
    mkdirSync(template)
    writeFileSync(join(template, 'profile.yaml'), 'fresh\n')
    expect(provisionTenantHome(template, home)).toBe(true)
    expect(readFileSync(join(home, 'profile.yaml'), 'utf8')).toBe('fresh\n')
    expect(existsSync(copy)).toBe(false)
  })

  it('refuses to recreate or launch a name whose home delete failed', async () => {
    const config = deployment(principals())
    const home = join(config.tenantRoot, 'bob')
    const copy = join(home, 'received', 'report.json')
    mkdirSync(join(home, 'received'), { recursive: true })
    writeFileSync(copy, 'old-copy')
    const subject = captureUserSubject(config.usersFile, 'bob')
    const { token } = issueLoginLink(config, subject)
    const share = issueShareToken('bob', subject.sessionPrincipalId)
    const failDelete = vi.spyOn(tenantTemplate, 'deleteTenantHome').mockImplementation(target => {
      rmSync(join(target, 'received', 'report.json'), { force: true })
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    })
    try {
      const deleted = await call(config, 'ann', request('DELETE', '/__gw/admin/api/users/bob', { origin: `http://${HOST}` }))
      expect(deleted.status).toBe(200)
      const body = deleted.json()
      const warnings = body.warnings as string[]
      expect(body.ok === false || warnings.length > 0).toBe(true)
      expect(warnings.join('\n')).toMatch(/租户目录删除失败/u)
      expect(existsSync(home)).toBe(true)
      expect(existsSync(join(config.tenantRoot, '.home-delete-failed-bob'))).toBe(true)
      expect(existsSync(join(config.tenantRoot, '.login-deleted-bob'))).toBe(true)
      expect(loadUsers(config.usersFile).has('bob')).toBe(false)
      expect(loadUsers(config.usersFile).get('bob')?.sessionPrincipalId).toBeUndefined()
      expect(authenticateShareToken(share, config.usersFile)).toBeUndefined()
      expect(consumeLoginLink(config, token)).toBeUndefined()
    } finally {
      failDelete.mockRestore()
    }

    const created = await call(config, 'ann', request('POST', '/__gw/admin/api/users', {
      origin: `http://${HOST}`,
      body: { users: [{ name: 'bob' }] },
    }))
    expect(created.status).toBe(200)
    expect((created.json().results as { name: string, ok: boolean, error?: string }[])[0]).toMatchObject({
      name: 'bob',
      ok: false,
      error: '租户目录上次删除失败，不能重建同名账号',
    })
    expect(loadUsers(config.usersFile).has('bob')).toBe(false)
    expect(existsSync(home)).toBe(true)
    expect(existsSync(join(config.tenantRoot, '.home-delete-failed-bob'))).toBe(true)

    const pool = new Supervisor(config)
    try {
      await expect(pool.ensureReady('bob')).rejects.toThrow(/refusing to start bob: the previous home could not be deleted/u)
    } finally {
      pool.shutdown()
    }
    expect(existsSync(home)).toBe(true)
    expect(existsSync(join(config.tenantRoot, '.home-delete-failed-bob'))).toBe(true)

    rmSync(home, { recursive: true, force: true })
    const recovered = await call(config, 'ann', request('POST', '/__gw/admin/api/users', {
      origin: `http://${HOST}`,
      body: { users: [{ name: 'bob' }] },
    }))
    expect((recovered.json().results as { ok: boolean }[])[0]?.ok).toBe(true)
    expect(existsSync(copy)).toBe(false)
    expect(existsSync(join(config.tenantRoot, '.home-delete-failed-bob'))).toBe(false)
  })

  it('revokes any outstanding login link for the deleted user', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const { token } = issueLoginLink(config, captureUserSubject(config.usersFile, 'bob'))
    const res = await call(config, 'ann', request('DELETE', '/__gw/admin/api/users/bob', { origin: `http://${HOST}` }))
    expect(res.status).toBe(200)
    expect(consumeLoginLink(config, token)).toBeUndefined()
  })

  it('drops the deleted user from console-owned luopan recipients', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/luopan/main', {
      origin: `http://${HOST}`,
      body: { recipients: [{ user: 'bob', workspaceName: '' }] },
    }))
    expect(effectiveLuopan(config)?.lanes.main?.recipients.map(recipient => recipient.user)).toEqual(['bob'])
    const res = await call(config, 'ann', request('DELETE', '/__gw/admin/api/users/bob', { origin: `http://${HOST}` }))
    expect(res.status).toBe(200)
    expect(effectiveLuopan(config)?.lanes.main?.recipients.map(recipient => recipient.user)).toEqual([])
  })

  it('refuses the last admin deleting themselves, and writes nothing', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const before = readFileSync(config.usersFile, 'utf8')
    const res = await call(config, 'ann', request('DELETE', '/__gw/admin/api/users/ann', { origin: `http://${HOST}` }))
    expect(res.status).toBe(409)
    expect(String(res.json().error)).toMatch(/cannot drop their own admin role/u)
    expect(readFileSync(config.usersFile, 'utf8')).toBe(before)
  })

  it('refuses a non-admin actor as 404, same as any unserved path', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'bob', request('DELETE', '/__gw/admin/api/users/ann', { origin: `http://${HOST}` }))
    expect(res.status).toBe(404)
  })
})

describe('writing entitlements through the API', () => {
  it('writes the overlay and lists who has to be restarted', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/roles/member', {
      origin: `http://${HOST}`,
      body: { allow: { 'image2.model': ['gpt-image-2.5'] }, dailyLimits: {} },
    }))
    expect(res.status).toBe(200)
    expect(res.json().affected).toEqual(['bob'])
    expect(readFileSync(join(config.consoleOverlayDir, 'member.cordis.patch.yml'), 'utf8'))
      .toMatch(/entitlement-policy/u)
  })

  it('surfaces a validation failure as a 400 naming the field', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/roles/member', {
      origin: `http://${HOST}`,
      body: { allow: { 'image2.model': ['gpt-image-9.0'] }, dailyLimits: {} },
    }))
    expect(res.status).toBe(400)
    expect(String(res.json().error)).toMatch(/allow\.image2\.model/u)
  })

  it('refuses a body whose fields are not the draft shape, and writes nothing', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    for (const body of [
      { allow: 'gpt-image-2.5', dailyLimits: {} },
      { allow: { 'image2.model': 'gpt-image-2.5' }, dailyLimits: {} },
      { allow: { 'image2.model': [null] }, dailyLimits: {} },
      { dailyLimits: {} },
      { allow: {}, dailyLimits: { 'image2.model': { 'gpt-image-2.5': '5' } } },
      { allow: {}, dailyLimits: {}, resetTimezone: 480 },
    ]) {
      const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/roles/member', {
        origin: `http://${HOST}`,
        body,
      }))
      expect(res.status).toBe(400)
      expect(String(res.json().error)).toMatch(/a draft needs "allow"/u)
    }
    expect(() => readFileSync(join(config.consoleOverlayDir, 'member.cordis.patch.yml'), 'utf8')).toThrow()
  })

  it('refuses a role write that carries no body', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/roles/member', {
      origin: `http://${HOST}`,
    }))
    expect(res.status).toBe(400)
    expect(String(res.json().error)).toMatch(/a JSON body is required/u)
  })
})

describe('importing a roster and issuing login links', () => {
  it('adds every good row and reports the bad ones without stopping', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('POST', '/__gw/admin/api/users', {
      origin: `http://${HOST}`,
      body: {
        users: [
          { name: 'zhangsan', displayName: '张三', role: 'admin' },
          { name: 'bob' },
          { name: 'carol', role: 'nope' },
          { name: '李四' },
          { name: 'lisi', displayName: '李四' },
        ],
      },
    }))
    expect(res.status).toBe(200)
    expect((res.json().results as { name: string; ok: boolean }[]).map(result => [result.name, result.ok])).toEqual([
      ['zhangsan', true], ['bob', false], ['carol', false], ['李四', false], ['lisi', true],
    ])
    const users = loadUsers(config.usersFile)
    expect(users.get('zhangsan')).toEqual({ name: 'zhangsan', displayName: '张三', role: 'admin', sessionPrincipalId: expect.any(String) })
    expect(users.get('lisi')).toEqual({ name: 'lisi', displayName: '李四', sessionPrincipalId: expect.any(String) })
    // A refused role never leaves a half-added row behind.
    expect(users.has('carol')).toBe(false)
    expect(readFileSync(config.auditFile, 'utf8')).toMatch(/user\.create/u)
  })

  it('returns one link per person on the Host the admin used, each signing in once', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('POST', '/__gw/admin/api/login-links', {
      origin: `http://${HOST}`,
      body: { names: ['bob', 'ann', 'bob'] },
    }))
    expect(res.status).toBe(200)
    const links = res.json().links as { name: string; url: string }[]
    expect(links.map(link => link.name)).toEqual(['bob', 'ann'])
    for (const link of links) {
      const url = new URL(link.url)
      expect(url.host).toBe(HOST)
      expect(url.pathname).toBe('/__gw/link')
      expect(consumeLoginLink(config, url.searchParams.get('t'))).toEqual({ user: link.name })
    }
    expect(readFileSync(config.auditFile, 'utf8')).toMatch(/user\.link/u)
  })

  it('issues nothing when any name is unknown', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('POST', '/__gw/admin/api/login-links', {
      origin: `http://${HOST}`,
      body: { names: ['bob', 'ghost'] },
    }))
    expect(res.status).toBe(400)
    expect(String(res.json().error)).toContain('ghost')
  })

  it('is not available to a non-admin', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'bob', request('POST', '/__gw/admin/api/login-links', {
      origin: `http://${HOST}`,
      body: { names: ['bob'] },
    }))
    expect(res.status).toBe(404)
  })
})

describe('console-owned settings', () => {
  it('reports each value and where it comes from', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('GET', '/__gw/admin/api/settings'))
    expect(res.status).toBe(200)
    const body = res.json() as { template: { path: string; source: string }; luopan: { enabled: boolean; lanes: { name: string; source: string; recipients: { user: string }[] }[] } }
    expect(body.template).toMatchObject({ path: '', source: 'config' })
    expect(body.luopan.enabled).toBe(true)
    expect(body.luopan.lanes[0]).toMatchObject({ name: 'main', source: 'config', recipients: [{ user: 'bob' }] })
  })

  it('sets a template directory, refuses a missing one, and reverts to the config file', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const template = join(config.repoRoot, '_template')
    mkdirSync(template)
    writeFileSync(join(template, 'settings.yaml'), 'a: 1\n')
    const missing = await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/template', {
      origin: `http://${HOST}`, body: { path: join(config.repoRoot, 'nope') },
    }))
    expect(missing.status).toBe(400)
    const saved = await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/template', {
      origin: `http://${HOST}`, body: { path: template },
    }))
    expect(saved.status).toBe(200)
    expect(effectiveTenantTemplate(config)).toBe(template)
    const shown = (await call(config, 'ann', request('GET', '/__gw/admin/api/settings'))).json() as { template: { source: string; summary: { copied: string[] } } }
    expect(shown.template.source).toBe('console')
    expect(shown.template.summary.copied).toEqual(['settings.yaml'])
    await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/template', { origin: `http://${HOST}`, body: { path: null } }))
    expect(effectiveTenantTemplate(config)).toBe('')
    expect(readFileSync(config.auditFile, 'utf8')).toMatch(/settings\.template/u)
  })

  it('sets the tenant thinking effort, stores nothing for high, refuses other values, and survives other edits', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const put = (effort: unknown) => call(config, 'ann', request('PUT', '/__gw/admin/api/settings/reasoning', {
      origin: `http://${HOST}`, body: { effort },
    }))
    const shown = async () => ((await call(config, 'ann', request('GET', '/__gw/admin/api/settings'))).json() as { reasoning: { effort: string; source: string; choices: string[] } }).reasoning
    expect(await shown()).toEqual({ effort: 'high', source: 'default', choices: ['off', 'low', 'high', 'max'] })

    expect((await put('medium')).status).toBe(400)
    expect((await put('low')).status).toBe(200)
    expect(effectiveReasoningEffort(config)).toBe('low')
    expect(await shown()).toMatchObject({ effort: 'low', source: 'console' })

    // Every console-settings writer rewrites the whole file; a template or lane edit must keep the effort.
    await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/template', { origin: `http://${HOST}`, body: { path: '' } }))
    await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/luopan/main', { origin: `http://${HOST}`, body: { recipients: null } }))
    expect(effectiveReasoningEffort(config)).toBe('low')

    // Choosing DeepSeek's default clears the field instead of storing it, and keeps the other fields.
    expect((await put('high')).status).toBe(200)
    expect(effectiveReasoningEffort(config)).toBeUndefined()
    expect(readFileSync(config.consoleSettingsFile, 'utf8')).not.toMatch(/reasoningEffort/u)
    expect(readFileSync(config.consoleSettingsFile, 'utf8')).toMatch(/tenantTemplate/u)
    expect((await put('max')).status).toBe(200)
    expect((await put(null)).status).toBe(200)
    expect(await shown()).toMatchObject({ effort: 'high', source: 'default' })
    expect(readFileSync(config.auditFile, 'utf8')).toMatch(/settings\.reasoning.*low → high/u)
  })

  it('records randomMode and randomSkin in hero-effects audit entries', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const response = await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/hero-effects', {
      origin: `http://${HOST}`,
      body: {
        enabled: true,
        showWordmark: true,
        showGlow: true,
        showGarland: false,
        showSnow: true,
        locked: false,
        logoMode: 'always3d',
        randomLogoMode: true,
        logoSkin: 'christmas3d',
        randomLogoSkin: true,
        ambience: 'festive',
        renderEngine: 'auto',
      },
    }))
    expect(response.status).toBe(200)
    const audit = readFileSync(config.auditFile, 'utf8')
    expect(audit).toMatch(/settings\.hero-effects/u)
    expect(audit).toMatch(/randomMode=true/u)
    expect(audit).toMatch(/randomSkin=true/u)
  })

  it('refuses a thinking-effort change from a non-administrator', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'bob', request('PUT', '/__gw/admin/api/settings/reasoning', { origin: `http://${HOST}`, body: { effort: 'off' } }))
    expect(res.status).toBe(404)
    expect(effectiveReasoningEffort(config)).toBeUndefined()
  })

  it('sets a lane\u2019s recipients with workspace folder names, refuses unknown people, and reverts', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const refused = await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/luopan/main', {
      origin: `http://${HOST}`, body: { recipients: [{ user: 'ghost', workspaceName: '罗盘报告' }] },
    }))
    expect(refused.status).toBe(400)
    const badName = await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/luopan/main', {
      origin: `http://${HOST}`, body: { recipients: [{ user: 'ann', workspaceName: '../x' }] },
    }))
    expect(badName.status).toBe(400)
    const saved = await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/luopan/main', {
      origin: `http://${HOST}`, body: { recipients: [{ user: 'ann', workspaceName: '罗盘报告' }, { user: 'bob', workspaceName: '' }] },
    }))
    expect(saved.status).toBe(200)
    expect(effectiveLuopan(config)?.lanes.main?.recipients).toEqual([
      { user: 'ann', workspace: join(config.tenantRoot, 'ann', 'workspaces', '罗盘报告') },
      { user: 'bob', workspace: '' },
    ])
    const shown = (await call(config, 'ann', request('GET', '/__gw/admin/api/settings'))).json() as { luopan: { lanes: { source: string; recipients: { workspaceName: string }[] }[] } }
    expect(shown.luopan.lanes[0]?.source).toBe('console')
    expect(shown.luopan.lanes[0]?.recipients.map(recipient => recipient.workspaceName)).toEqual(['罗盘报告', ''])
    await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/luopan/main', { origin: `http://${HOST}`, body: { recipients: null } }))
    expect(effectiveLuopan(config)?.lanes.main?.recipients).toEqual([{ user: 'bob', workspace: '' }])
    expect(readFileSync(config.auditFile, 'utf8')).toMatch(/settings\.luopan/u)
  })

  it('rejects picks report-backfill preview and start through the admin API', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const preview = await call(config, 'ann', request('GET', '/__gw/admin/api/settings/luopan/picks/backfill-preview?user=bob'))
    expect(preview.status).toBe(400)
    expect(preview.json().error).toContain('AI 选品不支持罗盘历史报告补发')
    const started = await call(config, 'ann', request('POST', '/__gw/admin/api/settings/luopan/picks/backfill', {
      origin: `http://${HOST}`, body: { user: 'bob', fingerprint: 'test' },
    }))
    expect(started.status).toBe(400)
    expect(started.json().error).toContain('AI 选品不支持罗盘历史报告补发')
  })

  it('refuses an unknown lane, and hides everything from a non-admin', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const unknown = await call(config, 'ann', request('PUT', '/__gw/admin/api/settings/luopan/nope', {
      origin: `http://${HOST}`, body: { recipients: [] },
    }))
    expect(unknown.status).toBe(400)
    expect((await call(config, 'bob', request('GET', '/__gw/admin/api/settings'))).status).toBe(404)
  })
})

describe('restarting a tenant', () => {
  it('stops the backend and records why', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const stopped: string[] = []
    const res = await call(config, 'ann', request('POST', '/__gw/admin/api/restart/bob', {
      origin: `http://${HOST}`,
    }), supervisor(config, [], stopped))
    expect(res.status).toBe(200)
    expect(stopped).toEqual(['bob'])
    expect(readFileSync(config.auditFile, 'utf8')).toMatch(/tenant\.restart/u)
  })

  it('stops several backends in one request, each audited', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const stopped: string[] = []
    const res = await call(config, 'ann', request('POST', '/__gw/admin/api/restart', {
      origin: `http://${HOST}`,
      body: { names: ['bob', 'ann', 'bob'] },
    }), supervisor(config, [], stopped))
    expect(res.status).toBe(200)
    expect(stopped).toEqual(['bob', 'ann'])
    expect(readFileSync(config.auditFile, 'utf8').match(/tenant\.restart/gu)).toHaveLength(2)
  })

  it('refuses a batch without names', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const res = await call(config, 'ann', request('POST', '/__gw/admin/api/restart', {
      origin: `http://${HOST}`,
      body: { names: [] },
    }))
    expect(res.status).toBe(400)
  })
})

describe('announcing a gateway restart', () => {
  it('tells every open browser and reports how many were told', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const pool = new FakeSupervisor(config, [], [])
    const res = await call(config, 'ann', request('POST', '/__gw/admin/api/announce-restart', {
      origin: `http://${HOST}`,
    }), pool)
    expect(res.status).toBe(200)
    expect(res.json()).toEqual({ ok: true, announced: 2 })
    expect(pool.announced).toBe(1)
  })

  it('stays hidden from a non-administrator', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    const pool = new FakeSupervisor(config, [], [])
    const res = await call(config, 'bob', request('POST', '/__gw/admin/api/announce-restart', {
      origin: `http://${HOST}`,
    }), pool)
    expect(res.status).toBe(404)
    expect(pool.announced).toBe(0)
  })
})

describe('switching role features through the API', () => {
  function withFeatures(): GatewayConfig {
    const config = deployment(ADMIN_AND_MEMBER)
    writeFileSync(config.featureCatalogFile, 'features:\n  - id: image2\n    kind: chip\n    name: Image2\n    rows: [ui-image2]\n')
    return config
  }

  it('writes the switch and reports it back in the roles payload', async () => {
    const config = withFeatures()
    const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/roles/member/features', {
      origin: `http://${HOST}`,
      body: { features: { image2: false } },
    }))
    expect(res.status).toBe(200)
    expect(res.json().affected).toEqual(['bob'])
    const payload = (await call(config, 'ann', request('GET', '/__gw/admin/api/roles'))).json()
    expect((payload.features as { id: string }[]).map(feature => feature.id)).toEqual(['image2'])
    const roles = payload.roles as { name: string; featureStates: Record<string, { enabled: boolean }> }[]
    expect(roles.find(role => role.name === 'member')?.featureStates.image2?.enabled).toBe(false)
    expect(roles.find(role => role.name === 'admin')?.featureStates.image2?.enabled).toBe(true)
    expect(readFileSync(config.auditFile, 'utf8')).toMatch(/role\.features/u)
  })

  it('refuses a body that is not a boolean map', async () => {
    const config = withFeatures()
    const res = await call(config, 'ann', request('PUT', '/__gw/admin/api/roles/member/features', {
      origin: `http://${HOST}`,
      body: { features: { image2: 'off' } },
    }))
    expect(res.status).toBe(400)
  })

  it('is invisible to a member', async () => {
    const config = withFeatures()
    const res = await call(config, 'bob', request('PUT', '/__gw/admin/api/roles/member/features', {
      origin: `http://${HOST}`,
      body: { features: { image2: true } },
    }))
    expect(res.status).toBe(404)
  })
})

describe('reviewing a role capability release', () => {
  function reviewedDeployment(): GatewayConfig {
    const config = deployment(ADMIN_AND_MEMBER)
    writeFileSync(config.featureCatalogFile, [
      'features:',
      '  - id: search',
      '    kind: tool',
      '    name: Search',
      '    rows: [row-search]',
      '  - id: image2',
      '    kind: chip',
      '    name: Image',
      '    rows: [row-image2]',
      '',
    ].join('\n'))
    writeFileSync(config.entitlementCatalogFile, JSON.stringify({
      keys: [{ ...CATALOG.keys[0], values: ['gpt-image-2.5', 'gpt-image-2.6'] }],
    }))
    const previous = {
      features: { search: ['row-search'] },
      entitlements: { 'image2.model': ['gpt-image-2.5'] },
    }
    saveConsoleState(config, {
      roles: [
        { name: 'admin', isProtected: true, reviewedCapabilities: previous },
        { name: 'member', isProtected: true, reviewedCapabilities: previous },
      ],
    })
    return config
  }

  it('lists unreviewed changes per role, then confirmation clears only that role', async () => {
    const config = reviewedDeployment()
    const listed = await call(config, 'ann', request('GET', '/__gw/admin/api/roles/capability-review'))
    expect(listed.status).toBe(200)
    const roles = listed.json().roles as { name: string; isAdmin: boolean; changes: { kind: string; key: string; value?: string; defaultOn?: boolean }[] }[]
    expect(roles.map(role => role.name)).toEqual(['admin', 'member'])
    expect(roles.find(role => role.name === 'member')?.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'feature-added', key: 'image2', defaultOn: false }),
      expect.objectContaining({ kind: 'value-added', key: 'image2.model', value: 'gpt-image-2.6', defaultOn: false }),
    ]))
    expect(roles.find(role => role.name === 'admin')?.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'feature-added', key: 'image2', defaultOn: true }),
      expect.objectContaining({ kind: 'value-added', key: 'image2.model', value: 'gpt-image-2.6', defaultOn: true }),
    ]))

    const saved = await call(config, 'ann', request('POST', '/__gw/admin/api/roles/member/capability-review', {
      origin: `http://${HOST}`,
    }))
    expect(saved.status).toBe(200)
    const state = loadConsoleState(config)
    const reviewed = state.roles.find(role => role.name === 'member')?.reviewedCapabilities
    expect(reviewed?.features.image2).toEqual(['row-image2'])
    expect(reviewed?.features.search).toEqual(['row-search'])
    expect(reviewed?.entitlements['image2.model']).toEqual(['gpt-image-2.5', 'gpt-image-2.6'])
    expect(state.roles.find(role => role.name === 'admin')?.reviewedCapabilities?.features.image2).toBeUndefined()
    expect(readFileSync(config.auditFile, 'utf8')).toMatch(/role\.capabilities-review/u)

    const again = await call(config, 'ann', request('GET', '/__gw/admin/api/roles/capability-review'))
    expect((again.json().roles as { name: string }[]).map(role => role.name)).toEqual(['admin'])
  })

  it('stays hidden from a member', async () => {
    const config = reviewedDeployment()
    expect((await call(config, 'bob', request('GET', '/__gw/admin/api/roles/capability-review'))).status).toBe(404)
    const post = await call(config, 'bob', request('POST', '/__gw/admin/api/roles/member/capability-review', {
      origin: `http://${HOST}`,
    }))
    expect(post.status).toBe(404)
  })
})

describe('an unserved admin subpath', () => {
  it('is a 404 like any other', async () => {
    const config = deployment(ADMIN_AND_MEMBER)
    expect((await call(config, 'ann', request('GET', '/__gw/admin/api/nope'))).status).toBe(404)
  })
})

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const ANN = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'

function principals(bob = ADA): string {
  return `users:
  - name: ann
    password: x
    role: admin
    sessionPrincipalId: ${ANN}
  - name: bob
    role: member
    sessionPrincipalId: ${bob}
`
}

describe('home deletion fails closed', () => {
  it('does not delete the account when the pending marker cannot be written', async () => {
    const config = deployment(principals())
    const home = join(config.tenantRoot, 'bob')
    const copy = join(home, 'received', 'report.json')
    mkdirSync(join(home, 'received'), { recursive: true })
    writeFileSync(copy, 'old-copy')
    writeFileSync(join(home, '.gateway-home-owner'), `${ADA}\n`, { mode: 0o600 })
    const marker = join(config.tenantRoot, '.home-delete-failed-bob')
    mkdirSync(marker)
    const deleted = await call(config, 'ann', request('DELETE', '/__gw/admin/api/users/bob', { origin: `http://${HOST}` }))
    expect(deleted.status).toBe(400)
    expect(deleted.json().error).toBe('删除标记写失败，账号未删除')
    expect(String(deleted.json().error)).not.toContain(ADA)
    expect(loadUsers(config.usersFile).get('bob')?.sessionPrincipalId).toBe(ADA)
    expect(readFileSync(copy, 'utf8')).toBe('old-copy')
    expect(statSync(marker).isDirectory()).toBe(true)
    rmSync(marker, { recursive: true })
    writeFileSync(config.usersFile, principals(BOB))
    const pool = new Supervisor(config)
    try {
      await expect(pool.ensureReady('bob')).rejects.toThrow(/not owned by the current account/u)
    } finally {
      pool.shutdown()
    }
    expect(readFileSync(copy, 'utf8')).toBe('old-copy')
    const restarted = new Supervisor(config)
    try {
      await expect(restarted.ensureReady('bob')).rejects.toThrow(/not owned by the current account/u)
    } finally {
      restarted.shutdown()
    }
    expect(readFileSync(copy, 'utf8')).toBe('old-copy')
  })

  it('keeps a hand-edited row off a leftover home when the marker is still there', async () => {
    const config = deployment(principals())
    const home = join(config.tenantRoot, 'bob')
    const copy = join(home, 'received', 'report.json')
    mkdirSync(join(home, 'received'), { recursive: true })
    writeFileSync(copy, 'old-copy')
    writeFileSync(join(config.tenantRoot, '.home-delete-failed-bob'), '')
    writeFileSync(config.usersFile, principals(BOB))
    const pool = new Supervisor(config)
    try {
      try {
        await pool.ensureReady('bob')
        throw new Error('started')
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        expect(message).toMatch(/refusing to start bob/u)
        expect(message).not.toContain(ADA)
        expect(message).not.toContain(BOB)
      }
    } finally {
      pool.shutdown()
    }
    expect(readFileSync(copy, 'utf8')).toBe('old-copy')
    const empty = join(config.tenantRoot, 'ada')
    mkdirSync(empty)
    writeFileSync(join(config.tenantRoot, '.home-delete-failed-ada'), '')
    writeFileSync(config.usersFile, `${principals(BOB)}  - name: ada\n    sessionPrincipalId: ${ADA}\n`)
    const again = new Supervisor(config)
    try {
      await expect(again.ensureReady('ada')).rejects.toThrow(/previous home could not be deleted/u)
    } finally {
      again.shutdown()
    }
  })

  it('stays blocked when a pending marker cannot be removed', async () => {
    const config = deployment(principals())
    mkdirSync(config.tenantRoot, { recursive: true })
    const marker = join(config.tenantRoot, '.home-delete-failed-bob')
    mkdirSync(marker)
    const pool = new Supervisor(config)
    try {
      await expect(pool.ensureReady('bob')).rejects.toThrow(/previous home could not be deleted/u)
    } finally {
      pool.shutdown()
    }
    expect(statSync(marker).isDirectory()).toBe(true)
  })

  it('claims a legacy home once and refuses a different generation', () => {
    const config = deployment(principals())
    const home = join(config.tenantRoot, 'bob')
    const copy = join(home, 'received', 'report.json')
    mkdirSync(join(home, 'received'), { recursive: true })
    writeFileSync(copy, 'old-copy')
    expect(() => { assertTenantHomeClaim(config.tenantRoot, 'bob', ADA) }).not.toThrow()
    expect(readFileSync(join(home, '.gateway-home-owner'), 'utf8').trim()).toBe(ADA)
    expect(readFileSync(copy, 'utf8')).toBe('old-copy')
    expect(() => { assertTenantHomeClaim(config.tenantRoot, 'bob', BOB) }).toThrow(/not owned by the current account/u)
    expect(() => { assertTenantHomeClaim(config.tenantRoot, 'bob', undefined) }).toThrow(/not owned by the current account/u)
    expect(readFileSync(copy, 'utf8')).toBe('old-copy')
    writeFileSync(join(home, '.gateway-home-owner'), 'not-a-generation\n')
    expect(() => { assertTenantHomeClaim(config.tenantRoot, 'bob', ADA) }).toThrow(/not owned by the current account/u)
    const legacy = join(config.tenantRoot, 'ada')
    mkdirSync(legacy)
    writeFileSync(join(legacy, 'note.txt'), 'kept')
    expect(() => { assertTenantHomeClaim(config.tenantRoot, 'ada', undefined) }).not.toThrow()
    expect(existsSync(join(legacy, '.gateway-home-owner'))).toBe(false)
    expect(readFileSync(join(legacy, 'note.txt'), 'utf8')).toBe('kept')
    const fresh = join(config.tenantRoot, 'cara')
    mkdirSync(fresh)
    expect(() => { assertTenantHomeClaim(config.tenantRoot, 'cara', ADA) }).not.toThrow()
    expect(readFileSync(join(fresh, '.gateway-home-owner'), 'utf8').trim()).toBe(ADA)
  })
})
