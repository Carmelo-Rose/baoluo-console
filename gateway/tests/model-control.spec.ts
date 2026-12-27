import { createHash, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { initializeModelPolicy, modelPolicyFile, modelSecretFile } from '../src/admin-models.ts'
import { assignNewTenantDefault, tenantDeploymentsFile, publishAllModelPolicy } from '../src/admin-model-deployments.ts'
import { withConsoleAdmin } from '../src/admin-principal.ts'
import { createModelControl } from '../src/model-control.ts'
import { InternalAdmin } from '../src/internal-admin.ts'
import { readTenantDeployments } from '../src/tenant-deployments.ts'
import { setModelSelection } from '../src/admin-model-selection.ts'
import { launchSignature, Supervisor, tenantLaunch, resolveTenantManagedRoots } from '../src/supervisor.ts'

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
  it('keeps the restart indicator for policy slots that still use startup snapshots', () => {
    const first = join(root, 'first-policy.json')
    const second = join(root, 'second-policy.json')
    const keyFile = join(root, 'tenant-key')
    writeFileSync(keyFile, 'tenant-test-key')
    const media = { provider: 'qianwen', model: 'qwen3.8-max' }
    const policy = (model: string, imageToPrompt: typeof media | null) => JSON.stringify({ routes: {
      conversation: { provider: 'qianwen', model }, imageToPrompt,
    } })
    writeFileSync(first, policy('qwen3.8-flash', media))
    writeFileSync(second, policy('qwen3.8-max', media))
    const env = { DSH_MODEL_ROUTING_FILE: first, DSH_QIANWEN_KEY_FILE: keyFile, DSH_MODEL_POLICY_REVISION: 'first' }
    const updated = { ...env, DSH_MODEL_ROUTING_FILE: second, DSH_MODEL_POLICY_REVISION: 'second' }
    const original = launchSignature([], env, true)
    expect(launchSignature([], updated, true)).toBe(original)
    expect(launchSignature([], updated)).not.toBe(launchSignature([], env))
    writeFileSync(second, policy('qwen3.8-max', null))
    expect(launchSignature([], updated, true)).not.toBe(original)
  })

  it('commits a forwarded conversation publication only when every live tenant accepts it', async () => {
    const registryFile = tenantDeploymentsFile(config)
    const registry = readTenantDeployments(registryFile)!
    const models = ['qianwen-plan/qwen3.8-flash', 'qianwen-plan/qwen3.8-max']
    registry.releases.stable = { ...registry.releases.stable!, conversationModels: models }
    writeFileSync(registryFile, JSON.stringify(registry))
    const supervisor = new Supervisor(config)
    const active = new Set(models.slice(0, 1))
    const checks: string[][] = []
    const checkLive = supervisor.assertConversationModels.bind(supervisor)
    supervisor.assertConversationModels = (tenants, route) => {
      checkLive(tenants, route)
      checks.push([...tenants])
      if (route !== null && !active.has(`${route.provider}/${route.model}`)) throw new Error('existing process does not support the model')
    }
    const gateway = new InternalAdmin(config, supervisor)
    await gateway.listen()
    const control = createModelControl(config, 'stable', (gateway.server.address() as AddressInfo).port)
    try {
      await control.listen()
      base = `http://127.0.0.1:${(control.server.address() as AddressInfo).port}/internal/admin/v1`
      const select = (model: string | null) => write('PUT', '/models/route', { slot: 'conversation', model })
      expect((await select('qwen3.8-flash')).status).toBe(200)
      const first = await write('POST', '/models/publish-all', {})
      expect(await first.json()).toMatchObject({ ok: true, assignment: { releaseId: 'stable' } })
      expect(first.status).toBe(200)
      const before = readFileSync(registryFile, 'utf8')
      const snapshots = readdirSync(join(root, 'model-policies'))
      expect((await select('qwen3.8-max')).status).toBe(200)
      expect((await write('POST', '/models/publish-all', {})).status).toBe(400)
      expect(readFileSync(registryFile, 'utf8')).toBe(before)
      expect(readdirSync(join(root, 'model-policies'))).toEqual(snapshots)

      active.add('qianwen-plan/qwen3.8-max')
      const second = await write('POST', '/models/publish-all', {})
      expect(second.status, await second.text()).toBe(200)
      expect((await select(null)).status).toBe(200)
      expect((await write('POST', '/models/publish-all', {})).status).toBe(200)
      const final = readTenantDeployments(registryFile)!
      expect(checks).toEqual(Array.from({ length: 4 }, () => ['test', 'other', 'unopened']))
      expect(new Set(Object.values(final.assignments).map(value => value.policyRevision)).size).toBe(1)
      expect(JSON.parse(readFileSync(final.policies[final.assignments.test!.policyRevision]!.file, 'utf8'))).toMatchObject({ routes: { conversation: null } })
    } finally {
      control.close()
      gateway.close()
      supervisor.shutdown()
      await supervisor.awaitShutdown()
    }
  })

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

  it('publishes the draft to the files legacy tenants read when no registry exists', async () => {
    rmSync(tenantDeploymentsFile(config))
    writeFileSync(join(root, 'model-routing.json'), '{"version":1,"routes":{"conversation":null}}\n')
    writeFileSync(join(root, '.qianwen-api-key'), 'old-platform-key')
    expect((await write('PUT', '/models/credential', { apiKey: 'plan-key', provider: 'qianwen-plan' })).status).toBe(200)
    expect((await write('PUT', '/models/route', { slot: 'conversation', model: 'qwen3.8-max', provider: 'qianwen-plan' })).status).toBe(200)
    const published = await write('POST', '/models/publish-all', {})
    expect(published.status).toBe(200)
    expect(((await published.json()) as { assignment: { legacy: boolean } }).assignment.legacy).toBe(true)
    const routing = JSON.parse(readFileSync(join(root, 'model-routing.json'), 'utf8')) as { routes: Record<string, unknown> }
    expect(routing.routes.conversation).toEqual({ provider: 'qianwen-plan', model: 'qwen3.8-max' })
    expect(readFileSync(join(root, '.qianwen-plan-api-key'), 'utf8')).toBe('plan-key')
    // No route names the platform provider, so its key file stays as it was.
    expect(readFileSync(join(root, '.qianwen-api-key'), 'utf8')).toBe('old-platform-key')
    const backups = readdirSync(join(root, 'model-publish-backups'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(root, 'model-publish-backups', backups[0]!, 'model-routing.json'), 'utf8')).toContain('"conversation":null')
    expect(readFileSync(config.auditFile, 'utf8')).toContain('published to legacy tenants: conversation=qianwen-plan/qwen3.8-max')
  })
  it('refuses a legacy publish whose route names a provider without a key', async () => {
    rmSync(tenantDeploymentsFile(config))
    expect((await write('PUT', '/models/credential', { apiKey: 'plan-key', provider: 'qianwen-plan' })).status).toBe(200)
    expect((await write('PUT', '/models/route', { slot: 'conversation', model: 'qwen3.8-max', provider: 'qianwen-plan' })).status).toBe(200)
    rmSync(modelSecretFile(config, 'qianwen-plan'))
    expect((await write('POST', '/models/publish-all', {})).status).toBe(400)
    expect(existsSync(join(root, 'model-routing.json'))).toBe(false)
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
    expect(existing.planKeyFile).toBeDefined()
    expect(existing.planKeyFile).not.toBe(modelSecretFile(config, 'qianwen-plan'))
    expect((await write('PUT', '/models/credential', { apiKey: 'new-private-model-key' })).status).toBe(200)
    expect(readFileSync(existing.planKeyFile!, 'utf8')).toBe('private-model-key')
    expect((await write('POST', '/models/publish', { tenant: 'other', releaseId: 'stable' })).status).toBe(200)
    const after = readTenantDeployments(tenantDeploymentsFile(config))!
    expect(after.assignments.test).toEqual(before.assignments.test)
    expect(after.assignments.other!.policyRevision).not.toBe(after.assignments.test!.policyRevision)
    expect(readFileSync(after.policies[after.assignments.other!.policyRevision]!.planKeyFile!, 'utf8')).toBe('new-private-model-key')
  })
  it.runIf(process.platform === 'win32')('preserves existing assignments when a candidate loses the Windows desktop guard', async () => {
    expect((await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })).ok).toBe(true)
    const file = tenantDeploymentsFile(config)
    const registry = readTenantDeployments(file)!
    registry.defaults.newTenants = registry.assignments.test!
    const before = JSON.stringify(registry)
    writeFileSync(file, before)
    const provider = join(root, 'release', 'node_modules', '@deepseek-ai', 'dsh-cua-windows')
    mkdirSync(provider, { recursive: true })
    writeFileSync(join(provider, 'package.json'), JSON.stringify({ main: 'index.js' }))
    writeFileSync(join(provider, 'index.js'), '/*! @dsh-capability cua-windows-tenant-generation-v1 */')
    expect(() => assignNewTenantDefault(config, 'unopened', join(config.tenantRoot, 'unopened'))).toThrow(/desktop guard/)
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect((await write('POST', '/models/publish', { tenant: 'other', releaseId: 'stable' })).ok).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(before)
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
    expect(readFileSync(modelSecretFile(config, 'qianwen-plan'), 'utf8')).toBe('changed-draft-key')
    expect(launch.env.DSH_HOME).toBe(home)
  })
})

