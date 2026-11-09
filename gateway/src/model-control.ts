/** Independent signed, loopback-only model control plane; never starts tenants. */
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadGatewayConfig, type GatewayConfig } from './config.ts'
import { InternalAdmin } from './internal-admin.ts'
import { BODY_TOO_LARGE, readBody, sendPayloadTooLarge } from './http-body.ts'
import { discoverModelIds, initializeModelPolicy, modelPayload, modelSecretFile, setModelCatalog, setModelCredential, setModelEndpoint, setModelRoute } from './admin-models.ts'
import { deploymentPayload, publishModelPolicy, publishAllModelPolicy } from './admin-model-deployments.ts'
import { sendRevision } from './admin-revision.ts'

export function createModelControl(config: GatewayConfig, defaultReleaseId?: string): InternalAdmin {
  // Use the same isolated draft credential as the regular Gateway model API.
  config.modelCredentialFile = modelSecretFile(config)
  initializeModelPolicy(config)
  return new InternalAdmin(config, undefined, async (req, res, actor) => {
    const path = req.url ?? ''
    const reply = (status: number, payload: object): void => {
      sendRevision(res)
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(payload))
    }
    try {
      if (req.method === 'GET' && path === '/__gw/admin/api/models') { reply(200, modelPayload(config)); return }
      if (req.method === 'GET' && path === '/__gw/admin/api/models/deployments') { reply(200, deploymentPayload(config, defaultReleaseId)); return }
      const allowed = new Map([
        ['/__gw/admin/api/models/route', 'PUT'], ['/__gw/admin/api/models/credential', 'PUT'], ['/__gw/admin/api/models/endpoint', 'PUT'], ['/__gw/admin/api/models/catalog', 'PUT'], ['/__gw/admin/api/models/discover', 'POST'], ['/__gw/admin/api/models/publish', 'POST'], ['/__gw/admin/api/models/publish-all', 'POST'],
      ])
      if (allowed.get(path) !== req.method) { reply(404, { error: 'not found' }); return }
      const raw = await readBody(req, 256 * 1024)
      if (raw === BODY_TOO_LARGE) { sendPayloadTooLarge(res); return }
      const body: unknown = raw === undefined ? undefined : JSON.parse(raw)
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('请填写有效配置')
      const data = body as Record<string, unknown>
      if (path.endsWith('/route')) setModelRoute(config, actor, data.slot, data.model)
      else if (path.endsWith('/credential')) setModelCredential(config, actor, data.apiKey)
      else if (path.endsWith('/endpoint')) setModelEndpoint(config, actor, data.endpoint)
      else if (path.endsWith('/catalog')) setModelCatalog(config, actor, data.models)
      else if (path.endsWith('/discover')) { reply(200, { models: await discoverModelIds(config, actor) }); return }
      else if (path.endsWith('/publish-all')) { reply(200, { ok: true, assignment: publishAllModelPolicy(config, actor, defaultReleaseId) }); return }
      else { reply(200, { ok: true, assignment: publishModelPolicy(config, actor, data.tenant, data.releaseId) }); return }
      reply(200, { ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const safe = ['缺少已验证的正式默认运行版本', '模型发布不能更改租户运行版本', '请先配置模型密钥', '请选择已有租户', '租户发布配置正在更新，请稍后刷新重试', '请输入有效的 API 地址', '请填写有效的模型 ID', '模型仍被槽位使用', '无法读取模型列表，请核对地址和密钥'].includes(message)
      reply(400, { error: safe ? message : '模型配置无效或发布失败，请刷新后核对租户和密钥' })
    }
  })
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [configFile, policyRoot, portText] = process.argv.slice(2)
  if (!configFile || !policyRoot || !/^\d+$/.test(portText ?? '')) throw new Error('usage: model-control CONFIG POLICY_ROOT PORT')
  const port = Number(portText)
  if (port < 1024 || port > 65535) throw new Error('invalid model control port')
  const config = loadGatewayConfig(configFile)
  config.policyRoot = resolve(policyRoot)
  config.modelCredentialFile = modelSecretFile(config)
  config.internalAdmin = { ...config.internalAdmin!, port }
  const server = createModelControl(config, process.env.DSH_MODEL_DEFAULT_RELEASE)
  await server.listen()
  console.log(`model control: listening on 127.0.0.1:${port}`)
  process.on('SIGTERM', () => server.close())
  process.on('SIGINT', () => server.close())
}
