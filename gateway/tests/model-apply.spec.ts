import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { loadCordisYaml } from '../src/cordis-yaml.ts'
import { withConsoleAdmin } from '../src/admin-principal.ts'
import {
  QIANWEN_ENDPOINT, legacyModelKeyFile, legacyModelPolicyFile, modelPolicyFile,
  qianwenLaunchPatchFile, readModelPolicy, setModelCredential, setModelEndpoint, setModelList, setModelRoute,
} from '../src/admin-models.ts'
import { publishAllModelPolicy } from '../src/admin-model-deployments.ts'
import { resolveTenantManagedRoots, tenantLaunch } from '../src/supervisor.ts'

let root: string
let config: GatewayConfig

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'model-apply-'))
  const file = join(root, 'gateway.yaml')
  writeFileSync(file, `tenants:\n  root: '${root.replaceAll('\\', '/')}/tenants'\n`)
  config = loadGatewayConfig(file)
  config.consoleSettingsFile = join(root, 'settings.yaml')
  config.auditFile = join(root, 'audit.jsonl')
  config.usersFile = join(root, 'users.yaml')
  config.patches = [join(root, 'product-pipeline.cordis.yml')]
  config.repoRoot = root
  mkdirSync(config.tenantRoot, { recursive: true })
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('model policy files', () => {
  it('reads an old policy that has no endpoint or model list', () => {
    mkdirSync(join(root, 'model-drafts'), { recursive: true })
    writeFileSync(modelPolicyFile(config), JSON.stringify({ version: 1, routes: {
      conversation: { provider: 'qianwen', model: 'qwen3.8-max' }, imageToPrompt: null, videoToPrompt: null,
      dewuJudge: null, complianceVision: null, productAngle: null,
    } }) + '\n')
    const policy = readModelPolicy(config)
    expect(policy.endpoint).toBe(QIANWEN_ENDPOINT)
    expect(policy.models).toContain('qwen3.8-max')
    expect(policy.routes.conversation).toEqual({ provider: 'qianwen', model: 'qwen3.8-max' })
  })

  it('rejects an endpoint that is not plain https', () => {
    expect(() => withConsoleAdmin('operator', () => setModelEndpoint(config, 'operator', 'http://example.test/v1'))).toThrow(/API 地址/)
  })

  it('applies the draft onto the files an unassigned tenant reads, and the launch patch keeps known model inputs', () => {
    const endpoint = 'https://token-plan.example.test/compatible-mode/v1'
    withConsoleAdmin('operator', () => {
      setModelCredential(config, 'operator', 'draft-key')
      setModelEndpoint(config, 'operator', endpoint)
      setModelList(config, 'operator', ['qwen3.8-max', 'extra-model'])
      setModelRoute(config, 'operator', 'conversation', 'extra-model')
      expect(publishAllModelPolicy(config, 'operator', undefined)).toEqual({ releaseId: 'legacy', policyRevision: 'live' })
    })
    const live = readFileSync(legacyModelPolicyFile(config), 'utf8')
    expect(live).toBe(readFileSync(modelPolicyFile(config), 'utf8'))
    expect(JSON.parse(live).endpoint).toBe(endpoint)
    expect(JSON.parse(live).routes.conversation).toEqual({ provider: 'qianwen', model: 'extra-model' })
    expect(readFileSync(legacyModelKeyFile(config), 'utf8')).toBe('draft-key')
    const patch = loadCordisYaml(readFileSync(qianwenLaunchPatchFile(config), 'utf8')) as { config: { providers: { 'baoluo-qianwen': { baseURL: string, models: { id: string, input?: string[] }[] } } } }[]
    const provider = patch[0]!.config.providers['baoluo-qianwen']
    expect(provider.baseURL).toBe(endpoint)
    expect(provider.models.find(model => model.id === 'qwen3.8-max')?.input).toEqual(['text', 'image'])
    expect(provider.models.find(model => model.id === 'extra-model')?.input).toBeUndefined()
    const home = join(config.tenantRoot, 'ada')
    const launch = tenantLaunch(config, { user: 'ada', home, port: 4100 }, resolveTenantManagedRoots(home), { rolePatches: [], isAdmin: false })
    const patchArg = launch.args.indexOf(qianwenLaunchPatchFile(config))
    expect(launch.args[patchArg - 1]).toBe('--patch')
    expect(launch.args.indexOf(config.patches[0]!)).toBeLessThan(patchArg)
    expect(launch.env.DSH_MODEL_ROUTING_FILE).toBe(legacyModelPolicyFile(config))
  })
})
