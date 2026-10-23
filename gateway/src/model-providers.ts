/** Console-owned OpenAI-compatible model routes. No existing DSH settings are rewritten. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import yaml from 'js-yaml'
import type { GatewayConfig } from './config.ts'
import { assertAdmin } from './admin-authorization.ts'
import { isJsExpr, loadCordisYaml, type JsExpr } from './cordis-yaml.ts'

export interface ModelProvider {
  id: string
  name: string
  api: 'openai-completions' | 'openai-responses'
  baseURL: string
  models: string[]
  apiKey: string
}

export type PublicModelProvider = Omit<ModelProvider, 'apiKey'> & { hasKey: boolean }

export function modelProvidersFile(config: GatewayConfig): string { return join(dirname(config.consoleSettingsFile), 'model-providers.yaml') }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Read only the console-owned document, never a tenant's credentials. */
export function loadModelProviders(config: GatewayConfig): ModelProvider[] {
  let source: string
  try { source = readFileSync(modelProvidersFile(config), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  let parsed: unknown
  try { parsed = yaml.load(source) } catch { throw new Error('模型供应商配置文件格式无效') }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.providers)) {
    throw new Error('模型供应商配置文件格式无效')
  }
  return parsed.providers.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string'
      || (entry.api !== 'openai-completions' && entry.api !== 'openai-responses')
      || typeof entry.baseURL !== 'string' || !Array.isArray(entry.models)
      || entry.models.some(model => typeof model !== 'string') || typeof entry.apiKey !== 'string') {
      throw new Error('模型供应商配置文件格式无效')
    }
    return entry as unknown as ModelProvider
  })
}

export function publicModelProviders(config: GatewayConfig): PublicModelProvider[] {
  return loadModelProviders(config).map(({ apiKey, ...provider }) => ({ ...provider, hasKey: apiKey.length > 0 }))
}

function save(config: GatewayConfig, providers: ModelProvider[]): void {
  const target = modelProvidersFile(config)
  const staging = `${target}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(staging, yaml.dump({ version: 1, providers }, { noRefs: true }), { mode: 0o600 })
    renameSync(staging, target)
  } catch (error) {
    if (existsSync(staging)) { try { rmSync(staging) } catch { /* preserve original failure */ } }
    throw error
  }
}

export function putModelProvider(config: GatewayConfig, actor: string, raw: Record<string, unknown>, id?: string): PublicModelProvider {
  assertAdmin(config, actor)
  const providers = loadModelProviders(config)
  const previous = id === undefined ? undefined : providers.find(provider => provider.id === id)
  if (id !== undefined && previous === undefined) throw new Error('模型供应商不存在')
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (name.length < 1 || name.length > 80) throw new Error('供应商名称长度须为 1–80 字符')
  if (providers.some(provider => provider.id !== id && provider.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('供应商名称已存在')
  }
  const api = raw.api
  if (api !== 'openai-completions' && api !== 'openai-responses') throw new Error('请选择受支持的接口协议')
  const baseURL = typeof raw.baseURL === 'string' ? raw.baseURL.trim() : ''
  let url: URL
  try { url = new URL(baseURL) } catch { throw new Error('请输入有效的 API 地址') }
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('API 地址须为不含账号、查询参数的 HTTP(S) 地址')
  }
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('非本机 API 地址须使用 HTTPS')
  }
  const models = Array.isArray(raw.models) ? raw.models : []
  if (models.length < 1 || models.length > 50 || models.some(model => typeof model !== 'string' || !model.trim() || model.length > 120)) {
    throw new Error('请填写 1–50 个有效模型 ID')
  }
  const cleanModels = models.map((model: string) => model.trim())
  if (new Set(cleanModels).size !== cleanModels.length) throw new Error('模型 ID 不能重复')
  const suppliedKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
  const apiKey = suppliedKey || previous?.apiKey || ''
  if (!apiKey) throw new Error('请输入 API 密钥')
  if (apiKey.length > 8192 || /[\r\n]/u.test(apiKey)) throw new Error('API 密钥格式无效')
  const provider: ModelProvider = { id: id ?? `baoluo-${randomUUID()}`, name, api, baseURL, models: cleanModels, apiKey }
  save(config, [...providers.filter(item => item.id !== id), provider])
  const { apiKey: _, ...visible } = provider
  return { ...visible, hasKey: true }
}

export function deleteModelProvider(config: GatewayConfig, actor: string, id: string): void {
  assertAdmin(config, actor)
  const providers = loadModelProviders(config)
  if (!providers.some(provider => provider.id === id)) throw new Error('模型供应商不存在')
  save(config, providers.filter(provider => provider.id !== id))
}

function credentialRef(id: string): string { return `BAOLUO_MODEL_${id.slice(7).replaceAll('-', '_').toUpperCase()}` }

/** Synchronize only our refs before a stopped tenant starts; preserve other keys and records. */
export function syncModelCredentials(config: GatewayConfig, home: string): void {
  const providers = loadModelProviders(config)
  const target = join(home, '.credentials.yaml')
  if (providers.length === 0 && !existsSync(target)) return
  let document: Record<string, unknown> = { version: 1 }
  if (existsSync(target)) {
    let parsed: unknown
    try { parsed = yaml.load(readFileSync(target, 'utf8')) } catch { throw new Error('成员凭据文件格式无效，模型供应商配置未应用') }
    if (!isRecord(parsed) || parsed.version !== 1 || (parsed.refs !== undefined && !isRecord(parsed.refs))) {
      throw new Error('成员凭据文件格式无效，模型供应商配置未应用')
    }
    document = parsed
  }
  const refs: Record<string, unknown> = { ...(isRecord(document.refs) ? document.refs : {}) }
  const desired = Object.fromEntries(providers.map(provider => [credentialRef(provider.id), provider.apiKey]))
  let changed = false
  for (const ref of Object.keys(refs)) {
    if (ref.startsWith('BAOLUO_MODEL_') && !(ref in desired)) { delete refs[ref]; changed = true }
  }
  for (const [ref, key] of Object.entries(desired)) {
    if (refs[ref] !== key) { refs[ref] = key; changed = true }
  }
  if (!changed) return
  mkdirSync(home, { recursive: true })
  const staging = `${target}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(staging, yaml.dump({ ...document, refs }, { noRefs: true }), { mode: 0o600 })
    renameSync(staging, target)
  } catch (error) {
    if (existsSync(staging)) { try { rmSync(staging) } catch { /* preserve original failure */ } }
    throw error
  }
}

