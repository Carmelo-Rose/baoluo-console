/** Built BC and DSH Web publication smoke against an isolated OpenAI-compatible fixture. */
import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { Gateway } from '../src/server.ts'
import { loadGatewayConfig } from '../src/config.ts'
import { initializeModelPolicy } from '../src/admin-models.ts'
import { createModelControl } from '../src/model-control.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'
import { loadUsers } from '../src/users.ts'
import { readTenantDeployments } from '../src/tenant-deployments.ts'

const checkout = process.argv[2]
if (!checkout) throw new Error('Pass the built DeepSeek Harness checkout as the first argument.')
const dsh = resolve(checkout)
const mode = process.argv[3]
if (mode && mode !== 'legacy' && mode !== 'registry') throw new Error('Use legacy or registry to select one deployment mode.')
const { chromium } = await import(pathToFileURL(join(dsh, 'apps/web/node_modules/playwright/index.mjs')).href)
const { scanZstdFrames, decompressZstdFrame } = await import(pathToFileURL(join(dsh, 'packages/session/session-persistence-jsonl/lib/types/zstd.js')).href)
const cli = realpathSync.native(join(dsh, 'apps/cli/lib/bin.js'))
const release = realpathSync.native(dsh)
const modelA = 'qwen3.8-flash', modelB = 'qwen3.8-max', modelC = 'qwen3.8-max-0902', fallback = 'fallback-fixture'
const conversationModels = ['qianwen/' + modelA, 'qianwen-plan/' + modelB, 'qianwen/' + modelC]
const incompatibleModel = 'qwen3.8-27b'
const key = 'bc-local-integration-service-key-no-secrets'
const secret = Buffer.alloc(32, 7)
const sha = (x) => createHash('sha256').update(x).digest('hex')
const q = JSON.stringify
const requests = []
const upstream = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST') { res.statusCode = 404; res.end(); return }
    let body = ''
    for await (const chunk of req) body += chunk
    const input = JSON.parse(body)
    requests.push({ model: input.model, auth: req.headers.authorization, messages: input.messages })
    const out = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: input.model }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: ' + q({ ...out, choices: [{ index: 0, delta: { role: 'assistant', content: 'verified ' + input.model }, finish_reason: null }] }) + '\n\n')
    res.write('data: ' + q({ ...out, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }) + '\n\n')
    res.end('data: [DONE]\n\n')
  } catch (error) { console.error(error); res.destroy() }
})
upstream.listen(0, '127.0.0.1')
await once(upstream, 'listening')
const upstreamUrl = 'http://127.0.0.1:' + upstream.address().port + '/v1'
const browser = await chromium.launch({ headless: true })
process.env.BC_SMOKE_DEFAULT_KEY = 'local-default-key'
process.env.DSH_TELEMETRY_MODE = 'DISABLED'
const setup = (registry) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bc-conversation-smoke-')))
  const authFile = join(dir, 'admin-key')
  const configFile = join(dir, 'config.yml')
  const tenants = join(dir, 'tenants')
  const users = join(dir, 'users.yml')
  writeFileSync(authFile, key)
  writeFileSync(configFile, 'tenants:\n  root: ' + q(tenants) + '\nharness:\n  repoRoot: ' + q(release) + '\n  cli: ' + q(cli) + '\ninternalAdmin:\n  credentialFile: ' + q(authFile) + '\n')
  writeFileSync(users, 'users:\n  - name: alice\n    role: member\n  - name: bob\n    role: member\n')
  const config = loadGatewayConfig(configFile)
  config.internalAdmin.port = 0
  config.listenPort = 0
  config.listenHost = '127.0.0.1'
  config.basePort = 19500 + Math.floor(Math.random() * 20000)
  config.startupTimeoutMs = 90000
  config.idleTimeoutMs = 0
  config.usersFile = users
  config.consoleSettingsFile = join(dir, 'settings.yml')
  config.consoleStateFile = join(dir, 'console.yml')
  config.auditFile = join(dir, 'audit.jsonl')
  config.loginLinksFile = join(dir, 'links.json')
  config.consoleOverlayDir = ''
  config.publishedDir = join(dir, 'published')
  config.entitlementCatalogFile = join(dir, 'entitlements.json')
  config.featureCatalogFile = join(dir, 'features.yml')
  config.tenantDeploymentsFile = join(dir, 'tenant-deployments.json')
  config.policyRoot = dir
  for (const patch of ['model-selection-policy.cordis.patch.yml', 'admin-surfaces.cordis.patch.yml']) writeFileSync(join(dir, patch), '[]\n')
  for (const user of ['alice', 'bob']) {
    const profile = join(tenants, user, 'profiles', 'web')
    // Only the private deployment bundle is replaced with an empty fixture.
    const bundle = join(tenants, user, 'profiles', 'node_modules', 'baoluo-deployment-bundle')
    mkdirSync(profile, {recursive:true})
    mkdirSync(bundle, {recursive:true})
    writeFileSync(join(bundle, 'package.json'), q({ name: 'baoluo-deployment-bundle', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    writeFileSync(join(bundle, 'cordis.patch.yml'), '[]\n')
  }
  const model = (id) => ({ id, name: id, input: ['text'], contextWindow: 262144, maxTokens: 4096 })
  const provider = (env, ids) => ({ api: 'openai-completions', baseURL: upstreamUrl, apiKeyEnv: env, models: ids.map(model) })
  const documents = join(dir, 'documents')
  mkdirSync(documents)
  const overlay = [
    { id: 'workspace-controller', config: { documentsDirectory: documents } },
    { id: 'ui-settings-general', config: { welcomeNoticeVersion: '2026-09-28.1' } },
    { id: 'agent-default-model', config: { provider: 'smoke-default', model: fallback } },
    { id: 'session-title-llm', disabled: true },
    { insert: [{ id: 'llm-pi-ai-qianwen', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: {
      'smoke-default': provider('BC_SMOKE_DEFAULT_KEY', [fallback]),
      'baoluo-qianwen': provider('DSH_QIANWEN_MANAGED_KEY', [modelA, modelC]),
      'baoluo-qianwen-plan': provider('DSH_QIANWEN_PLAN_MANAGED_KEY', [modelB])
    } } }] }
  ]
  const overlayPath = join(dir, 'smoke.cordis.patch.yml')
  writeFileSync(overlayPath, q(overlay))
  config.patches = [overlayPath, join(dsh, 'apps/web/tests/pin-browse-picker.overlay.yml')]
  if (registry) {
    const candidate = { repoRoot: release, cli, cliSha256: sha(readFileSync(cli)), patches: {},
      conversationModels: [...conversationModels, 'qianwen/' + incompatibleModel] }
    writeFileSync(config.tenantDeploymentsFile, q({ version: 1, revision: 1, tenantRoot: tenants, releases: { stable: candidate, second: candidate },
      policies: {}, assignments: {}, defaults: { newTenants: null } }))
  }
  initializeModelPolicy(config)
  return { config, dir }
}

async function smoke(registry) {
  const { config, dir } = setup(registry)
  console.log('smoke fixtures:', registry ? 'registry' : 'legacy', dir)
  const gateway = new Gateway(config, secret)
  let control
  let passed = false
  const browsers = []
  const children = []
  try {
    await gateway.listen()
    const base = 'http://127.0.0.1:' + gateway.server.address().port
    const gatewayAdminPort = gateway.internal.server.address().port
    control = createModelControl(config, registry ? 'stable' : undefined, gatewayAdminPort)
    await control.listen()
    const endpoint = 'http://127.0.0.1:' + control.server.address().port
    async function api(method, path, value) {
      const url = '/internal/admin/v1/models' + path
      const body = value === undefined ? '' : q(value)
      const revision = method === 'GET' ? '' : (await api('GET', '')).headers.get('etag')
      const timestamp = String(Date.now()), nonce = randomBytes(16).toString('hex')
      const sig = createHmac('sha256', key).update([method, url, 'operator', timestamp, nonce, sha(body), revision].join('\n')).digest('hex')
      return fetch(endpoint + url, { method, body: method === 'GET' ? undefined : body, headers: {
        authorization: 'Bearer ' + key, 'if-match': revision, 'x-baoluo-actor': 'operator', 'x-baoluo-timestamp': timestamp,
        'x-baoluo-nonce': nonce, 'x-baoluo-signature': sig
      } })
    }
    async function checked(method, path, data) {
      const res = await api(method, path, data)
      const contents = await res.text()
      assert.equal(res.status, 200, method + ' ' + path + ': ' + contents)
      return JSON.parse(contents)
    }
    const setModel = (model, provider) => checked('PUT', '/route', { slot:'conversation', model, provider })
    const publish = () => checked('POST', '/publish-all', {})
    await checked('PUT', '/credential', { apiKey: 'local-platform-key' })
    await checked('PUT', '/credential', { apiKey: 'local-plan-key', provider:'qianwen-plan' })
    await setModel(modelA)
    await publish()
    if (registry) {
      const existing = readTenantDeployments(config.tenantDeploymentsFile)
      existing.assignments.bob.releaseId = 'second'
      writeFileSync(config.tenantDeploymentsFile, q(existing))
    }
    const users = loadUsers(config.usersFile)
    for (const user of ['alice', 'bob']) {
      const backend = await gateway.supervisor.ensureReady(user)
      children.push(backend.child)
      assert.deepEqual([...backend.conversationModels].sort(), [...conversationModels].sort())
      const browserContext = await browser.newContext({ locale: 'en-US' })
      browsers.push(browserContext)
      const sessionCookie = mintSession(secret, user, config.sessionMaxAgeMs, users.get(user).sessionPrincipalId).value
      await browserContext.addCookies([{ name: GATEWAY_COOKIE, value: sessionCookie, url: base }])
      const page = await browserContext.newPage()
      page.on('pageerror', error => console.error('browser error:', error.message))
      await page.goto(base, { waitUntil: 'domcontentloaded' })
      await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor({ timeout: 30000 })
      backend.page = page
    }
    const backends = ['alice', 'bob'].map(user => gateway.supervisor.backends.get(user))
    const pids = backends.map(backend => backend.child.pid)
    const send = async (backend, marker, model, token) => {
      const page = backend.page
      const startIndex = requests.length
      const composer = page.locator('[data-composer-input][contenteditable="true"]').last()
      const visibleDialogs = page.locator('[role="dialog"][aria-modal="true"]:visible')
      if (await visibleDialogs.count()) {
        const dialog = visibleDialogs.last()
        const continueButton = dialog.getByRole('button', { name: /continue|继续|got it|understood|知道了/i }).last()
        if (await continueButton.isVisible()) await continueButton.click()
      }
      await composer.fill(marker)
      const sendButton = page.getByRole('button', { name: /^(Send message|发送消息)$/ }).last()
      try {
        await sendButton.click({ timeout: 12000 })
        await page.getByText('verified ' + model, { exact: true }).last().waitFor({ timeout: 20000 })
      } catch (error) {
        console.error('page sample', (await page.locator('body').innerText()).slice(-1800))
        console.error('request summaries', requests.slice(startIndex).map(({model, auth}) => ({model, auth})))
        throw error
      }
      const request = requests.slice(startIndex).find(req => req.messages.some(message => q(message).includes(marker)))
      assert.equal(request?.model, model)
      assert.equal(request?.auth, 'Bearer ' + token)
    }
    for (const backend of backends) await send(backend, 'initial-' + backend.user, modelA, 'local-platform-key')
    const livePolicy = registry ? config.tenantDeploymentsFile : join(dir, 'model-routing.json')
    const before = readFileSync(livePolicy, 'utf8')
    await setModel(incompatibleModel)
    const rejected = await api('POST', '/publish-all', {})
    assert.equal(rejected.status, 400, await rejected.text())
    assert.equal(readFileSync(livePolicy, 'utf8'), before)
    await setModel(modelB, 'qianwen-plan')
    await publish()
    for (const [i, backend] of backends.entries()) {
      await send(backend, 'after-publish-' + backend.user, modelB, 'local-plan-key')
      assert.equal(backend.child.pid, pids[i])
      if (registry) assert.equal(gateway.supervisor.isStale(backend), false)
    }
    await setModel(modelC)
    await publish()
    for (const [i, backend] of backends.entries()) {
      await send(backend, 'after-next-publish-' + backend.user, modelC, 'local-platform-key')
      assert.equal(backend.child.pid, pids[i])
    }
    await setModel(null)
    await publish()
    for (const [i, backend] of backends.entries()) {
      await send(backend, 'after-clear-' + backend.user, fallback, 'local-default-key')
      assert.equal(backend.child.pid, pids[i])
      const events = readdirSync(join(backend.home, 'sessions'), { recursive:true, encoding:'utf8' }).filter(file => /session\.v\d+\.jsonl(?:\.zstd)?$/.test(file))
      const texts = await Promise.all(events.map(async file => {
        const bytes = readFileSync(join(backend.home, 'sessions', file))
        if (!file.endsWith('.zstd')) return bytes.toString('utf8')
        const frames = await Promise.all(scanZstdFrames(bytes).frames.map(frame => decompressZstdFrame(bytes.subarray(frame.start, frame.end))))
        return Buffer.concat(frames).toString('utf8')
      }))
      const traces = texts.map(text => text.split('\n').filter(Boolean).map(line => JSON.parse(line)))
      const expected = [modelA, modelB, modelC, fallback]
      const continuation = traces.find(trace => trace.filter(event => event.type === 'model/selection').length === expected.length)
      assert(continuation, 'one saved Session must contain all four selections')
      assert.deepEqual(continuation.filter(event => event.type === 'model/selection').map(event => event.data.model), expected)
      assert.deepEqual(continuation.filter(event => event.type === 'request/header').map(event => event.data.header.config.model), expected)
      console.log('PASS', registry ? 'registry' : 'legacy', backend.user, continuation[0].id, 'pid', pids[i], expected.join(' -> '))
    }
    passed = true
  } catch (error) {
    for (const user of ['alice', 'bob']) {
      const file = join(config.tenantRoot, user, 'gateway-backend.log')
      try { console.error(user + ' recent gateway log:\n' + readFileSync(file, 'utf8').slice(-5100).replace(/([?&]token=)[^\s&]+/g, '$1<redacted>')) }
      catch { /* The failed tenant may never have spawned. */ }
    }
    throw error
  } finally {
    for (const context of browsers) await context.close()
    const exits = children.filter(child => child.exitCode === null && child.signalCode === null).map(child => once(child, 'exit'))
    control?.close()
    gateway.close()
    await gateway.awaitShutdown()
    await Promise.allSettled(exits)
    if (passed && dirname(dir) === realpathSync.native(tmpdir()) && basename(dir).startsWith('bc-conversation-smoke-')) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  }
}
try {
  if (mode !== 'registry') await smoke(false)
  if (mode !== 'legacy') await smoke(true)
} finally {
  await browser.close()
  upstream.closeAllConnections()
  upstream.close()
}
