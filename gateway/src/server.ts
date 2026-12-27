/**
 * Route assembly: the login pages the gateway owns, and the proxy for
 * everything else.
 *
 *   GET  /__gw/login    the login form, or the account page when already signed in
 *   POST /__gw/login    check users.yaml, mint `dsh-gw`, redirect to /
 *   POST /__gw/logout   clear `dsh-gw` and return to the login form
 *   GET  /__gw/link     confirm page for a one-time login link
 *   POST /__gw/link     consume the link, mint `dsh-gw`, redirect to /
 *   GET  /__gw/status   identify a Gateway deployment without exposing identity
 *   GET  /__gw/whoami   the signed-in user as JSON, for the tenant's sidebar account menu
 *   GET  /__gw/release-features   enabled business feature IDs for the signed-in user
 *   GET  /__gw/directory  login names for the workbench share picker
 *   POST /__gw/prepare  start the signed-in account's backend; see {@link Gateway.prepare}
 *   POST /__gw/internal/report-shares  loopback report copy, bearer token, not a browser cookie
 *   /__gw/admin*        the admin console, for holders of an `admin.roles` role
 *   *                   require `dsh-gw`; a document whose backend is not ready gets the
 *                       waiting page, and everything else proxies to that user's backend
 *
 * The admin console is mounted here, in the gateway, rather than in a tenant
 * backend for two reasons: this is the only process outside every tenant's
 * trust domain, and it is the only one that can see or stop the others.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { assertSameOrigin, effectiveRole } from './admin-authorization.ts'
import { handleAdminRequest, isAdminPath, shouldOfferConsole } from './admin-routes.ts'
import type { GatewayConfig } from './config.ts'
import { effectiveLuopan } from './console-settings.ts'
import { ConversationUsageScheduler, tenantWeeklyUsageView } from './conversation-usage.ts'
import { BODY_TOO_LARGE, readBody, sendPayloadTooLarge } from './http-body.ts'
import { productStatuses } from './feedback-ledger.ts'
import { historyIdentity } from './history-identity.ts'
import { InternalAdmin } from './internal-admin.ts'
import { consumeLoginLink, LOGIN_LINK_PATH, peekLoginLink } from './login-links.ts'
import { renderAccountPage, renderLinkConfirmPage, renderLoginPage, renderStatusPage, renderWaitingPage } from './login-page.ts'
import { handleLuopanDelivery, LUOPAN_DELIVERIES_PATH } from './luopan-deliveries.ts'
import { canonicalTenantRoot } from './luopan-holds.ts'
import { handleReportShare, REPORT_SHARES_PATH } from './report-shares.ts'
import { reportDestination, signLoginReturn, verifyLoginReturn } from './login-return.ts'
import { proxyHttp, proxyUpgrade } from './proxy.ts'
import {
  MAX_PRODUCT_BODY_BYTES, parseProductSubmission, PRODUCT_FEEDBACK_PATH, ProductFeedbackConflictError, ProductFeedbackPageError,
  productFeedbackPage, productScope, saveProductFeedback,
} from './product-feedback.ts'
import {
  clearedSessionCookie, GATEWAY_COOKIE, mintSession, readCookie, serializeSessionCookie, verifySession,
} from './session-cookie.ts'
import { BackendsBusyError, Supervisor } from './supervisor.ts'
import { type GatewayUser, labelOf, loadUsers, resolveLoginUser, verifyPassword } from './users.ts'
import { isVideoRemakePath, releaseMediaKind, sendDisabledVideoRemake, VideoRemake, VIDEO_REMAKE_EVENT_PATH, VIDEO_REMAKE_INBOX_PATH } from './video-remake.ts'
import { VIDEO_REMAKE_OPERATOR_EVENT_PATH, videoRemakeDailyDate } from './video-remake-jalen.ts'
import { acquireTenantRoot, type TenantRootLease } from './tenant-root-lease.ts'

/** Cap on the login form body; anything larger is not a login. */
const MAX_BODY_BYTES = 8192

const LOGIN_PATH = '/__gw/login'
const LOGOUT_PATH = '/__gw/logout'
const STATUS_PATH = '/__gw/status'
const WHOAMI_PATH = '/__gw/whoami'
const WEEKLY_USAGE_PATH = '/__gw/usage/weekly'
const RELEASE_FEATURES_PATH = '/__gw/release-features'
/** Login-name list for the workbench share picker. Gateway-owned; never proxied. */
const DIRECTORY_PATH = '/__gw/directory'
/** Starts only the signed-in account's backend. See {@link Gateway.prepare}. */
const PREPARE_PATH = '/__gw/prepare'

