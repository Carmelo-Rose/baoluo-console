import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { modelBaselines } from '../src/admin-model-baselines.ts'
import type { GatewayConfig } from '../src/config.ts'

describe('model source observations', () => {
  let root: string | undefined
  afterEach(() => { if (root !== undefined) rmSync(root, { recursive: true, force: true }) })
  it('reports sanitized observed fields without treating them as effective routes', () => {
    root = mkdtempSync(join(tmpdir(), 'model-baseline-'))
    const tenants = join(root, 'tenants')
    for (const name of ['alice', 'bob']) {
      const folder = join(tenants, name, 'profiles', 'web')
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'cordis.patch.yml'), '- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-flash\n')
    }
    const overlay = join(root, 'overlay.yml')
    writeFileSync(overlay, `- insert:\n    - id: tool-video-to-prompt\n      config:\n        model: qwen3.8-omni-flash\n    - id: tool-dewu-sourcing\n      config:\n        judgeModel: !!js process.env.BASELINE_TEST_MODEL || 'fallback-model'\n    - id: product-compliance\n      config:\n        visionModel: !!js process.env.MY_SECRET || 'fallback-model'\n`)
    const previous = process.env.BASELINE_TEST_MODEL
    process.env.BASELINE_TEST_MODEL = 'observed-model'
    try {
      const baseline = modelBaselines({ tenantRoot: tenants, patches: [overlay] } as GatewayConfig)
      expect(baseline.conversation.observations).toEqual([{source:'tenant-profile',model:'deepseek-flash',provider:'deepseek-official',count:2}])
      expect(baseline.videoToPrompt.observations).toEqual([{source:'deployment-overlay',model:'qwen3.8-omni-flash',provider:null,count:1}])
      expect(baseline.dewuJudge.observations[0]?.model).toBe('observed-model')
      expect(baseline.complianceVision).toMatchObject({status:'unknown',observations:[]})
      expect(JSON.stringify(baseline)).not.toContain('alice')
    } finally {
      if (previous === undefined) delete process.env.BASELINE_TEST_MODEL
      else process.env.BASELINE_TEST_MODEL = previous
    }
  })
})