describe('Qianwen Token Plan provider', () => {
  it('lists the plan and managed OpenAI provider catalogs', async () => {
    const payload = await (await get('/models')).json() as { endpoint: string; models: { id: string }[]; providers: { id: string; endpoint: string; credentialConfigured: boolean; models: { id: string }[] }[] }
    expect(payload.endpoint).toBe('https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1')
    expect(payload.providers.map(provider => [provider.id, provider.credentialConfigured])).toEqual([['qianwen-plan', true], ['openai', false]])
    const ids = payload.providers[0]!.models.map(model => model.id)
    expect(ids).toEqual(payload.models.map(model => model.id))
    expect(ids).toContain('qwen4-max')
    expect(ids).toContain('glm-5.4')
    expect(ids).not.toContain('qwen3.8-omni-flash')
    expect(ids).not.toContain('auto')
    expect(ids).not.toContain('decision-model')
  })

  it('needs the plan key, the plan catalog and the slot capability before a plan route is saved', async () => {
    rmSync(modelSecretFile(config, 'qianwen-plan'))
    const route = (slot: string, model: string) => write('PUT', '/models/route', { slot, model, provider: 'qianwen-plan' })
    expect((await route('imageToPrompt', 'qwen3.8-flash')).status).toBe(400)
    expect((await write('PUT', '/models/credential', { apiKey: 'plan-private-key' })).status).toBe(200)
    expect(readFileSync(modelSecretFile(config, 'qianwen-plan'), 'utf8')).toBe('plan-private-key')
    expect(existsSync(modelSecretFile(config))).toBe(false)
    expect((await route('imageToPrompt', 'qwen3.8-omni-flash')).status).toBe(400)
    expect((await route('imageToPrompt', 'glm-5.3')).status).toBe(400)
    expect((await route('videoToPrompt', 'qwen4-max')).status).toBe(400)
    expect((await route('imageToPrompt', 'qwen4-max')).status).toBe(200)
    expect((await route('imageToPrompt', 'glm-5.4')).status).toBe(200)
    expect((await route('videoToPrompt', 'deepseek-v4.1-flash')).status).toBe(400)
    expect((await route('imageToPrompt', 'deepseek-v4.1-flash-1017')).status).toBe(200)
    expect((await route('videoToPrompt', 'deepseek-v4.1-flash-1017')).status).toBe(400)
    expect((await route('imageToPrompt', 'qwen3.8-flash')).status).toBe(200)
    expect((await write('PUT', '/models/route', { slot: 'videoToPrompt', model: 'qwen3.8-omni-flash', provider: 'qianwen' })).status).toBe(400)
    const policy = JSON.parse(readFileSync(modelPolicyFile(config), 'utf8')) as { routes: Record<string, unknown> }
    expect(policy.routes.imageToPrompt).toEqual({ provider: 'qianwen-plan', model: 'qwen3.8-flash' })
    expect(policy.routes.videoToPrompt).toBeNull()
    expect((await write('PUT', '/models/credential', { apiKey: 'x', provider: 'unknown' })).status).toBe(400)
  })

  it('pins the plan key in the published snapshot and hands it to the assigned tenant', async () => {
    await write('PUT', '/models/credential', { apiKey: 'plan-private-key', provider: 'qianwen-plan' })
    await write('PUT', '/models/route', { slot: 'dewuJudge', model: 'deepseek-v4.1-flash', provider: 'qianwen-plan' })
    expect((await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })).status).toBe(200)
    const registry = readTenantDeployments(tenantDeploymentsFile(config))!
    const entry = registry.policies[registry.assignments.test!.policyRevision]!
    expect(readFileSync(entry.file, 'utf8')).toContain('qianwen-plan')
    expect(readFileSync(entry.file, 'utf8')).not.toContain('plan-private-key')
    expect(entry.planKeyFile).toBeDefined()
    expect(entry.planKeyFile).not.toBe(modelSecretFile(config, 'qianwen-plan'))
    expect(readFileSync(entry.planKeyFile!, 'utf8')).toBe('plan-private-key')
    // A later draft edit never reaches the snapshot a tenant already runs on.
    await write('PUT', '/models/credential', { apiKey: 'rotated-plan-key', provider: 'qianwen-plan' })
    expect(readFileSync(entry.planKeyFile!, 'utf8')).toBe('plan-private-key')
    const home = join(config.tenantRoot, 'test')
    const launch = tenantLaunch(config, { user: 'test', home, port: 4201 }, resolveTenantManagedRoots(home), { rolePatches: [], isAdmin: false })
    expect(launch.env.DSH_QIANWEN_PLAN_KEY_FILE).toBe(entry.planKeyFile)
    expect(launch.env.DSH_QIANWEN_KEY_FILE).toBe(entry.keyFile)
  })

  it('leaves an unassigned tenant on the legacy plan key path', () => {
    const home = join(config.tenantRoot, 'other')
    const launch = tenantLaunch(config, { user: 'other', home, port: 4202 }, resolveTenantManagedRoots(home), { rolePatches: [], isAdmin: false })
    expect(launch.env.DSH_QIANWEN_PLAN_KEY_FILE).toBe(join(root, '.qianwen-plan-api-key'))
  })
})

