/** Non-authoritative, sanitized configuration observations for model routes. */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isJsExpr, loadCordisYaml } from './cordis-yaml.ts'
import type { GatewayConfig } from './config.ts'
import type { ModelSlot } from './admin-models.ts'

type Source = 'tenant-profile' | 'deployment-overlay'
type Observation = { source: Source; model: string; provider: string | null; count: number }
type Baseline = { status: 'observed' | 'unknown'; observations: Observation[]; unknownCount: number }
type Target = { slot: ModelSlot; row: string; modelField: string; providerField?: string }
const targets: Target[] = [
  { slot: 'conversation', row: 'agent-default-model', modelField: 'model', providerField: 'provider' },
  { slot: 'imageToPrompt', row: 'tool-image-to-prompt', modelField: 'model' },
  { slot: 'videoToPrompt', row: 'tool-video-to-prompt', modelField: 'model' },
  { slot: 'dewuJudge', row: 'tool-dewu-sourcing', modelField: 'judgeModel' },
  { slot: 'complianceVision', row: 'product-compliance', modelField: 'visionModel' },
  { slot: 'productAngle', row: 'product-pipeline', modelField: 'angleVisionModel' },
]

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function rows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(rows)
  if (!record(value)) return []
  return [value, ...rows(value.insert), ...Array.isArray(value.config) ? rows(value.config) : []]
}
function safeModel(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/u.test(value) || value.startsWith('sk-')) return undefined
  return value
}
function modelValue(value: unknown): string | undefined {
  if (isJsExpr(value)) {
    // Only inspect a simple model variable with a literal fallback; never evaluate JS.
    const match = /^process\.env\.([A-Z][A-Z0-9_]*MODEL)\s*\|\|\s*'([a-zA-Z0-9._/-]+)'$/u.exec(value.__jsExpr)
    if (match === null || match[1] === undefined || match[2] === undefined) return undefined
    return safeModel(process.env[match[1]] || match[2])
  }
  return safeModel(value)
}
function add(baseline: Baseline, source: Source, model: string, provider: string | null): void {
  const existing = baseline.observations.find(item => item.source === source && item.model === model && item.provider === provider)
  if (existing === undefined) baseline.observations.push({ source, model, provider, count: 1 })
  else existing.count++
  baseline.status = 'observed'
}
function inspectFile(file: string, source: Source, result: Record<ModelSlot, Baseline>): void {
  let entries: Record<string, unknown>[]
  try { entries = rows(loadCordisYaml(readFileSync(file, 'utf8'))) } catch {
    for (const target of targets) result[target.slot].unknownCount++
    return
  }
  for (const target of targets) {
    const matching = entries.filter(entry => entry.id === target.row && record(entry.config))
    if (matching.length === 0) { result[target.slot].unknownCount++; continue }
    for (const entry of matching) {
      if (!record(entry.config)) continue
      const model = modelValue(entry.config[target.modelField])
      if (model === undefined) { result[target.slot].unknownCount++; continue }
      const provider = target.providerField === undefined ? null : safeModel(entry.config[target.providerField]) ?? null
      add(result[target.slot], source, model, provider)
    }
  }
}

/** Report observed source fields without claiming they are effective runtime selections. */
export function modelBaselines(config: GatewayConfig): Record<ModelSlot, Baseline> {
  const empty = (): Baseline => ({ status: 'unknown', observations: [], unknownCount: 0 })
  const result: Record<ModelSlot, Baseline> = { conversation: empty(), imageToPrompt: empty(), videoToPrompt: empty(), dewuJudge: empty(), complianceVision: empty(), productAngle: empty() }
  for (const file of config.patches) inspectFile(file, 'deployment-overlay', result)
  try {
    for (const tenant of readdirSync(config.tenantRoot, { withFileTypes: true })) {
      if (tenant.isDirectory() && tenant.name !== '_template') {
        inspectFile(join(config.tenantRoot, tenant.name, 'profiles', 'web', 'cordis.patch.yml'), 'tenant-profile', result)
      }
    }
  } catch {
    for (const target of targets) result[target.slot].unknownCount++
  }
  return result
}
