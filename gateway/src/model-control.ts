/** Independent signed, loopback-only model control plane; never starts tenants. */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadGatewayConfig, type GatewayConfig } from './config.ts'
import { InternalAdmin } from './internal-admin.ts'
import { BODY_TOO_LARGE, readBody, sendPayloadTooLarge } from './http-body.ts'
import { initializeModelPolicy, modelPayload, modelSecretFile, setModelCredential, setModelRoute } from './admin-models.ts'
import { deploymentPayload, publishModelPolicy, publishAllModelPolicy } from './admin-model-deployments.ts'
import { sendRevision } from './admin-revision.ts'

export function createModelControl(config: GatewayConfig, defaultReleaseId?: string, gatewayAdminPort?: number): InternalAdmin {
  // Use the same isolated draft credential as the regular Gateway model API.
  config.modelCredentialFile = modelSecretFile(config)
  initializeModelPolicy(config)
  const gatewayKey = gatewayAdminPort === undefined ? undefined : readFileSync(config.internalAdmin!.credentialFile, 'utf8').trim()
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
        ['/__gw/admin/api/models/route', 'PUT'], ['/__gw/admin/api/models/credential', 'PUT'], ['/__gw/admin/api/models/publish', 'POST'], ['/__gw/admin/api/models/publish-all', 'POST'],
      ])
      if (allowed.get(path) !== req.method) { reply(404, { error: 'not found' }); return }
      const raw = await readBody(req, 256 * 1024)
      if (raw === BODY_TOO_LARGE) { sendPayloadTooLarge(res); return }
      const body: unknown = raw === undefined ? undefined : JSON.parse(raw)
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('请填写有效配置')
      const data = body as Record<string, unknown>
      if (req.method === 'POST' && gatewayAdminPort !== undefined && gatewayKey !== undefined) {
        const endpoint = `/internal/admin/v1/models/${path.endsWith('/publish-all') ? 'publish-all' : 'publish'}`
        const payload = JSON.stringify(path.endsWith('/publish-all') ? { defaultReleaseId } : data)
        const timestamp = String(Date.now())
        const nonce = randomBytes(16).toString('hex')
        const digest = createHash('sha256').update(payload).digest('hex')
        const revision = typeof req.headers['if-match'] === 'string' ? req.headers['if-match'] : ''
        const canonical = ['POST', endpoint, actor, timestamp, nonce, digest, revision].join('\n')
        let upstream: Response
        let result: string
        try {
          upstream = await fetch(`http://127.0.0.1:${gatewayAdminPort}${endpoint}`, {
            method: 'POST', body: payload, redirect: 'error', signal: AbortSignal.timeout(15_000),
            headers: { authorization: `Bearer ${gatewayKey}`, 'if-match': revision, 'x-baoluo-actor': actor,
              'x-baoluo-timestamp': timestamp, 'x-baoluo-nonce': nonce,
              'x-baoluo-signature': createHmac('sha256', gatewayKey).update(canonical).digest('hex') },
          })
          result = await upstream.text()
        } catch (error: unknown) {
          console.error('model control: could not confirm publication through Gateway', error)
          reply(502, { error: '未能确认模型发布结果，请刷新后核对当前策略' })
          return
        }
        const etag = upstream.headers.get('etag')
        if (etag !== null) res.setHeader('etag', etag)
        res.writeHead(upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(result)
        return
      }
      if (path.endsWith('/route')) setModelRoute(config, actor, data.slot, data.model, data.provider ?? 'qianwen-plan')
      else if (path.endsWith('/credential')) setModelCredential(config, actor, data.apiKey, data.provider ?? 'qianwen-plan')
      else if (path.endsWith('/publish-all')) { reply(200, { ok: true, assignment: publishAllModelPolicy(config, actor, defaultReleaseId) }); return }
      else { reply(200, { ok: true, assignment: publishModelPolicy(config, actor, data.tenant, data.releaseId) }); return }
      reply(200, { ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const safe = ['缺少已验证的正式默认运行版本', '模型发布不能更改租户运行版本', '请先配置模型密钥', '请选择已有租户', '租户发布配置正在更新，请稍后刷新重试'].includes(message)
      reply(400, { error: safe ? message : '模型配置无效或发布失败，请刷新后核对租户和密钥' })
    }
  }, gatewayAdminPort !== undefined)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [configFile, policyRoot, portText] = process.argv.slice(2)
  if (!configFile || !policyRoot || !/^\d+$/.test(portText ?? '')) throw new Error('usage: model-control CONFIG POLICY_ROOT PORT')
  const port = Number(portText)
  if (port < 1024 || port > 65535) throw new Error('invalid model control port')
  const config = loadGatewayConfig(configFile)
  const gatewayAdminPort = config.internalAdmin!.port
  if (gatewayAdminPort === port) throw new Error('model control and Gateway admin ports must differ')
  config.policyRoot = resolve(policyRoot)
  config.modelCredentialFile = modelSecretFile(config)
  config.internalAdmin = { ...config.internalAdmin!, port }
  const server = createModelControl(config, process.env.DSH_MODEL_DEFAULT_RELEASE, gatewayAdminPort)
  await server.listen()
  console.log(`model control: listening on 127.0.0.1:${port}`)
  process.on('SIGTERM', () => server.close())
  process.on('SIGINT', () => server.close())
}
