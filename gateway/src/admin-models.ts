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
export type ModelPolicy = { version: 1; routes: Record<ModelSlot, Selection | null> }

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
    if (typeof selection !== 'object' || selection === null || !('provider' in selection) || selection.provider !== 'qianwen'
      || !('model' in selection) || typeof selection.model !== 'string' || !MODEL_CATALOG.some(model => model.id === selection.model)) throw new Error('invalid model routing policy')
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

export function modelPayload(config: GatewayConfig): object {
  return { endpoint: QIANWEN_ENDPOINT, models: MODEL_CATALOG, routes: readModelPolicy(config).routes, baseline: modelBaselines(config), credentialConfigured: existsSync(modelSecretFile(config)) }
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
  const entry = MODEL_CATALOG.find(item => item.id === model)
  if (model !== null && entry === undefined) throw new Error('unknown model')
  const required = slot === 'videoToPrompt' ? 'video' : slot === 'conversation' ? 'tools' : 'image'
  if (entry !== undefined && !(entry.capabilities as readonly string[]).includes(required)) throw new Error('model does not support this feature')
  if (model !== null && !existsSync(modelSecretFile(config))) throw new Error('configure the Qianwen API key first')
  const policy = readModelPolicy(config)
  policy.routes[slot as ModelSlot] = model === null ? null : { provider: 'qianwen', model }
  atomicWrite(modelPolicyFile(config), JSON.stringify(policy) + '\n')
  appendAudit(config, { actor, action: 'models.route', target: slot, summary: model === null ? 'restored inherited route' : `selected ${model}` })
}