const cordisSchema = yaml.JSON_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar', predicate: isJsExpr, represent: (value: object) => (value as JsExpr).__jsExpr,
}))

/** The last existing llm-pi-ai config before our CLI patch wins, as in DSH composition. */
function existingAdapterConfig(paths: string[]): Record<string, unknown> {
  let current: Record<string, unknown> = {}
  for (const path of paths) {
    if (!existsSync(path)) continue
    let document: unknown
    try { document = loadCordisYaml(readFileSync(path, 'utf8')) }
    catch { throw new Error('现有模型配置补丁格式无效，管理台配置未应用') }
    if (!Array.isArray(document)) continue
    for (const patch of document) {
      if (!isRecord(patch) || patch.id !== 'llm-pi-ai') continue
      if (patch.config !== undefined && !isRecord(patch.config)) throw new Error('现有模型配置格式无效，管理台配置未应用')
      if (isRecord(patch.config)) current = patch.config
    }
  }
  return current
}

/** Add console routes to the existing DSH adapter without dropping tenant routes. */
export function modelProviderLaunch(config: GatewayConfig, home?: string, rolePatches: readonly string[] = []): { patch?: string; env: NodeJS.ProcessEnv } {
  const providers = loadModelProviders(config)
  if (providers.length === 0) return { env: {} }
  const revision = createHash('sha256').update(JSON.stringify(providers)).digest('hex')
  const env: NodeJS.ProcessEnv = { DSH_BAOLUO_MODEL_REVISION: revision }
  const routes: Record<string, unknown> = {}
  for (const provider of providers) {
    routes[provider.id] = {
      displayName: provider.name,
      api: provider.api,
      baseURL: provider.baseURL,
      apiKeyEnv: credentialRef(provider.id),
      models: provider.models.map(id => ({ id })),
    }
  }
  const existing = existingAdapterConfig([
    ...(config.baseCompositionFiles ?? []),
    ...(home === undefined ? [] : [join(home, 'profiles', 'web', 'cordis.patch.yml'), join(home, 'cordis.patch.yml')]),
    ...config.patches,
    ...rolePatches,
  ])
  if (existing.providers !== undefined && !isRecord(existing.providers)) throw new Error('现有模型供应商配置格式无效，管理台配置未应用')
  const previous = isRecord(existing.providers) ? existing.providers : {}
  if (Object.keys(routes).some(id => id in previous)) throw new Error('管理台供应商 ID 与现有模型配置冲突')
  const patch = home === undefined
    ? join(dirname(config.consoleSettingsFile), 'model-providers.cordis.patch.yml')
    : join(home, 'baoluo-model-providers.cordis.patch.yml')
  const content = yaml.dump([{ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { ...existing, providers: { ...previous, ...routes } } }], { noRefs: true, schema: cordisSchema })
  if (!existsSync(patch) || readFileSync(patch, 'utf8') !== content) {
    const staging = `${patch}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(staging, content, { mode: 0o600 })
    renameSync(staging, patch)
  }
  return { patch, env }
}