/** Shown when the backend pool is full and no idle backend can be reclaimed. */
const BUSY_DETAIL = '当前同时在线的会话已达上限，请稍后重试，或让暂时不用的同事关掉页面。'

function sendHtml(res: ServerResponse, status: number, html: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    ...extra,
  })
  res.end(html)
}

function redirect(res: ServerResponse, location: string, extra: Record<string, string> = {}): void {
  res.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...extra })
  res.end()
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    ...extra,
  })
  res.end(JSON.stringify(body))
}

/**
 * A browser document navigation. API calls, gateway routes, and requests that
 * do not ask for HTML keep the existing proxy path so a script is never handed
 * the waiting page.
 * @param req - the client request.
 * @param path - pathname only.
 * @returns true when the response should be the waiting page if the backend is down.
 */
function wantsDocument(req: IncomingMessage, path: string): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  if (path.startsWith('/api') || path.startsWith('/__gw')) return false
  const accept = req.headers.accept
  if (accept === undefined || accept.trim() === '') return true
  return accept.includes('text/html')
}

/**
 * Login names a prepare request explicitly targets. An empty body names nobody,
 * which means "the session account". Invalid JSON is refused rather than ignored.
 * @param req - the client request.
 * @param body - the request body; empty when the client sent none.
 * @param requestUrl - parsed request URL.
 * @returns the named accounts, or undefined when the body cannot be read as claimed.
 */
function namedAccounts(req: IncomingMessage, body: string, requestUrl: URL): string[] | undefined {
  const names: string[] = []
  const fromQuery = requestUrl.searchParams.get('user')
  if (fromQuery !== null && fromQuery !== '') names.push(fromQuery)
  if (body === '') return names
  const contentType = req.headers['content-type'] ?? ''
  if (contentType.includes('application/json')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      return undefined
    }
    if (typeof parsed !== 'object' || parsed === null || !('user' in parsed)) return names
    const user = (parsed as { user: unknown }).user
    if (user === undefined || user === '') return names
    if (typeof user !== 'string') return undefined
    names.push(user)
    return names
  }
  const user = new URLSearchParams(body).get('user')
  if (user !== null && user !== '') names.push(user)
  return names
}

/** One live gateway: the public listener plus the backend pool behind it. */
export class Gateway {
  private readonly server: Server
  private readonly supervisor: Supervisor
  private readonly internal?: InternalAdmin
  private readonly videoRemake?: VideoRemake
  private readonly usageScheduler: ConversationUsageScheduler
  private readonly releaseRoot: TenantRootLease
  private readonly config: GatewayConfig
  private rootReleased = false

  constructor(config: GatewayConfig, private readonly secret: Buffer, lease?: TenantRootLease) {
    this.releaseRoot = lease ?? acquireTenantRoot(config.tenantRoot)
    let supervisor: Supervisor | undefined
    try {
      this.releaseRoot.assertIdentity()
      if (canonicalTenantRoot(config.tenantRoot) !== this.releaseRoot.root) throw new Error('gateway root lease belongs to another tenant root')
      config = { ...config, tenantRoot: this.releaseRoot.root }
      this.config = config
      supervisor = new Supervisor(config, this.releaseRoot.assertIdentity)
      this.supervisor = supervisor
      this.usageScheduler = new ConversationUsageScheduler(config)
      if (config.internalAdmin !== undefined) this.internal = new InternalAdmin(config, this.supervisor)
      if (config.videoRemake !== undefined) this.videoRemake = new VideoRemake(config.videoRemake, config.usersFile, this.supervisor, config.defaultRole)
      this.server = createServer((req, res) => {
        this.handle(req, res).catch((error: unknown) => {
          this.fail(res, error)
        })
      })
      this.server.on('upgrade', (req, socket, head) => {
        socket.on('error', () => { socket.destroy() })
        this.handleUpgrade(req, socket, head).catch(() => { socket.destroy() })
      })
      // Streaming responses hold connections open far longer than the default.
      this.server.headersTimeout = 60_000
      this.server.requestTimeout = 0
      this.server.timeout = 0
    } catch (error) {
      supervisor?.shutdown()
      this.videoRemake?.close()
      this.releaseRoot()
      throw error
    }
  }

