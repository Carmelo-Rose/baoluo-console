/** Shared model routes owned by the management plane. Secrets never enter the policy. */
import { randomBytes } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import yaml from 'js-yaml'
import { assertAdmin } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import type { GatewayConfig } from './config.ts'
import { isJsExpr, type JsExpr } from './cordis-yaml.ts'
import { modelBaselines } from './admin-model-baselines.ts'
import { withModelMutationLockSync } from './model-mutation-lock.ts'

export const QIANWEN_ENDPOINT = 'https://maas.qianwenaiapi.com/compatible-mode/v1'
export const MODEL_SLOTS = ['conversation', 'imageToPrompt', 'videoToPrompt', 'dewuJudge', 'complianceVision', 'productAngle'] as const
export type ModelSlot = typeof MODEL_SLOTS[number]
type Selection = { provider: 'qianwen'; model: string }
export type ModelPolicy = { version: 1; endpoint: string; models: string[]; routes: Record<ModelSlot, Selection | null> }

const cordisSchema = yaml.JSON_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar', predicate: isJsExpr, represent: (value: object) => (value as JsExpr).__jsExpr,
}))

export const MODEL_CATALOG = [
  { id: 'qwen3.8-max', capabilities: ['text', 'image', 'video', 'tools'] },
  { id: 'qwen3.8-2.4t-a95b', capabilities: ['text', 'tools'] },
  { id: 'qwen3.8-omni-flash', capabilities: ['text', 'image', 'video', 'audio', 'tools'] },
  { id: 'qwen3.8-max-0902', capabilities: ['text', 'image', 'video', 'tools'] },
  { id: 'qwen3.8-flash', capabilities: ['text', 'image', 'video', 'tools'] },
  { id: 'qwen3.8-27b', capabilities: ['text', 'image', 'tools'] },
  { id: 'deepseek-v4-pro-0813', capabilities: ['text', 'tools'] },
  { id: 'deepseek-v4-flash-0731', capabilities: ['text', 'tools'] },
  { id: 'deepseek-v4.1-flash', capabilities: ['text', 'image', 'tools'] },
  { id: 'kimi-k3', capabilities: ['text', 'tools'] },
] as const

/** Draft model state is isolated from the legacy policy still used by unassigned tenants. */
export function modelDraftDirectory(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), 'model-drafts') }
export function modelPolicyFile(config: GatewayConfig): string { return join(modelDraftDirectory(config), 'model-routing.json') }
/** The draft credential is protected and separate from the legacy tenant credential. */
export function modelSecretFile(config: GatewayConfig): string {
  return config.modelCredentialFile ?? join(dirname(config.consoleSettingsFile), 'model-credentials', 'draft.key')
}
/** Files the running tenants read when no deployment registry assigns them a snapshot. */
export function legacyModelPolicyFile(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), 'model-routing.json') }
export function legacyModelKeyFile(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), '.qianwen-api-key') }
/** Launch overlay that sets the Qianwen address without editing the sealed bundle. */
export function qianwenLaunchPatchFile(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), 'qianwen-provider.cordis.patch.yml') }
function modelPolicyMarker(config: GatewayConfig): string { return join(modelDraftDirectory(config), '.model-routing-initialized') }

function defaultModelIds(): string[] { return MODEL_CATALOG.map(model => model.id) }

function emptyPolicy(): ModelPolicy {
  return { version: 1, endpoint: QIANWEN_ENDPOINT, models: defaultModelIds(), routes: Object.fromEntries(MODEL_SLOTS.map(slot => [slot, null])) as ModelPolicy['routes'] }
}

function validModelId(id: string): boolean { return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u.test(id) }

export function validModelEndpoint(value: string): string {
  const endpoint = value.trim()
  let url: URL
  try { url = new URL(endpoint) } catch { throw new Error('请输入有效的 API 地址') }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) throw new Error('请输入有效的 API 地址')
  return endpoint
}

function parseModelIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 50 || value.some(id => typeof id !== 'string' || !validModelId(id))) throw new Error('invalid model routing policy')
  if (new Set(value).size !== value.length) throw new Error('invalid model routing policy')
  return value
}

function parseModelPolicy(text: string): ModelPolicy {
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null || !('version' in value) || value.version !== 1 || !('routes' in value)
    || typeof value.routes !== 'object' || value.routes === null || Array.isArray(value.routes)) throw new Error('invalid model routing policy')
  const result = emptyPolicy()
  if ('endpoint' in value) {
    if (typeof value.endpoint !== 'string') throw new Error('invalid model routing policy')
    result.endpoint = validModelEndpoint(value.endpoint)
  }
  if ('models' in value) result.models = parseModelIds(value.models)
  const routes = value.routes as Record<string, unknown>
  for (const slot of MODEL_SLOTS) {
    const selection = routes[slot]
    if (selection === null) continue
    if (typeof selection !== 'object' || selection === null || !('provider' in selection) || selection.provider !== 'qianwen'
      || !('model' in selection) || typeof selection.model !== 'string' || !result.models.includes(selection.model)) throw new Error('invalid model routing policy')
    result.routes[slot] = { provider: 'qianwen', model: selection.model }
  }
  return result
}

