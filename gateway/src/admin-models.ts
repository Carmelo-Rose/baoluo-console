/** Shared model routes owned by the management plane. Secrets never enter the policy. */
import { randomBytes } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assertAdmin } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import type { GatewayConfig } from './config.ts'
import { modelBaselines } from './admin-model-baselines.ts'
import { withModelMutationLockSync } from './model-mutation-lock.ts'

/** Token Plan host. */
export const QIANWEN_PLAN_ENDPOINT = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'
/**
 * `qianwen` remains readable so a policy saved against the removed platform
 * still loads. New routes accept Token Plan and the managed OpenAI pool.
 */
export const MODEL_PROVIDERS = ['qianwen', 'qianwen-plan', 'openai'] as const
export type ModelProvider = typeof MODEL_PROVIDERS[number]
export const OFFERED_MODEL_PROVIDERS = ['qianwen-plan', 'openai'] as const
export const DEFAULT_MODEL_PROVIDER: ModelProvider = 'qianwen-plan'
export const MODEL_SLOTS = ['conversation', 'imageToPrompt', 'videoToPrompt', 'dewuJudge', 'complianceVision', 'productAngle'] as const
export type ModelSlot = typeof MODEL_SLOTS[number]
type Selection = { provider: ModelProvider; model: string }
export type ModelPolicy = { version: 1; routes: Record<ModelSlot, Selection | null> }

/** Models the removed platform could name. Used only to keep those saved routes readable. */
const LEGACY_PLATFORM_CATALOG = [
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

/**
 * Token Plan personal text models, synced to the vendor table on 2026-12-08.
 * Image follows that table's 视觉理解 rows. Video stays only on the four Qwen
 * rows measured earlier against the plan endpoint; new rows are not given
 * video without that measurement. Every offered chat model declares tools.
 * `auto`, `decision-model`, `decision-model-preview`, and the generation
 * models (wan, qwen-image, qwen-audio, happyhorse) are not offered for these slots.
 */
export const PLAN_MODEL_CATALOG = [
  { id: 'qwen4-max', capabilities: ['text', 'image', 'tools'] },
  { id: 'qwen3.8-max', capabilities: ['text', 'image', 'video', 'tools'] },
  { id: 'qwen3.8-flash', capabilities: ['text', 'image', 'video', 'tools'] },
  { id: 'qwen3.7-plus', capabilities: ['text', 'image', 'video', 'tools'] },
  { id: 'qwen3.6-flash', capabilities: ['text', 'image', 'video', 'tools'] },
  { id: 'qwen3.7-max', capabilities: ['text', 'tools'] },
  { id: 'deepseek-v4.1-flash', capabilities: ['text', 'image', 'tools'] },
  { id: 'deepseek-v4.1-flash-1017', capabilities: ['text', 'image', 'tools'] },
  { id: 'deepseek-v4.1-flash-1214', capabilities: ['text', 'image', 'tools'] },
  { id: 'deepseek-v4-pro', capabilities: ['text', 'tools'] },
  { id: 'deepseek-v4-pro-0813', capabilities: ['text', 'tools'] },
  { id: 'deepseek-v4-flash-0731', capabilities: ['text', 'tools'] },
  { id: 'glm-5.4', capabilities: ['text', 'image', 'tools'] },
  { id: 'glm-5.3', capabilities: ['text', 'tools'] },
  { id: 'glm-5.2', capabilities: ['text', 'tools'] },
] as const

/** Models available through the managed OpenAI pool for conversation only. */
export const OPENAI_MODEL_CATALOG = [
  { id: 'gpt-6-luna', capabilities: ['text', 'tools'] },
  { id: 'gpt-6.1-terra', capabilities: ['text', 'tools'] },
  { id: 'gpt-6.3-astra', capabilities: ['text', 'tools'] },
] as const

type CatalogModel = { id: string; capabilities: readonly string[] }
function providerModels(provider: ModelProvider): readonly CatalogModel[] {
  return provider === 'qianwen-plan' ? PLAN_MODEL_CATALOG : provider === 'openai' ? OPENAI_MODEL_CATALOG : LEGACY_PLATFORM_CATALOG
}

/** Whether a catalogued model can run a tool-capable conversation route. */
export function isConfiguredConversationModel(provider: unknown, model: unknown): provider is ModelProvider {
  return isProvider(provider) && typeof model === 'string'
    && providerModels(provider).some(item => item.id === model && item.capabilities.includes('tools'))
}

export const PROVIDER_INFO: Record<typeof OFFERED_MODEL_PROVIDERS[number], { label: string; endpoint: string; api: 'openai-completions' | 'openai-responses'; models: readonly CatalogModel[] }> = {
  'qianwen-plan': { label: '千问 Plan', endpoint: QIANWEN_PLAN_ENDPOINT, api: 'openai-completions', models: PLAN_MODEL_CATALOG },
  openai: { label: 'OpenAI 托管池', endpoint: 'https://api.openai.com/v1', api: 'openai-responses', models: OPENAI_MODEL_CATALOG },
}

function isProvider(value: unknown): value is ModelProvider {
  return typeof value === 'string' && (MODEL_PROVIDERS as readonly string[]).includes(value)
}

function isOfferedProvider(value: unknown): value is typeof OFFERED_MODEL_PROVIDERS[number] {
  return typeof value === 'string' && (OFFERED_MODEL_PROVIDERS as readonly string[]).includes(value)
}

/** Draft model state is isolated from the legacy policy still used by unassigned tenants. */
export function modelDraftDirectory(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), 'model-drafts') }
export function modelPolicyFile(config: GatewayConfig): string { return join(modelDraftDirectory(config), 'model-routing.json') }
/**
 * The draft credential is protected and separate from the legacy tenant credential.
 * The historical platform key keeps the original path. The plan key sits beside it.
 */
