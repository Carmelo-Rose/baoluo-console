/** Shared model routes owned by the management plane. Secrets never enter the policy. */
import { randomBytes } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assertAdmin } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import type { GatewayConfig } from './config.ts'
import { modelBaselines } from './admin-model-baselines.ts'
import { withModelMutationLockSync } from './model-mutation-lock.ts'

export const QIANWEN_ENDPOINT = 'https://maas.qianwenaiapi.com/compatible-mode/v1'
export const MODEL_SLOTS = ['conversation', 'imageToPrompt', 'videoToPrompt', 'dewuJudge', 'complianceVision', 'productAngle'] as const
export type ModelSlot = typeof MODEL_SLOTS[number]
type Selection = { provider: 'qianwen'; model: string }
export type ModelPolicy = { version: 1; endpoint: string; models: string[]; routes: Record<ModelSlot, Selection | null> }
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u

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
function modelPolicyMarker(config: GatewayConfig): string { return join(modelDraftDirectory(config), '.model-routing-initialized') }
export function liveModelRoutingFile(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), 'model-routing.json') }
export function liveQianwenKeyFile(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), '.qianwen-api-key') }
export function qianwenProviderPatchFile(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), 'qianwen-provider.cordis.patch.yml') }

const defaultModelIds: readonly string[] = MODEL_CATALOG.map(model => model.id)

function emptyPolicy(): ModelPolicy {
  return { version: 1, endpoint: QIANWEN_ENDPOINT, models: [...defaultModelIds], routes: Object.fromEntries(MODEL_SLOTS.map(slot => [slot, null])) as ModelPolicy['routes'] }
}

/** HTTPS, or HTTP only on localhost. No userinfo, query, or fragment. */
export function requireModelEndpoint(value: unknown): string {
  if (typeof value !== 'string') throw new Error('请输入有效的 API 地址')
  const endpoint = value.trim()
  let url: URL
  try { url = new URL(endpoint) } catch { throw new Error('请输入有效的 API 地址') }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!url.hostname || url.username || url.password || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) throw new Error('请输入有效的 API 地址')
  return endpoint
}

function parseModelIdList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 80
    || value.some(item => typeof item !== 'string' || !MODEL_ID.test(item))
    || new Set(value).size !== value.length) throw new Error('请填写有效的模型 ID')
  return value as string[]
}

function parseModelPolicy(text: string): ModelPolicy {
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null || !('version' in value) || value.version !== 1 || !('routes' in value)
    || typeof value.routes !== 'object' || value.routes === null || Array.isArray(value.routes)) throw new Error('invalid model routing policy')
  const routes = value.routes as Record<string, unknown>
  const result = emptyPolicy()
  if ('endpoint' in value && value.endpoint !== undefined) result.endpoint = requireModelEndpoint(value.endpoint)
  if ('models' in value && value.models !== undefined) result.models = parseModelIdList(value.models)
  for (const slot of MODEL_SLOTS) {
    const selection = routes[slot]
    if (selection === null) continue
    if (typeof selection !== 'object' || selection === null || !('provider' in selection) || selection.provider !== 'qianwen'
      || !('model' in selection) || typeof selection.model !== 'string' || !result.models.includes(selection.model)) throw new Error('invalid model routing policy')
    result.routes[slot] = { provider: 'qianwen', model: selection.model }
  }
  return result
}