  /** Start listening. */
  async listen(): Promise<void> {
    try {
      await this.internal?.listen()
      await new Promise<void>((settle, fail) => {
      this.server.once('error', fail)
      this.server.listen(this.config.listenPort, this.config.listenHost, () => {
        this.server.off('error', fail)
        settle()
      })
      })
      this.usageScheduler.start()
    } catch (error) { this.close(); await this.awaitShutdown(); throw error }
  }

  /**
   * Tell every open browser a restart is coming, without stopping anything.
   * @returns how many WebSockets were told.
   */
  announceRestart(): number {
    return this.supervisor.announceRestartAll()
  }

  /** Close the listener and stop every backend. */
  close(): void {
    this.usageScheduler?.stop()
    this.supervisor.shutdown()
    this.internal?.close()
    this.server.closeAllConnections()
    this.server.close()
    this.videoRemake?.close()
    void this.awaitShutdown().catch(error => { console.error(`gateway: tenant-root lease retained: ${String(error)}`) })
  }

  /** Wait for the backend stop records after closing the listeners. */
  async awaitShutdown(): Promise<void> {
    await this.supervisor.awaitShutdown()
    if (!this.rootReleased) {
      this.releaseRoot()
      this.rootReleased = true
    }
  }

  /** The account of a valid cookie; a response renews a shorter issued lifetime. */
  private sessionAccount(req: IncomingMessage, res?: ServerResponse): GatewayUser | undefined {
    const denied = (reason: string): undefined => {
      const path = req.url?.split('?', 1)[0]
      if (res && (path === '/' || path === PREPARE_PATH || path === WHOAMI_PATH)) {
        console.log(`gateway: ${new Date().toISOString()} session unavailable (${reason}) on ${path} from ${req.socket.remoteAddress ?? 'unknown'}`)
      }
      return undefined
    }
    const value = readCookie(req.headers.cookie, GATEWAY_COOKIE)
    if (value === undefined) return denied('cookie missing')
    const session = verifySession(this.secret, value, this.config.sessionMaxAgeMs)
    if (session === undefined) return denied('cookie invalid or expired')
    const account = loadUsers(this.config.usersFile).get(session.user)
    if (account === undefined || account.sessionPrincipalId !== session.sessionPrincipalId) return denied('account changed')
    if (res !== undefined && session.expiresAt - session.issuedAt < this.config.sessionMaxAgeMs) {
      res.setHeader('set-cookie', serializeSessionCookie(mintSession(
        this.secret, session.user, this.config.sessionMaxAgeMs, account.sessionPrincipalId,
      )))
    }
    return account
  }