export function modelSecretFile(config: GatewayConfig, provider: ModelProvider = 'qianwen'): string {
  const primary = config.modelCredentialFile ?? join(dirname(config.consoleSettingsFile), 'model-credentials', 'draft.key')
  return provider === 'qianwen' ? primary : join(dirname(primary), provider === 'qianwen-plan' ? 'draft-qianwen-plan.key' : 'draft-openai-managed.key')
}
function modelPolicyMarker(config: GatewayConfig): string { return join(modelDraftDirectory(config), '.model-routing-initialized') }

function emptyPolicy(): ModelPolicy {
  return { version: 1, routes: Object.fromEntries(MODEL_SLOTS.map(slot => [slot, null])) as ModelPolicy['routes'] }
}

function parseModelPolicy(text: string): ModelPolicy {
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null || !('version' in value) || value.version !== 1 || !('routes' in value)
    || typeof value.routes !== 'object' || value.routes === null || Array.isArray(value.routes)) throw new Error('invalid model routing policy')
  const routes = value.routes as Record<string, unknown>
  const result = emptyPolicy()
  for (const slot of MODEL_SLOTS) {
    const selection = routes[slot]
    if (selection === null) continue
    if (typeof selection !== 'object' || selection === null || !('provider' in selection) || !isProvider(selection.provider)
      || !('model' in selection) || typeof selection.model !== 'string'
      || (selection.provider === 'openai' && slot !== 'conversation')
      || !providerModels(selection.provider).some(model => model.id === selection.model)) throw new Error('invalid model routing policy')
    result.routes[slot] = { provider: selection.provider, model: selection.model }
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
    for (const provider of new Set(Object.values(policy.routes).flatMap(route => route === null ? [] : [route.provider]))) {
      const credential = readOptional(modelSecretFile(config, provider))
      if (credential === undefined || credential.toString('utf8').trim() === '') throw new Error('model routes require a credential')
    }
    if (!existsSync(modelPolicyMarker(config))) createProtectedFile(modelPolicyMarker(config), '1\n')
  })
}

export function atomicWrite(path: string, value: string | Buffer): void {
  // Fresh installs do not have a model-credentials directory yet.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  try { writeFileSync(tmp, value, { mode: 0o600, flag: 'wx' }); renameSync(tmp, path) }
  finally { if (existsSync(tmp)) unlinkSync(tmp) }
}

export function modelPayload(config: GatewayConfig): object {
  return {
    // Top-level fields describe the only offered provider for older clients.
    endpoint: QIANWEN_PLAN_ENDPOINT, models: PLAN_MODEL_CATALOG, routes: readModelPolicy(config).routes, baseline: modelBaselines(config),
    credentialConfigured: existsSync(modelSecretFile(config, DEFAULT_MODEL_PROVIDER)),
    providers: OFFERED_MODEL_PROVIDERS.map(id => ({
      id, label: PROVIDER_INFO[id].label, endpoint: PROVIDER_INFO[id].endpoint, api: PROVIDER_INFO[id].api, models: PROVIDER_INFO[id].models,
      credentialConfigured: existsSync(modelSecretFile(config, id)),
    })),
  }
}

export function setModelCredential(config: GatewayConfig, actor: string, value: unknown, provider: unknown = DEFAULT_MODEL_PROVIDER): void {
  assertAdmin(config, actor)
  if (!isOfferedProvider(provider)) throw new Error('invalid model provider')
  if (typeof value !== 'string' || value.trim() === '' || value.length > 4096 || /[\r\n]/u.test(value)) throw new Error('invalid API key')
  atomicWrite(modelSecretFile(config, provider), value.trim())
  appendAudit(config, { actor, action: 'models.credential', target: provider, summary: 'credential updated' })
}

export function setModelRoute(config: GatewayConfig, actor: string, slot: unknown, model: unknown, provider: unknown = DEFAULT_MODEL_PROVIDER): void {
  assertAdmin(config, actor)
  if (typeof slot !== 'string' || !(MODEL_SLOTS as readonly string[]).includes(slot)) throw new Error('invalid model route')
  if (!isOfferedProvider(provider)) throw new Error('invalid model provider')
  if (provider === 'openai' && slot !== 'conversation') throw new Error('OpenAI 托管池仅支持对话模型')
  if (model !== null && typeof model !== 'string') throw new Error('invalid model')
  const entry = providerModels(provider).find(item => item.id === model)
  if (model !== null && entry === undefined) throw new Error('unknown model')
  const required = slot === 'videoToPrompt' ? 'video' : slot === 'conversation' ? 'tools' : 'image'
  if (entry !== undefined && !entry.capabilities.includes(required)) throw new Error('model does not support this feature')
  if (model !== null && !existsSync(modelSecretFile(config, provider))) throw new Error(`configure the ${PROVIDER_INFO[provider].label} API key first`)
  const policy = readModelPolicy(config)
  policy.routes[slot as ModelSlot] = model === null ? null : { provider, model }
  atomicWrite(modelPolicyFile(config), JSON.stringify(policy) + '\n')
  appendAudit(config, { actor, action: 'models.route', target: slot, summary: model === null ? 'restored inherited route' : `selected ${provider}/${model}` })
}