describe('managed OpenAI conversation pool', () => {
  it('keeps the credential separate and allows only the advertised conversation models', async () => {
    const openaiKeyFile = modelSecretFile(config, 'openai')
    expect(openaiKeyFile).not.toBe(modelSecretFile(config, 'qianwen-plan'))
    expect((await write('PUT', '/models/route', { slot: 'conversation', model: 'gpt-6-luna', provider: 'openai' })).status).toBe(400)
    expect((await write('PUT', '/models/credential', { apiKey: 'openai-private-key', provider: 'openai' })).status).toBe(200)
    expect(readFileSync(openaiKeyFile, 'utf8')).toBe('openai-private-key')
    expect(readFileSync(modelSecretFile(config, 'qianwen-plan'), 'utf8')).toBe('private-model-key')
    const route = (slot: string, model: string) => write('PUT', '/models/route', { slot, model, provider: 'openai' })
    expect((await route('conversation', 'gpt-6-luna')).status).toBe(200)
    expect((await route('conversation', 'gpt-5.4')).status).toBe(400)
    expect((await route('imageToPrompt', 'gpt-6.1-terra')).status).toBe(400)
    const payload = await (await get('/models')).json() as { providers: { id: string; endpoint: string; api: string; models: { id: string }[] }[] }
    const openai = payload.providers.find(provider => provider.id === 'openai')!
    expect(openai.endpoint).toBe('https://api.openai.com/v1')
    expect(openai.api).toBe('openai-responses')
    expect(openai.models.map(model => model.id)).toEqual(['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.3-astra'])
  })

  it('snapshots the pool key only for a manually assigned tenant and refuses all-tenant publication', async () => {
    const provider = 'openai'
    const model = 'gpt-6.1-terra'
    const registryFile = tenantDeploymentsFile(config)
    const registry = readTenantDeployments(registryFile)!
    registry.releases.stable = { ...registry.releases.stable!, conversationModels: [`${provider}/${model}`] }
    writeFileSync(registryFile, JSON.stringify(registry))
    expect((await write('PUT', '/models/credential', { apiKey: 'openai-private-key', provider })).status).toBe(200)
    expect((await write('PUT', '/models/route', { slot: 'conversation', model, provider })).status).toBe(200)
    const before = readFileSync(registryFile, 'utf8')
    expect((await write('POST', '/models/publish-all', {})).status).toBe(400)
    expect(readFileSync(registryFile, 'utf8')).toBe(before)
    expect((await write('POST', '/models/publish', { tenant: 'test', releaseId: 'stable' })).status).toBe(200)
    const published = readTenantDeployments(registryFile)!
    expect(published.assignments.test).toBeDefined()
    expect(published.assignments.other).toBeUndefined()
    const snapshot = published.policies[published.assignments.test!.policyRevision]!
    expect(snapshot.openaiKeyFile).toBeDefined()
    expect(snapshot.openaiKeyFile).not.toBe(modelSecretFile(config, provider))
    expect(readFileSync(snapshot.openaiKeyFile!, 'utf8')).toBe('openai-private-key')
    const launch = tenantLaunch(config, { user: 'test', home: join(config.tenantRoot, 'test'), port: 4201 }, resolveTenantManagedRoots(join(config.tenantRoot, 'test')), { rolePatches: [], isAdmin: false })
    expect(launch.env.DSH_OPENAI_MANAGED_KEY).toBe('1')
    expect(launch.env.DSH_OPENAI_KEY_FILE).toBe(snapshot.openaiKeyFile)
    const unassigned = tenantLaunch(config, { user: 'other', home: join(config.tenantRoot, 'other'), port: 4202 }, resolveTenantManagedRoots(join(config.tenantRoot, 'other')), { rolePatches: [], isAdmin: false })
    expect(unassigned.env.DSH_OPENAI_MANAGED_KEY).toBe('1')
    expect(unassigned.env.DSH_OPENAI_KEY_FILE).toBe(modelSecretFile(config, provider))
  })

  it('supports explicit legacy per-tenant selection without changing global defaults', async () => {
    const provider = 'openai'
    const model = 'gpt-6-luna'
    const route = { provider, model }
    expect((await write('PUT', '/models/credential', { apiKey: 'legacy-openai-private-key', provider })).status).toBe(200)
    rmSync(tenantDeploymentsFile(config))
    setModelSelection(config, 'operator', { version: 1, global: [], tenants: {
      test: { models: [route], defaultModel: route },
    } }, new Supervisor(config))
    const home = join(config.tenantRoot, 'test')
    const allowed = tenantLaunch(config, { user: 'test', home, port: 4203 }, resolveTenantManagedRoots(home), { rolePatches: [], isAdmin: false })
    expect(allowed.env.DSH_OPENAI_MANAGED_KEY).toBe('1')
    expect(allowed.env.DSH_OPENAI_KEY_FILE).toBe(modelSecretFile(config, provider))
    expect(allowed.env.DSH_CONVERSATION_MODELS).toContain('openai/gpt-6-luna')
    const selection = JSON.parse(readFileSync(join(root, 'conversation-model-selection.json'), 'utf8')) as { global: unknown[]; tenants: Record<string, unknown> }
    expect(selection.global).toEqual([])
    expect(selection.tenants).toHaveProperty('test')
    expect(selection.tenants).not.toHaveProperty('other')
    const otherHome = join(config.tenantRoot, 'other')
    const denied = tenantLaunch(config, { user: 'other', home: otherHome, port: 4204 }, resolveTenantManagedRoots(otherHome), { rolePatches: [], isAdmin: false })
    expect(denied.env.DSH_OPENAI_MANAGED_KEY).toBe('1')
    expect(denied.env.DSH_OPENAI_KEY_FILE).toBe(modelSecretFile(config, provider))
    expect(denied.env.DSH_CONVERSATION_MODELS).toContain('openai/gpt-6-luna')
  })
})
