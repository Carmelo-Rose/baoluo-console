/** Loopback management API. Service credentials authenticate signed Console requests. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { handleAdminRequest } from './admin-routes.ts'
import { withConsoleAdmin } from './admin-principal.ts'
import { adminRevision, registerRevisionResponse } from './admin-revision.ts'
import { BODY_TOO_LARGE, cacheBody, readBody, sendPayloadTooLarge } from './http-body.ts'
import { ModelMutationBusyError, withModelMutationLock } from './model-mutation-lock.ts'
import type { GatewayConfig } from './config.ts'
import type { Supervisor } from './supervisor.ts'

export type AdminDispatcher = (req: IncomingMessage, res: ServerResponse, actor: string) => Promise<void>

const PREFIX = '/internal/admin/v1'

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export class InternalAdmin {
  readonly server: Server
  private readonly key: string
  private readonly nonces = new Map<string, number>()
  private mutations: Promise<void> = Promise.resolve()

  constructor(private readonly config: GatewayConfig, private readonly supervisor?: Supervisor, private readonly dispatcher?: AdminDispatcher,
    private readonly forwardsModelPublication = false) {
    if (config.internalAdmin === undefined) throw new Error('internalAdmin is required')
    this.key = readFileSync(config.internalAdmin.credentialFile, 'utf8').trim()
    if (this.key.length < 32) throw new Error('admin service credential must have at least 32 characters')
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) this.reply(res, 500, 'Gateway 管理请求失败')
        else res.end()
      })
    })
    this.server.requestTimeout = 15_000
    this.server.headersTimeout = 10_000
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.config.internalAdmin!.port, '127.0.0.1', () => {
        this.server.off('error', reject)
        resolve()
      })
    })
  }

  close(): void {
    this.server.closeAllConnections()
    this.server.close()
  }

  private reply(res: ServerResponse, status: number, error: string): void {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error }))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? ''
    if (!path.startsWith(`${PREFIX}/`) || req.socket.remoteAddress !== '127.0.0.1') {
      this.reply(res, 404, 'not found'); return
    }
    const header = (name: string): string => typeof req.headers[name] === 'string' ? req.headers[name] : ''
    const actor = header('x-baoluo-actor')
    const timestamp = header('x-baoluo-timestamp')
    const nonce = header('x-baoluo-nonce')
    const now = Date.now()
    for (const [used, expires] of this.nonces) if (expires < now) this.nonces.delete(used)
    if (!equal(header('authorization'), `Bearer ${this.key}`)
      || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(actor)
      || !/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 60_000
      || !/^[a-f0-9]{32}$/.test(nonce) || this.nonces.has(nonce)) {
      this.reply(res, 401, 'invalid service authentication'); return
    }
    const body = await readBody(req, 256 * 1024)
    if (body === BODY_TOO_LARGE) { sendPayloadTooLarge(res); return }
    if (body === undefined) { this.reply(res, 400, 'invalid request body'); return }
    const digest = createHash('sha256').update(body).digest('hex')
    const signed = [req.method ?? 'GET', path, actor, timestamp, nonce, digest, header('if-match')].join('\n')
    const signature = createHmac('sha256', this.key).update(signed).digest('hex')
    if (!equal(header('x-baoluo-signature'), signature)) { this.reply(res, 401, 'invalid management identity'); return }
    // The body read yields, so check the nonce again before claiming it.
    if (this.nonces.has(nonce)) { this.reply(res, 401, 'replayed request'); return }
    this.nonces.set(nonce, now + 120_000)
    cacheBody(req, body)
    const dispatch = async (): Promise<void> => {
      this.supervisor?.assertRootIdentity()
      const writes = req.method !== 'GET' && req.method !== 'HEAD'
      if (writes && !path.startsWith(`${PREFIX}/restart`) && !path.startsWith(`${PREFIX}/shutdown`)
        && !path.startsWith(`${PREFIX}/announce-restart`)) {
        if (!header('if-match')) { this.reply(res, 428, '请先刷新管理数据'); return }
        if (header('if-match') !== adminRevision(this.config)) { this.reply(res, 409, '配置已被其他管理员修改，请刷新后重试'); return }
      }
      registerRevisionResponse(res, this.config)
      req.url = '/__gw/admin/api' + path.slice(PREFIX.length)
      req.headers.origin = `http://${req.headers.host}`
      await withConsoleAdmin(actor, async () => {
        if (this.dispatcher !== undefined) await this.dispatcher(req, res, actor)
        else if (this.supervisor !== undefined) await handleAdminRequest(req, res, { config: this.config, supervisor: this.supervisor, user: actor })
        else this.reply(res, 503, 'management handler is unavailable')
      })
    }
    const dispatchMutation = async (): Promise<void> => {
      const endpoint = path.split('?', 1)[0]
      if (this.forwardsModelPublication && req.method === 'POST'
        && (endpoint === `${PREFIX}/models/publish` || endpoint === `${PREFIX}/models/publish-all`)) {
        await dispatch()
        return
      }
      if (endpoint !== `${PREFIX}/models` && !endpoint.startsWith(`${PREFIX}/models/`)) {
        await dispatch()
        return
      }
      // A missing precondition remains a 428 even while another writer owns
      // the lock. The revision comparison itself must run inside the lock.
      if (!header('if-match')) { this.reply(res, 428, '请先刷新管理数据'); return }
      try { await withModelMutationLock(this.config, dispatch) }
      catch (error) {
        if (!(error instanceof ModelMutationBusyError)) throw error
        this.reply(res, 409, '配置正在更新，请刷新后重试')
      }
    }
    if (req.method === 'GET' || req.method === 'HEAD') await dispatch()
    else {
      const current = this.mutations.then(dispatchMutation, dispatchMutation)
      this.mutations = current.catch(() => undefined)
      await current
    }
  }
}