export function readModelPolicy(config: GatewayConfig): ModelPolicy {
  let text: string
  try { text = readFileSync(modelPolicyFile(config), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !existsSync(modelPolicyMarker(config))) return emptyPolicy()
    throw error
  }
  return parseModelPolicy(text)
}

function readOptional(path: string): Buffer | undefined {
  try { return readFileSync(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

/** Atomically create a protected file without replacing an existing destination. */
function createProtectedFile(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    linkSync(temp, path)
  } finally { if (existsSync(temp)) unlinkSync(temp) }
}

/** Initialize once. A missing policy after initialization is an error, not a reset. */
export function initializeModelPolicy(config: GatewayConfig): void {
  withModelMutationLockSync(config, () => {
    const policyPath = modelPolicyFile(config)
    const keyPath = modelSecretFile(config)
    const existingDraft = readOptional(policyPath)
    if (existingDraft === undefined) {
      if (existsSync(modelPolicyMarker(config))) throw new Error('model routing policy is missing after initialization')
      const root = dirname(config.consoleSettingsFile)
      const legacyPolicy = readOptional(join(root, 'model-routing.json'))
      if (legacyPolicy === undefined && existsSync(join(root, '.model-routing-initialized'))) {
        throw new Error('legacy model routing policy is missing after initialization')
      }
      const policy = legacyPolicy === undefined ? emptyPolicy() : parseModelPolicy(legacyPolicy.toString('utf8'))
      const legacyKey = readOptional(join(root, '.qianwen-api-key'))
      const draftKey = readOptional(keyPath)
      if (legacyKey !== undefined && draftKey !== undefined && !legacyKey.equals(draftKey)) {
        throw new Error('draft and legacy model credentials differ; initialize the draft explicitly')
      }
      if (Object.values(policy.routes).some(route => route !== null)
        && (legacyKey ?? draftKey)?.toString('utf8').trim() === '') throw new Error('model credential is empty')
      if (Object.values(policy.routes).some(route => route !== null) && legacyKey === undefined && draftKey === undefined) {
        throw new Error('legacy model routes require a credential before migration')
      }
      if (legacyKey !== undefined && draftKey === undefined) createProtectedFile(keyPath, legacyKey)
      createProtectedFile(policyPath, legacyPolicy ?? `${JSON.stringify(policy)}\n`)
    }
    const policy = readModelPolicy(config)
    if (Object.values(policy.routes).some(route => route !== null)) {
      const credential = readOptional(keyPath)
      if (credential === undefined || credential.toString('utf8').trim() === '') throw new Error('model routes require a credential')
    }
    if (!existsSync(modelPolicyMarker(config))) createProtectedFile(modelPolicyMarker(config), '1\n')
  })
}

function atomicWrite(path: string, value: string): void {
  // Fresh installs do not have a model-credentials directory yet.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  try { writeFileSync(tmp, value, { mode: 0o600, flag: 'wx' }); renameSync(tmp, path) }
  finally { if (existsSync(tmp)) unlinkSync(tmp) }
}

function describedModels(ids: readonly string[]): { id: string; capabilities: readonly string[] }[] {
  return ids.map(id => {
    const known = MODEL_CATALOG.find(model => model.id === id)
    return { id, capabilities: known?.capabilities ?? [] }
  })
}

export function modelPayload(config: GatewayConfig): object {
  const policy = readModelPolicy(config)
  return { endpoint: policy.endpoint, models: describedModels(policy.models), routes: policy.routes, baseline: modelBaselines(config), credentialConfigured: existsSync(modelSecretFile(config)) }
}

export function setModelCredential(config: GatewayConfig, actor: string, value: unknown): void {
  assertAdmin(config, actor)
  if (typeof value !== 'string' || value.trim() === '' || value.length > 4096 || /[\r\n]/u.test(value)) throw new Error('invalid API key')
  atomicWrite(modelSecretFile(config), value.trim())
  appendAudit(config, { actor, action: 'models.credential', target: 'qianwen', summary: 'credential updated' })
}

function writePolicy(config: GatewayConfig, policy: ModelPolicy): void {
  atomicWrite(modelPolicyFile(config), JSON.stringify(policy) + '\n')
}

export function setModelEndpoint(config: GatewayConfig, actor: string, value: unknown): void {
  assertAdmin(config, actor)
  if (typeof value !== 'string') throw new Error('请输入有效的 API 地址')
  const policy = readModelPolicy(config)
  policy.endpoint = validModelEndpoint(value)
  writePolicy(config, policy)
  appendAudit(config, { actor, action: 'models.endpoint', target: 'qianwen', summary: 'endpoint updated' })
}

export function setModelList(config: GatewayConfig, actor: string, value: unknown): void {
  assertAdmin(config, actor)
  let models: string[]
  try { models = parseModelIds(value) } catch { throw new Error('模型列表无效') }
  const policy = readModelPolicy(config)
  if (Object.values(policy.routes).some(route => route !== null && !models.includes(route.model))) throw new Error('模型列表缺少已分配的模型')
  policy.models = models
  writePolicy(config, policy)
  appendAudit(config, { actor, action: 'models.models', target: 'qianwen', summary: `listed ${String(models.length)} models` })
}

/** Ask the saved endpoint for model ids. The key stays on this machine. */
export async function discoverModelIds(config: GatewayConfig, actor: string): Promise<string[]> {
  assertAdmin(config, actor)
  const policy = readModelPolicy(config)
  const keyFile = modelSecretFile(config)
  if (!existsSync(keyFile)) throw new Error('请先配置模型密钥')
  const key = readFileSync(keyFile, 'utf8').trim()
  if (key === '') throw new Error('请先配置模型密钥')
  const url = new URL('models', policy.endpoint.endsWith('/') ? policy.endpoint : `${policy.endpoint}/`)
  let response: Response
  try {
    response = await fetch(url, { headers: { authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  } catch { throw new Error('拉取模型列表失败') }
  if (!response.ok) throw new Error('拉取模型列表失败')
  let body: unknown
  try { body = await response.json() } catch { throw new Error('拉取模型列表失败') }
  if (typeof body !== 'object' || body === null || !('data' in body) || !Array.isArray(body.data)) throw new Error('拉取模型列表失败')
  const ids: string[] = []
  for (const item of body.data) {
    if (typeof item !== 'object' || item === null || !('id' in item) || typeof item.id !== 'string') continue
    const id = item.id.trim()
    if (validModelId(id) && !ids.includes(id)) ids.push(id)
    if (ids.length === 50) break
  }
  if (ids.length === 0) throw new Error('拉取模型列表失败')
  return ids
}

export function setModelRoute(config: GatewayConfig, actor: string, slot: unknown, model: unknown): void {
  assertAdmin(config, actor)
  if (typeof slot !== 'string' || !(MODEL_SLOTS as readonly string[]).includes(slot)) throw new Error('invalid model route')
  if (model !== null && typeof model !== 'string') throw new Error('invalid model')
  const policy = readModelPolicy(config)
  if (model !== null && !policy.models.includes(model)) throw new Error('unknown model')
  if (model !== null && !existsSync(modelSecretFile(config))) throw new Error('configure the Qianwen API key first')
  policy.routes[slot as ModelSlot] = model === null ? null : { provider: 'qianwen', model }
  writePolicy(config, policy)
  appendAudit(config, { actor, action: 'models.route', target: slot, summary: model === null ? 'restored inherited route' : `selected ${model}` })
}

/** Overlay loaded after the sealed bundle. It restates known models so their input flags survive a later patch. */
export function writeQianwenLaunchPatch(config: GatewayConfig): void {
  const policy = readModelPolicy(config)
  const extras = policy.models.filter(id => !MODEL_CATALOG.some(model => model.id === id))
  const models = [
    ...MODEL_CATALOG.map(model => model.capabilities.some(item => item === 'image') ? { id: model.id, input: ['text', 'image'] } : { id: model.id }),
    ...extras.map(id => ({ id })),
  ]
  const disabled: JsExpr = { __jsExpr: 'process.env.DSH_MODEL_ROUTING_FILE === undefined' }
  const text = yaml.dump([{
    id: 'llm-pi-ai-qianwen', name: '@deepseek-ai/dsh-llm-pi-ai', disabled,
    config: { providers: { 'baoluo-qianwen': {
      api: 'openai-completions', baseURL: policy.endpoint, apiKeyEnv: 'DSH_QIANWEN_MANAGED_KEY',
      compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens' }, models,
    } } },
  }], { noRefs: true, schema: cordisSchema })
  atomicWrite(qianwenLaunchPatchFile(config), text)
}

/** No registry: the draft becomes the files every unassigned tenant already reads. */
export function applyLegacyModelPolicy(config: GatewayConfig, actor: string): { releaseId: string; policyRevision: string } {
  assertAdmin(config, actor)
  return withModelMutationLockSync(config, () => {
    const policy = readModelPolicy(config)
    const key = readOptional(modelSecretFile(config))
    if (Object.values(policy.routes).some(route => route !== null) && (key === undefined || key.toString('utf8').trim() === '')) {
      throw new Error('请先配置模型密钥')
    }
    const text = JSON.stringify(policy) + '\n'
    writePolicy(config, policy)
    atomicWrite(legacyModelPolicyFile(config), text)
    if (key !== undefined && key.toString('utf8').trim() !== '') atomicWrite(legacyModelKeyFile(config), key.toString('utf8').trim())
    writeQianwenLaunchPatch(config)
    appendAudit(config, { actor, action: 'models.publish', target: 'all', summary: 'applied model policy to legacy tenant files' })
    return { releaseId: 'legacy', policyRevision: 'live' }
  })
}
