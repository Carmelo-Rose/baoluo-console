import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { PLAN_MODEL_CATALOG, QIANWEN_PLAN_ENDPOINT } from '../src/admin-models.ts'

interface PlanModel {
  id: string
  reasoningEfforts?: false | Record<string, string>
}

interface PlanProvider {
  api: string
  baseURL: string
  compat: Record<string, unknown>
  models: PlanModel[]
}

/** Read the shipped overlay without executing its environment expressions. */
function deploymentProvider(): PlanProvider {
  const source = readFileSync(new URL('../bundle/product-pipeline.cordis.yml', import.meta.url), 'utf8')
  const schema = yaml.JSON_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar' }))
  const patches = yaml.load(source, { schema }) as Array<{
    insert?: Array<{ id: string; config?: { providers?: Record<string, PlanProvider> } }>
  }>
  const adapters = patches.flatMap(patch => patch.insert ?? []).filter(row => row.id === 'llm-pi-ai-qianwen')
  expect(adapters).toHaveLength(1)
  const provider = adapters[0]?.config?.providers?.['baoluo-qianwen-plan']
  if (!provider) throw new Error('Missing Token Plan provider in deployment overlay')
  return provider
}

const expected: Record<string, string[]> = {
  'qwen4-max': ['low', 'high', 'xhigh'],
  'qwen3.8-max': ['low', 'medium', 'xhigh'],
  'qwen3.8-flash': ['low', 'medium', 'xhigh'],
  'qwen3.6-flash': ['low', 'medium', 'xhigh'],
  'deepseek-v4.1-flash': ['low', 'high', 'max'],
  'deepseek-v4.1-flash-1017': ['low', 'high', 'max'],
  'deepseek-v4.1-flash-1214': ['low', 'high', 'max'],
  'deepseek-v4-pro-0813': ['low', 'high', 'max'],
  'deepseek-v4-flash-0731': ['low', 'high', 'max'],
  'glm-5.4': ['low', 'high', 'max'],
  'glm-5.3': ['low', 'high', 'max'],
  'deepseek-v4-pro': ['high', 'max'],
  'glm-5.2': ['high', 'max'],
  'qwen3.7-plus': [],
  'qwen3.7-max': [],
}

describe('Token Plan deployment reasoning levels', () => {
  it('covers every model the management console can authorize', () => {
    const provider = deploymentProvider()
    expect(provider.api).toBe('openai-completions')
    expect(provider.baseURL).toBe(QIANWEN_PLAN_ENDPOINT)
    expect(provider.compat.supportsReasoningEffort).toBe(true)
    expect(provider.compat.thinkingFormat ?? 'openai').toBe('openai')
    const ids = PLAN_MODEL_CATALOG.map(model => model.id).sort()
    expect(provider.models.map(model => model.id).sort()).toEqual(ids)
    expect(Object.keys(expected).sort()).toEqual(ids)
    for (const model of provider.models) {
      const levels = expected[model.id]
      const mapping = levels.length ? Object.fromEntries(levels.map(level => [level, level])) : false
      expect(model.reasoningEfforts, model.id).toEqual(mapping)
    }
  })
})