  private sessionUser(req: IncomingMessage, res?: ServerResponse): string | undefined {
    return this.sessionAccount(req, res)?.name
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.releaseRoot.assertIdentity()
    const requestUrl = new URL(req.url ?? '/', 'http://gateway.invalid')
    const path = requestUrl.pathname
    const media = releaseMediaKind(req.url ?? '/', path)
    if (media === 'invalid') { res.writeHead(404, { 'cache-control': 'private, no-store' }); res.end(); return }
    if (path === VIDEO_REMAKE_EVENT_PATH || path === VIDEO_REMAKE_OPERATOR_EVENT_PATH) { res.writeHead(404); res.end(); return }
    if (isVideoRemakePath(path)) {
      if (this.videoRemake === undefined) sendDisabledVideoRemake(req, res, path)
      else {
        const actor = this.sessionUser(req, res)
        const date = videoRemakeDailyDate(path)
        if (req.method === 'GET' && actor === undefined && (path === VIDEO_REMAKE_INBOX_PATH || date !== undefined)) {
          this.redirectToLogin(res, path)
        } else if (req.method === 'GET' && actor !== undefined && date !== undefined) {
          const session = this.videoRemake.operatorDailySession(actor, date)
          if (session !== undefined) redirect(res, '/?' + new URLSearchParams({ session }))
          else sendHtml(res, 403, renderAccountPage(labelOf(loadUsers(this.config.usersFile), actor),
            signLoginReturn(this.secret, path, this.config.sessionMaxAgeMs), true))
        } else await this.videoRemake.handle(req, res, requestUrl, actor)
      }
      return
    }
    if (isAdminPath(path) && this.config.internalAdmin !== undefined) {
      if (req.method === 'GET' && (path === '/__gw/admin' || path === '/__gw/admin/')) {
        redirect(res, this.config.internalAdmin.consoleUrl)
      } else { res.writeHead(404); res.end() }
      return
    }
    if (path.startsWith('/internal/admin/')) { res.writeHead(404); res.end(); return }
    const returnValue = requestUrl.searchParams.get('returnTo')
    const returnTo = verifyLoginReturn(this.secret, returnValue) === undefined ? '' : returnValue!
    if (path === LOGIN_PATH) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const current = this.sessionUser(req, res)
        if (current !== undefined) {
          sendHtml(res, 200, renderAccountPage(labelOf(loadUsers(this.config.usersFile), current), returnTo))
          return
        }
        sendHtml(res, 200, renderLoginPage(undefined, returnTo))
        return
      }
      if (req.method === 'POST') {
        await this.login(req, res)
        return
      }
      res.writeHead(405, { allow: 'GET, POST' })
      res.end()
      return
    }
    if (path === LOGIN_LINK_PATH) {
      await this.loginLink(req, res, requestUrl)
      return
    }
    if (path === LOGOUT_PATH) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      redirect(res, returnTo === '' ? LOGIN_PATH : `${LOGIN_PATH}?${new URLSearchParams({ returnTo })}`, { 'set-cookie': clearedSessionCookie() })
      return
    }
    if (path === STATUS_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ gateway: true }))
      return
    }
    // Luopan and report-share authenticate themselves (loopback, plus a token
    // the browser cannot relay). The directory checks the login cookie itself
    // so a signed-out caller gets 401 rather than a login redirect.
    if (path === LUOPAN_DELIVERIES_PATH) {
      await handleLuopanDelivery(req, res, { config: this.config, supervisor: this.supervisor })
      return
    }
    if (path === REPORT_SHARES_PATH) {
      await handleReportShare(req, res, { config: this.config, supervisor: this.supervisor })
      return
    }
    if (path === DIRECTORY_PATH) {
      this.directory(req, res)
      return
    }
    // Everything else on this listener requires a signed-in user.
    const account = this.sessionAccount(req, res)
    const user = account?.name
    if (media === 'remake') {
      if (user === undefined || !this.canSeeVideoRemake(user)) {
        res.writeHead(403, { 'cache-control': 'private, no-store' }); res.end(); return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'private, no-store' }); res.end(); return
      }
    }
    if (path === PRODUCT_FEEDBACK_PATH) {
      if (account === undefined) { sendJson(res, 401, { error: 'Authentication required' }); return }
      await this.productFeedback(req, res, account, requestUrl)
      return
    }
    if (path === RELEASE_FEATURES_PATH) {
      if (user === undefined) { sendJson(res, 401, { error: 'Authentication required' }); return }
      if (req.method !== 'GET') { sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'GET' }); return }
      try {
        const features = this.supervisor.releaseFeatures(user).filter(feature => feature !== 'video-remake')
        if (this.canSeeVideoRemake(user, features)) features.push('video-remake')
        sendJson(res, 200, { features })
      } catch {
        sendJson(res, 503, { error: 'Feature permissions unavailable' })
      }
      return
    }
    if (user === undefined) {
      this.refuse(req, res, path)
      return
    }
    if (path === WHOAMI_PATH) {
      // Re-read per request, like the console entry used to be: a role or
      // display-name change reaches the next page load, not the next sign-in.
      const displayName = account?.displayName ?? ''
      const role = effectiveRole(this.config, account)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      const history = account === undefined ? undefined : historyIdentity(this.secret, account)
      res.end(JSON.stringify({ name: user, displayName, role, console: shouldOfferConsole(this.config, user), ...history }))
      return
    }
    if (path === WEEKLY_USAGE_PATH && account !== undefined) {
      sendJson(res, 200, tenantWeeklyUsageView(this.config, account))
      return
    }
    if (path === PREPARE_PATH) {
      await this.prepare(req, res, user, requestUrl)
      return
    }
    // Before the proxy fallback: `/__gw/admin` is the gateway's own surface and
    // must never be forwarded to a tenant backend.
    if (isAdminPath(path)) {
      await handleAdminRequest(req, res, { config: this.config, supervisor: this.supervisor, user })
      return
    }
    const destination = reportDestination(req.url ?? '/')
    if (destination !== undefined) {
      const session = new URL(destination, 'http://gateway.invalid').searchParams.get('session')!
      const laneName = session.slice('luopan-'.length, -11)
      if (effectiveLuopan(this.config)?.lanes[laneName]?.recipients.some(recipient => recipient.user === user) !== true) {
        const signed = signLoginReturn(this.secret, destination, this.config.sessionMaxAgeMs)
        sendHtml(res, 403, renderAccountPage(labelOf(loadUsers(this.config.usersFile), user), signed, true))
        return
      }
    }
    await this.forward(req, res, user, media === 'remake')
  }

  /** Fail closed if either the video entitlement or submission permission cannot be read. */
  private canSeeVideoRemake(user: string, features?: readonly string[]): boolean {
    try {
      const enabled = features ?? this.supervisor.releaseFeatures(user)
      return this.supervisor.hasVideoRemakeFeature(enabled)
        && this.videoRemake?.canSubmitDemonstration(user) === true
    } catch { return false }
  }

  /** The authenticated account is the sole owner of every product feedback request. */
  private async productFeedback(req: IncomingMessage, res: ServerResponse, account: GatewayUser, url: URL): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'GET, POST' }); return }
    if (req.headers['x-feedback-scope'] !== productScope(account)) { sendJson(res, 403, { error: '账户已切换，请刷新页面' }); return }
    if (req.method === 'GET') {
      try { sendJson(res, 200, await productFeedbackPage(this.config, account, url.searchParams, productStatuses)) }
      catch (error) {
        if (error instanceof ProductFeedbackPageError) sendJson(res, 400, { error: error.message })
        else sendJson(res, 500, { error: '反馈暂时无法读取，请稍后重试' })
      }
      return
    }
    try { assertSameOrigin(req.headers, 'POST') }
    catch { sendJson(res, 403, { error: 'Cross-origin request refused' }); return }
    if (!/^application\/json(?:\s*;|\s*$)/iu.test(req.headers['content-type'] ?? '')) {
      sendJson(res, 415, { error: 'JSON body required' }); return
    }
    const body = await readBody(req, MAX_PRODUCT_BODY_BYTES)
    if (body === BODY_TOO_LARGE) { sendPayloadTooLarge(res); return }
    if (body === undefined) { sendJson(res, 400, { error: '请求无效' }); return }
    let raw: unknown
    try { raw = JSON.parse(body) } catch { sendJson(res, 400, { error: 'JSON 格式无效' }); return }
    let submission: ReturnType<typeof parseProductSubmission>
    try { submission = parseProductSubmission(raw) }
    catch (error) { sendJson(res, 400, { error: error instanceof Error ? error.message : '请求无效' }); return }
    try { sendJson(res, 200, await saveProductFeedback(this.config, account, submission)) }
    catch (error) {
      if (error instanceof ProductFeedbackConflictError) { sendJson(res, 409, { error: error.message }); return }
      sendJson(res, 500, { error: '反馈暂时无法保存，请稍后重试' })
    }
  }

  private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, MAX_BODY_BYTES)
    if (body === BODY_TOO_LARGE) { sendPayloadTooLarge(res); return }
    if (body === undefined) {
      sendHtml(res, 400, renderLoginPage('请求无效，请重试。'))
      return
    }
    const form = new URLSearchParams(body)
    const returnValue = form.get('returnTo')
    const destination = verifyLoginReturn(this.secret, returnValue)
    const returnTo = destination === undefined ? '' : returnValue!
    const name = (form.get('user') ?? '').trim()
    const password = form.get('password') ?? ''
    // Reloaded per attempt, so `adduser` takes effect without a restart.
    const users = loadUsers(this.config.usersFile)
    const resolved = resolveLoginUser(users, name)
    if (resolved.kind === 'ambiguous') {
      sendHtml(res, 401, renderLoginPage('姓名重复，请使用账户名（例如拼音账户名）登录。', returnTo))
      return
    }
    const record = resolved.kind === 'found' ? resolved.user : undefined
    if (record === undefined || !await verifyPassword(password, record.password)) {
      console.log(`gateway: failed login for ${JSON.stringify(name)} (${record === undefined ? 'unknown account' : record.password === undefined ? 'password not set' : 'password verification failed'}, ${new Date().toISOString()}) from ${req.socket.remoteAddress ?? 'unknown'}`)
      sendHtml(res, 401, renderLoginPage('用户名或密码不正确。', returnTo))
      return
    }
    console.log(`gateway: ${record.name} signed in from ${req.socket.remoteAddress ?? 'unknown'}`)
    const session = mintSession(this.secret, record.name, this.config.sessionMaxAgeMs, record.sessionPrincipalId)
    redirect(res, destination ?? '/', { 'set-cookie': serializeSessionCookie(session) })
  }

  /** `GET /__gw/link` shows who the link signs in as; `POST` consumes it. */
  private async loginLink(req: IncomingMessage, res: ServerResponse, requestUrl: URL): Promise<void> {
    const expired = (): void => {
      sendHtml(res, 410, renderStatusPage('链接已失效', '登录链接只能用一次。请在上次登录的浏览器中打开首页。如果仍需登录，请使用账号密码，或请管理员生成新链接。'))
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const token = requestUrl.searchParams.get('t')
      const link = peekLoginLink(this.config, token)
      const account = link === undefined ? undefined : loadUsers(this.config.usersFile).get(link.user)
      if (link === undefined || token === null || account === undefined
        || account.sessionPrincipalId !== link.sessionPrincipalId) {
        expired()
        return
      }
      const users = loadUsers(this.config.usersFile)
      const current = this.sessionUser(req, res)
      sendHtml(res, 200, renderLinkConfirmPage(
        labelOf(users, link.user), token,
        current === undefined || current === link.user ? undefined : labelOf(users, current),
      ))
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'GET, POST' })
      res.end()
      return
    }
    const body = await readBody(req, MAX_BODY_BYTES)
    if (body === BODY_TOO_LARGE) { sendPayloadTooLarge(res); return }
    const link = consumeLoginLink(this.config, body === undefined ? undefined : new URLSearchParams(body).get('t'))
    const account = link === undefined ? undefined : loadUsers(this.config.usersFile).get(link.user)
    // A link issued for an older account incarnation signs nobody in.
    if (link === undefined || account === undefined || account.sessionPrincipalId !== link.sessionPrincipalId) {
      expired()
      return
    }
    console.log(`gateway: ${link.user} signed in with a login link from ${req.socket.remoteAddress ?? 'unknown'}`)
    const session = mintSession(this.secret, link.user, this.config.sessionMaxAgeMs, account.sessionPrincipalId)
    redirect(res, '/', { 'set-cookie': serializeSessionCookie(session) })
  }

  /**
   * `GET /__gw/directory`. The session cookie is the only identity. Console
   * administrator accounts are not rows in users.yaml, so they are absent.
   * Gateway admin-role tenants are ordinary rows and stay in the list.
   */
  private directory(req: IncomingMessage, res: ServerResponse): void {
    const user = this.sessionUser(req, res)
    if (user === undefined) {
      sendJson(res, 401, { error: 'unauthorized' })
      return
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' })
      res.end()
      return
    }
    const users = [...loadUsers(this.config.usersFile).values()]
      .map(account => ({ name: account.name, displayName: account.displayName ?? '' }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    sendJson(res, 200, { users })
  }

  /** Turn away an unauthenticated request without letting it reach a backend. */
  private refuse(req: IncomingMessage, res: ServerResponse, path: string): void {
    const navigational = (req.method === 'GET' || req.method === 'HEAD') && !path.startsWith('/api')
    if (navigational) {
      this.redirectToLogin(res, reportDestination(req.url ?? '/'))
      return
    }
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end('gateway: sign in at /__gw/login\n')
  }

  private redirectToLogin(res: ServerResponse, destination?: string): void {
    const returnTo = destination === undefined ? undefined : signLoginReturn(this.secret, destination, this.config.sessionMaxAgeMs)
    redirect(res, returnTo === undefined ? LOGIN_PATH : `${LOGIN_PATH}?${new URLSearchParams({ returnTo })}`)
  }

  /**
   * Start the signed-in account's backend and report the outcome as JSON.
   *
   * Calls {@link Supervisor.ensureReady} for `user` only. Concurrent requests
   * for that same account share the supervisor's single in-flight start; this
   * method does not queue a second one or retry after a failure. A `user` in
   * the query string or body that is not the session account is rejected with
   * 403 and starts nothing, including the caller's own backend.
   *
   * - 200 `{ ready: true }` once the existing startup handshake has finished.
   * - 401 when the session is missing or expired (handled before this method,
   *   the same way as every other signed-in route).
   * - 403 `{ error: "forbidden" }` when the request names another account.
   * - 503 `{ error: "busy" }` and `Retry-After: 30` when the pool is full and
   *   no idle backend can be reclaimed ({@link BackendsBusyError}).
   * - 502 `{ error: "failed" }` when startup fails or the configured
   *   `startupTimeoutMs` elapses. The timeout value is unchanged.
   *
   * @param req - the client request.
   * @param res - the client response.
   * @param user - the session account. Never taken from the request body.
   * @param requestUrl - parsed request URL, for an explicit `user` query.
   */
  private async prepare(req: IncomingMessage, res: ServerResponse, user: string, requestUrl: URL): Promise<void> {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
      res.end()
      return
    }
    const body = await readBody(req, MAX_BODY_BYTES)
    if (body === BODY_TOO_LARGE) { sendPayloadTooLarge(res); return }
    if (body === undefined) {
      sendJson(res, 400, { error: 'invalid', message: '请求无效，请重试。' })
      return
    }
    const named = namedAccounts(req, body, requestUrl)
    if (named === undefined) {
      sendJson(res, 400, { error: 'invalid', message: '请求无效，请重试。' })
      return
    }
    if (named.some(name => name !== user)) {
      console.log(`gateway: ${user} refused a prepare request for another account from ${req.socket.remoteAddress ?? 'unknown'}`)
      sendJson(res, 403, { error: 'forbidden', message: '不能准备其他账号的后端。' })
      return
    }
    try {
      await this.supervisor.ensureReady(user)
    } catch (error) {
      const busy = error instanceof BackendsBusyError
      const message = error instanceof Error ? error.message : String(error)
      if (!busy) console.error(`gateway: ${message}`)
      if (busy) {
        sendJson(res, 503, { error: 'busy', message: BUSY_DETAIL }, { 'retry-after': '30' })
        return
      }
      sendJson(res, 502, { error: 'failed', message })
      return
    }
    sendJson(res, 200, { ready: true })
  }

  private async forward(req: IncomingMessage, res: ServerResponse, user: string, protectedMedia = false): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://gateway.invalid').pathname
    // Answer before ensureReady so a cold document is never a blank stall.
    // The page calls /__gw/prepare, which is what actually starts the backend.
    if (!protectedMedia && wantsDocument(req, path) && !this.supervisor.isReady(user)) {
      sendHtml(res, 200, renderWaitingPage())
      return
    }
    let backend
    try {
      backend = await this.supervisor.ensureReady(user)
    } catch (error) {
      this.fail(res, error)
      return
    }
    // Starting a backend may await a long-running handshake. Check the
    // session and permissions again before releasing any protected bytes.
    if (protectedMedia && (this.sessionUser(req) !== user || !this.canSeeVideoRemake(user))) {
      res.writeHead(403, { 'cache-control': 'private, no-store' }); res.end(); return
    }
    proxyHttp(req, res, backend, this.supervisor, protectedMedia)
  }

  private fail(res: ServerResponse, error: unknown): void {
    const busy = error instanceof BackendsBusyError
    const message = error instanceof Error ? error.message : String(error)
    if (!busy) console.error(`gateway: ${message}`)
    if (res.headersSent) {
      res.end()
      return
    }
    sendHtml(res, busy ? 503 : 502, busy
      ? renderStatusPage('服务器繁忙', BUSY_DETAIL)
      : renderStatusPage('后端启动失败', message), busy ? { 'retry-after': '30' } : {})
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    this.releaseRoot.assertIdentity()
    if (releaseMediaKind(req.url ?? '/', new URL(req.url ?? '/', 'http://gateway.invalid').pathname) !== 'other') {
      socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n')
      return
    }
    const user = this.sessionUser(req)
    if (user === undefined) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n')
      return
    }
    let backend
    try {
      backend = await this.supervisor.ensureReady(user)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      socket.end(`HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n${message}\n`)
      return
    }
    proxyUpgrade(req, socket, head, backend, this.supervisor)
  }
}
