import { createHash, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { initializeModelPolicy, liveModelRoutingFile, liveQianwenKeyFile, modelPayload, modelPolicyFile, modelSecretFile, qianwenProviderPatchFile, QIANWEN_ENDPOINT } from '../src/admin-models.ts'
import { assignNewTenantDefault, tenantDeploymentsFile, publishAllModelPolicy } from '../src/admin-model-deployments.ts'
import { withConsoleAdmin } from '../src/admin-principal.ts'
import { createModelControl } from '../src/model-control.ts'
import type { InternalAdmin } from '../src/internal-admin.ts'
import { readTenantDeployments } from '../src/tenant-deployments.ts'
import { tenantLaunch, resolveTenantManagedRoots } from '../src/supervisor.ts'

const key = 'model-control-test-service-credential-long-enough'
let root: string, config: GatewayConfig, server: InternalAdmin, base: string
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
function headers(method: string, path: string, body: string, revision = '') {
  const timestamp = String(Date.now()), nonce = randomBytes(16).toString('hex')
  const canonical = [method, '/internal/admin/v1' + path, 'operator', timestamp, nonce, hash(body), revision].join('\n')
  return { authorization: `Bearer ${key}`, 'x-baoluo-actor': 'operator', 'x-baoluo-timestamp': timestamp, 'x-baoluo-nonce': nonce,
    'x-baoluo-signature': createHmac('sha256', key).update(canonical).digest('hex'), 'if-match': revision }
}
const get = (path: string) => fetch(base + path, { headers: headers('GET', path, '') })
async function write(method: string, path: string, data: object, revision?: string) {
  const body = JSON.stringify(data)
  const tag = revision ?? (await get('/models/deployments')).headers.get('etag')!
  return fetch(base + path, { method, body, headers: headers(method, path, body, tag) })
}
beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'model-control-')))
  const cfg = join(root, 'config.yaml'), token = join(root, 'key')
  writeFileSync(token, key)
  writeFileSync(cfg, `tenants:\n  root: '${root.replaceAll('\\', '/')}/tenants'\ninternalAdmin:\n  credentialFile: '${token.replaceAll('\\', '/')}'\n`)
  config = loadGatewayConfig(cfg)
  config.internalAdmin!.port = 0
  config.usersFile = join(root, 'users.yaml'); config.consoleSettingsFile = join(root, 'settings.yaml')
  config.consoleStateFile = join(root, 'state.yaml'); config.loginLinksFile = join(root, 'links.json')
  config.auditFile = join(root, 'audit.jsonl'); config.publishedDir = join(root, 'published'); config.consoleOverlayDir = ''
  config.tenantDeploymentsFile = join(root, 'tenant-deployments.json')
  writeFileSync(config.usersFile, 'users:\n  - name: test\n    role: member\n  - name: other\n    role: member\n  - name: unopened\n    role: member\n')
  mkdirSync(join(config.tenantRoot, 'test'), { recursive: true }); mkdirSync(join(config.tenantRoot, 'other'), { recursive: true })
  initializeModelPolicy(config)
  const release = join(root, 'release'); mkdirSync(release)
  const cli = join(release, 'cli.js'); writeFileSync(cli, '// candidate'); config.dshCli = cli
  writeFileSync(tenantDeploymentsFile(config), JSON.stringify({ version: 1, revision: 1, tenantRoot: config.tenantRoot,
    releases: { stable: { repoRoot: release, cli, cliSha256: hash('// candidate'), patches: {} } },
    policies: {}, assignments: {}, defaults: { newTenants: null } }))
  server = createModelControl(config); await server.listen()
  base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}/internal/admin/v1`
  expect((await write('PUT', '/models/credential', { apiKey: 'private-model-key' })).status).toBe(200)
})
afterEach(() => { server?.close(); rmSync(root, { recursive: true, force: true }) })

describe('independent model policy publishing', () => {
  it('rejects an incompatible CLI before saving a single-tenant assignment', async () => {
    const inputCli = join(root, 'gateway-cli.js')
    writeFileSync(inputCli, '// gateway')
    config.dshCli = inputCli
    const before = readFileSync(tenantDeploymentsFile(config), 'utf8')
    const credentials = readdirSync(join(root, 'model-credentials')).sort()
    expect((await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })).status).toBe(400)
    expect(readFileSync(tenantDeploymentsFile(config), 'utf8')).toBe(before)
    expect(readdirSync(join(root, 'model-policies'))).toEqual([])
    expect(readdirSync(join(root, 'model-credentials')).sort()).toEqual(credentials)
    const registry = JSON.parse(before)
    registry.releases.stable.sourceCli = inputCli
    writeFileSync(tenantDeploymentsFile(config), JSON.stringify(registry))
    expect((await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })).status).toBe(200)
    expect(readTenantDeployments(tenantDeploymentsFile(config))!.assignments.test?.releaseId).toBe('stable')
  })

  it('preserves an existing tenant runtime when publishing its model policy', async () => {
    expect((await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })).status).toBe(200)
    const registry = readTenantDeployments(tenantDeploymentsFile(config))!
    registry.releases.alternative = registry.releases.stable!
    writeFileSync(tenantDeploymentsFile(config), JSON.stringify(registry))
    const before = readFileSync(tenantDeploymentsFile(config), 'utf8')
    const policies = readdirSync(join(root, 'model-policies')).sort()
    const credentials = readdirSync(join(root, 'model-credentials')).sort()
    const response = await write('POST', '/models/publish', { tenant: 'test', releaseId: 'alternative' })
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('模型发布不能更改租户运行版本')
    expect(readFileSync(tenantDeploymentsFile(config), 'utf8')).toBe(before)
    expect(readdirSync(join(root, 'model-policies')).sort()).toEqual(policies)
    expect(readdirSync(join(root, 'model-credentials')).sort()).toEqual(credentials)
    expect((await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })).status).toBe(200)
    expect((await write('POST', '/models/publish', { tenant: 'unopened', releaseId: 'alternative' })).status).toBe(200)
    const after = readTenantDeployments(tenantDeploymentsFile(config))!
    expect(after.assignments.test?.releaseId).toBe('stable')
    expect(after.assignments.unopened?.releaseId).toBe('alternative')
  })

  it('rejects a default release that cannot accept the active gateway CLI', () => {
    const inputCli = join(root, 'gateway-cli.js')
    writeFileSync(inputCli, '// gateway')
    config.dshCli = inputCli
    const beforeRegistry = JSON.parse(readFileSync(tenantDeploymentsFile(config), 'utf8'))
    const fixedSource = join(root, 'source.cordis.patch.yml')
    const fixedTarget = join(root, 'release', 'target.cordis.patch.yml')
    writeFileSync(fixedSource, 'plugins: {}')
    writeFileSync(fixedTarget, 'plugins: {}')
    beforeRegistry.releases.stable.patches[fixedSource] = { path: fixedTarget, sha256: hash('plugins: {}') }
    writeFileSync(tenantDeploymentsFile(config), JSON.stringify(beforeRegistry))
    const before = readFileSync(tenantDeploymentsFile(config), 'utf8')
    expect(() => withConsoleAdmin('operator', () => publishAllModelPolicy(config, 'operator', 'stable'))).toThrow(/CLI/)
    expect(readFileSync(tenantDeploymentsFile(config), 'utf8')).toBe(before)
    const registry = JSON.parse(before)
    registry.releases.stable.sourceCli = inputCli
    writeFileSync(tenantDeploymentsFile(config), JSON.stringify(registry))
    expect(() => withConsoleAdmin('operator', () => publishAllModelPolicy(config, 'operator', 'stable'))).not.toThrow()
    expect(readTenantDeployments(tenantDeploymentsFile(config))!.defaults.newTenants?.releaseId).toBe('stable')
  })

  it('rejects unsigned requests and exposes only model operations', async () => {
    expect((await fetch(base + '/models')).status).toBe(401)
    expect((await get('/users')).status).toBe(404)
    expect((await get('/restart/test')).status).toBe(404)
  })
  it('saves a draft without publishing or touching tenant data', async () => {
    const before = readFileSync(tenantDeploymentsFile(config), 'utf8')
    expect((await write('PUT', '/models/route', { slot: 'imageToPrompt', model: 'qwen3.8-flash' })).status).toBe(200)
    expect(readFileSync(tenantDeploymentsFile(config), 'utf8')).toBe(before)
    expect(existsSync(join(config.tenantRoot, 'unopened'))).toBe(false)
  })
  it('publishes a pinned policy only to the selected tenant and keeps it stable across draft edits', async () => {
    expect((await write('PUT', '/models/route', { slot: 'imageToPrompt', model: 'qwen3.8-flash' })).status).toBe(200)
    const published = await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })
    expect(published.status).toBe(200)
    const registry = readTenantDeployments(tenantDeploymentsFile(config))!
    expect(Object.keys(registry.assignments)).toEqual(['test'])
    expect(registry.defaults.newTenants).toBeNull()
    const entry = registry.policies[registry.assignments.test!.policyRevision]!
    const snapshot = readFileSync(entry.file, 'utf8')
    expect(hash(snapshot)).toBe(entry.sha256)
    expect(snapshot).toContain('qwen3.8-flash'); expect(snapshot).not.toContain('private-model-key')
    expect((await write('PUT', '/models/route', { slot: 'imageToPrompt', model: 'qwen3.8-max' })).status).toBe(200)
    expect(readFileSync(entry.file, 'utf8')).toBe(snapshot)
    const data = await (await get('/models/deployments')).text()
    expect(data).not.toContain('private-model-key')
    expect(data).not.toContain(key)
    expect(existsSync(join(config.tenantRoot, 'unopened'))).toBe(false)
  })
  it('rejects missing tenants, unknown releases, and stale revisions', async () => {
    const revision = (await get('/models')).headers.get('etag')!
    expect((await write('POST', '/models/publish', { tenant: 'missing', releaseId: 'stable' })).status).toBe(400)
    expect((await write('POST', '/models/publish', { tenant: 'test', releaseId: 'unregistered' })).status).toBe(400)
    expect((await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })).status).toBe(200)
    expect((await write('POST', '/models/publish', { tenant: 'other', releaseId: 'stable' }, revision)).status).toBe(409)
    expect(readTenantDeployments(tenantDeploymentsFile(config))!.assignments.other).toBeUndefined()
  })
  it('keeps published credentials unchanged when saving or publishing a new draft for another tenant', async () => {
    expect((await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })).status).toBe(200)
    const before = readTenantDeployments(tenantDeploymentsFile(config))!
    const existing = before.policies[before.assignments.test!.policyRevision]!
    expect(existing.keyFile).not.toBe(modelSecretFile(config))
    expect((await write('PUT', '/models/credential', { apiKey: 'new-private-model-key' })).status).toBe(200)
    expect(readFileSync(existing.keyFile, 'utf8')).toBe('private-model-key')
    expect((await write('POST', '/models/publish', { tenant: 'other', releaseId: 'stable' })).status).toBe(200)
    const after = readTenantDeployments(tenantDeploymentsFile(config))!
    expect(after.assignments.test).toEqual(before.assignments.test)
    expect(after.assignments.other!.policyRevision).not.toBe(after.assignments.test!.policyRevision)
    expect(readFileSync(after.policies[after.assignments.other!.policyRevision]!.keyFile, 'utf8')).toBe('new-private-model-key')
  })
  it('applies an approved default only at first start and never overwrites existing homes', async () => {
    await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })
    const registry = readTenantDeployments(tenantDeploymentsFile(config))!
    registry.defaults.newTenants = registry.assignments.test!
    writeFileSync(tenantDeploymentsFile(config), JSON.stringify(registry))
    assignNewTenantDefault(config, 'other', join(config.tenantRoot, 'other'))
    expect(readTenantDeployments(tenantDeploymentsFile(config))!.assignments.other).toBeUndefined()
    assignNewTenantDefault(config, 'unopened', join(config.tenantRoot, 'unopened'))
    expect(readTenantDeployments(tenantDeploymentsFile(config))!.assignments.unopened).toEqual(registry.assignments.test)
    expect(existsSync(join(config.tenantRoot, 'unopened'))).toBe(false)
  })
  it('refuses a tampered published policy', async () => {
    await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })
    const registry = readTenantDeployments(tenantDeploymentsFile(config))!
    const entry = registry.policies[registry.assignments.test!.policyRevision]!
    writeFileSync(entry.file, '{}')
    expect((await get('/models/deployments')).status).toBe(400)
  })
  it('does not write a first-start assignment to another tenant root', async () => {
    await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })
    const registry = readTenantDeployments(tenantDeploymentsFile(config))!
    const wrongRoot = join(root, 'another-pool'); mkdirSync(wrongRoot)
    writeFileSync(tenantDeploymentsFile(config), JSON.stringify({ ...registry, tenantRoot: wrongRoot,
      defaults: { newTenants: registry.assignments.test } }))
    const before = readFileSync(tenantDeploymentsFile(config), 'utf8')
    expect(() => assignNewTenantDefault(config, 'unopened', join(config.tenantRoot, 'unopened'))).toThrow(/目录/)
    expect(readFileSync(tenantDeploymentsFile(config), 'utf8')).toBe(before)
  })
  it('keeps a new unassigned tenant on legacy even if a canary asset is damaged', async () => {
    await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })
    const registry = readTenantDeployments(tenantDeploymentsFile(config))!
    writeFileSync(registry.policies[registry.assignments.test!.policyRevision]!.file, '{}')
    const before = readFileSync(tenantDeploymentsFile(config), 'utf8')
    expect(() => assignNewTenantDefault(config, 'unopened', join(config.tenantRoot, 'unopened'))).not.toThrow()
    expect(readFileSync(tenantDeploymentsFile(config), 'utf8')).toBe(before)
    expect(existsSync(join(config.tenantRoot, 'unopened'))).toBe(false)
  })
  it('keeps model drafts separate from the legacy configuration used by an unassigned tenant', async () => {
    const home = join(config.tenantRoot, 'other')
    const legacyPolicy = join(root, 'model-routing.json')
    const legacyKey = join(root, '.qianwen-api-key')
    const legacyPolicyContent = JSON.stringify({ version: 1, routes: { conversation: null,
      imageToPrompt: { provider: 'qianwen', model: 'qwen3.8-max' }, videoToPrompt: null,
      dewuJudge: null, complianceVision: null, productAngle: null } }) + '\n'
    writeFileSync(legacyPolicy, legacyPolicyContent)
    writeFileSync(legacyKey, 'legacy-private-key')
    const launch = tenantLaunch(config, { user: 'other', home, port: 4200 }, resolveTenantManagedRoots(home),
      { rolePatches: [], isAdmin: false })
    expect(launch.env.DSH_MODEL_ROUTING_FILE).toBe(legacyPolicy)
    expect(launch.env.DSH_QIANWEN_KEY_FILE).toBe(legacyKey)
    expect(launch.env.DSH_MODEL_ROUTING_FILE).not.toBe(modelPolicyFile(config))
    expect(launch.env.DSH_QIANWEN_KEY_FILE).not.toBe(modelSecretFile(config))
    expect((await write('PUT', '/models/route', { slot: 'imageToPrompt', model: 'qwen3.8-flash' })).status).toBe(200)
    expect((await write('PUT', '/models/credential', { apiKey: 'changed-draft-key' })).status).toBe(200)
    expect(readFileSync(legacyPolicy, 'utf8')).toBe(legacyPolicyContent)
    expect(readFileSync(legacyKey, 'utf8')).toBe('legacy-private-key')
    expect(readFileSync(modelPolicyFile(config), 'utf8')).toContain('qwen3.8-flash')
    expect(readFileSync(modelSecretFile(config), 'utf8')).toBe('changed-draft-key')
    expect(launch.env.DSH_HOME).toBe(home)
  })
  it('reads an old policy that has no endpoint or model list', () => {
    const routes = { conversation: { provider: 'qianwen', model: 'qwen3.8-max' }, imageToPrompt: null, videoToPrompt: null,
      dewuJudge: null, complianceVision: null, productAngle: null }
    writeFileSync(modelPolicyFile(config), JSON.stringify({ version: 1, routes }) + '\n')
    const payload = modelPayload(config) as { endpoint: string; models: { id: string }[]; routes: typeof routes }
    expect(payload.endpoint).toBe(QIANWEN_ENDPOINT)
    expect(payload.models.some(model => model.id === 'qwen3.8-max')).toBe(true)
    expect(payload.routes.conversation).toEqual({ provider: 'qianwen', model: 'qwen3.8-max' })
  })
  it('writes the live routing, key, and provider patch when no registry exists', async () => {
    expect((await write('PUT', '/models/endpoint', { endpoint: 'https://token-plan.example/v1' })).status).toBe(200)
    expect((await write('PUT', '/models/catalog', { models: ['qwen3.8-max', 'extra-model'] })).status).toBe(200)
    expect((await write('PUT', '/models/route', { slot: 'conversation', model: 'extra-model' })).status).toBe(200)
    expect(await (await write('PUT', '/models/endpoint', { endpoint: 'http://example.com/v1' })).json()).toMatchObject({ error: '请输入有效的 API 地址' })
    expect(await (await write('PUT', '/models/catalog', { models: ['qwen3.8-flash'] })).json()).toMatchObject({ error: '模型仍被槽位使用' })
    rmSync(tenantDeploymentsFile(config))
    expect((await write('POST', '/models/publish-all', {})).status).toBe(200)
    expect(readFileSync(liveModelRoutingFile(config), 'utf8')).toBe(readFileSync(modelPolicyFile(config), 'utf8'))
    const live = JSON.parse(readFileSync(liveModelRoutingFile(config), 'utf8'))
    expect(live.endpoint).toBe('https://token-plan.example/v1')
    expect(live.routes.conversation).toEqual({ provider: 'qianwen', model: 'extra-model' })
    expect(readFileSync(liveQianwenKeyFile(config), 'utf8')).toBe('private-model-key')
    const patch = readFileSync(qianwenProviderPatchFile(config), 'utf8')
    expect(patch).toContain('https://token-plan.example/v1')
    expect(patch).toContain('extra-model')
    expect(patch).not.toContain('qwen3.8-max')
    const home = join(config.tenantRoot, 'other')
    const launch = tenantLaunch(config, { user: 'other', home, port: 4200 }, resolveTenantManagedRoots(home), { rolePatches: [], isAdmin: false })
    expect(launch.args).toContain(qianwenProviderPatchFile(config))
  })
  it('returns discovered model ids without saving them', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input)
      if (target.includes('/internal/')) return realFetch(input, init)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-model-key')
      expect(init?.redirect).toBe('error')
      return new Response(JSON.stringify({ data: [{ id: 'glm-5.2' }, { id: 'bad id' }, { id: 'glm-5.2' }] }), { status: 200 })
    }) as typeof fetch
    try {
      const response = await write('POST', '/models/discover', {})
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ models: ['glm-5.2'] })
      expect(readFileSync(modelPolicyFile(config), 'utf8')).not.toContain('glm-5.2')
    } finally { globalThis.fetch = realFetch }
  })
})