function policyText(policy: ModelPolicy): string {
  return JSON.stringify({ version: 1, endpoint: policy.endpoint, models: policy.models, routes: policy.routes }) + '\n'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

export function modelPayload(config: GatewayConfig): object {
  const policy = readModelPolicy(config)
  return {
    endpoint: policy.endpoint,
    models: policy.models.map(id => MODEL_CATALOG.find(model => model.id === id) ?? { id, capabilities: [] }),
    routes: policy.routes, baseline: modelBaselines(config), credentialConfigured: existsSync(modelSecretFile(config)),
  }
}

export function setModelCredential(config: GatewayConfig, actor: string, value: unknown): void {
  assertAdmin(config, actor)
  if (typeof value !== 'string' || value.trim() === '' || value.length > 4096 || /[\r\n]/u.test(value)) throw new Error('invalid API key')
  atomicWrite(modelSecretFile(config), value.trim())
  appendAudit(config, { actor, action: 'models.credential', target: 'qianwen', summary: 'credential updated' })
}

export function setModelRoute(config: GatewayConfig, actor: string, slot: unknown, model: unknown): void {
  assertAdmin(config, actor)
  if (typeof slot !== 'string' || !(MODEL_SLOTS as readonly string[]).includes(slot)) throw new Error('invalid model route')
  if (model !== null && typeof model !== 'string') throw new Error('invalid model')
  if (model !== null && !existsSync(modelSecretFile(config))) throw new Error('configure the Qianwen API key first')
  const policy = readModelPolicy(config)
  if (model !== null && !policy.models.includes(model)) throw new Error('unknown model')
  policy.routes[slot as ModelSlot] = model === null ? null : { provider: 'qianwen', model }
  atomicWrite(modelPolicyFile(config), policyText(policy))
  appendAudit(config, { actor, action: 'models.route', target: slot, summary: model === null ? 'restored inherited route' : `selected ${model}` })
}

export function setModelEndpoint(config: GatewayConfig, actor: string, value: unknown): void {
  assertAdmin(config, actor)
  const policy = readModelPolicy(config)
  policy.endpoint = requireModelEndpoint(value)
  atomicWrite(modelPolicyFile(config), policyText(policy))
  appendAudit(config, { actor, action: 'models.endpoint', target: 'qianwen', summary: 'endpoint updated' })
}

export function setModelCatalog(config: GatewayConfig, actor: string, value: unknown): void {
  assertAdmin(config, actor)
  const models = parseModelIdList(value)
  const policy = readModelPolicy(config)
  if (MODEL_SLOTS.some(slot => {
    const selected = policy.routes[slot]
    return selected !== null && !models.includes(selected.model)
  })) throw new Error('模型仍被槽位使用')
  policy.models = models
  atomicWrite(modelPolicyFile(config), policyText(policy))
  appendAudit(config, { actor, action: 'models.catalog', target: 'qianwen', summary: `listed ${models.length} models` })
}

/** Ask the saved endpoint for model ids. The key stays on this machine. */
export async function discoverModelIds(config: GatewayConfig, actor: string): Promise<string[]> {
  assertAdmin(config, actor)
  const policy = readModelPolicy(config)
  if (!existsSync(modelSecretFile(config))) throw new Error('请先配置模型密钥')
  const key = readFileSync(modelSecretFile(config), 'utf8').trim()
  const base = policy.endpoint.endsWith('/') ? policy.endpoint : `${policy.endpoint}/`
  let response: Response
  try {
    response = await fetch(new URL('models', base), {
      headers: { authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    })
  } catch { throw new Error('无法读取模型列表，请核对地址和密钥') }
  if (!response.ok) throw new Error('无法读取模型列表，请核对地址和密钥')
  const text = await response.text()
  if (text.length > 1_000_000) throw new Error('无法读取模型列表，请核对地址和密钥')
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new Error('无法读取模型列表，请核对地址和密钥') }
  const data = isRecord(parsed) && Array.isArray(parsed.data) ? parsed.data : undefined
  if (data === undefined) throw new Error('无法读取模型列表，请核对地址和密钥')
  const ids: string[] = []
  for (const item of data) {
    if (!isRecord(item) || typeof item.id !== 'string' || !MODEL_ID.test(item.id) || ids.includes(item.id)) continue
    ids.push(item.id)
    if (ids.length === 80) break
  }
  if (ids.length === 0) throw new Error('无法读取模型列表，请核对地址和密钥')
  return ids
}

/** Startup patch: replace only the provider address, and add ids the sealed catalog does not list. */
export function writeQianwenProviderPatch(config: GatewayConfig, policy = readModelPolicy(config)): void {
  const extras = policy.models.filter(id => !defaultModelIds.includes(id))
  const lines = [
    '- id: llm-pi-ai-qianwen',
    '  config:',
    '    providers:',
    '      baoluo-qianwen:',
    `        baseURL: ${JSON.stringify(policy.endpoint)}`,
  ]
  if (extras.length > 0) {
    lines.push('        models:')
    for (const id of extras) lines.push(`          - id: ${id}`)
  }
  atomicWrite(qianwenProviderPatchFile(config), lines.join('\n') + '\n')
}

/** Copy the saved draft onto the files unassigned tenants already read. */
export function applyLegacyModelPolicy(config: GatewayConfig): void {
  const policy = readModelPolicy(config)
  if (Object.values(policy.routes).some(route => route !== null) && !existsSync(modelSecretFile(config))) throw new Error('请先配置模型密钥')
  const text = policyText(policy)
  atomicWrite(modelPolicyFile(config), text)
  atomicWrite(liveModelRoutingFile(config), text)
  if (existsSync(modelSecretFile(config))) atomicWrite(liveQianwenKeyFile(config), readFileSync(modelSecretFile(config), 'utf8'))
  writeQianwenProviderPatch(config, policy)
}
