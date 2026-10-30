/** Shared model routes owned by the management plane. Secrets never enter the policy. */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assertAdmin } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import type { GatewayConfig } from './config.ts'
import { modelBaselines } from './admin-model-baselines.ts'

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

export function modelPolicyFile(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), 'model-routing.json') }
export function modelSecretFile(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), '.qianwen-api-key') }
function modelPolicyMarker(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), '.model-routing-initialized') }

function emptyPolicy(): ModelPolicy {
  return { version: 1, routes: Object.fromEntries(MODEL_SLOTS.map(slot => [slot, null])) as ModelPolicy['routes'] }
}

export function readModelPolicy(config: GatewayConfig): ModelPolicy {
  let text: string
  try { text = readFileSync(modelPolicyFile(config), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !existsSync(modelPolicyMarker(config))) return emptyPolicy()
    throw error
  }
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

/** Initialize once. A missing policy after initialization is an error, not a reset. */
export function initializeModelPolicy(config: GatewayConfig): void {
  mkdirSync(dirname(modelPolicyFile(config)), { recursive: true })
  if (!existsSync(modelPolicyFile(config))) {
    if (existsSync(modelPolicyMarker(config))) throw new Error('model routing policy is missing after initialization')
    try { writeFileSync(modelPolicyFile(config), JSON.stringify(emptyPolicy()) + '\n', { flag: 'wx', mode: 0o600 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  readModelPolicy(config)
  try { writeFileSync(modelPolicyMarker(config), '1\n', { flag: 'wx', mode: 0o600 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
}

function atomicWrite(path: string, value: string): void {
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
