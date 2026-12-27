/**
 * The admin console's HTTP surface, mounted under `/__gw/admin`.
 *
 * TWO GATES ON EVERY REQUEST. This module calls {@link assertAdmin} before
 * dispatching, and every function it dispatches to calls it again before
 * touching a file. The second call is the load-bearing one: a route added here
 * later that forgets the first still cannot write. {@link assertSameOrigin}
 * runs on every state-changing method as a second barrier behind the
 * `SameSite=Strict` cookie.
 *
 * A caller who is not an admin gets 404, never 403. A tenant must not be able
 * to learn that this console exists, and a 403 announces it.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReadStream, existsSync, statSync, watchFile, unwatchFile } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import {
  AdminAuthorizationError, applyUserDelete, applyUserRoleChange, assertAdmin, assertSameOrigin, effectiveRole, isAdmin, prepareUserDelete,
} from './admin-authorization.ts'
import { appendAudit, appendRecoveryAudit, readAudit } from './admin-audit.ts'
import { isConsoleAdmin } from './admin-principal.ts'
import { performUnifiedStorageAction, readUnifiedStorage, UnifiedStorageError } from './admin-storage.ts'
import { readLuopanHolds, recoverLuopanHold } from './luopan-holds.ts'
import { modelPayload, setModelCredential, setModelRoute } from './admin-models.ts'
import { modelSelectionPayload, setModelSelection, withConversationSelectionRemoved } from './admin-model-selection.ts'
import { readModelCreditRates, refreshConversationUsage, setModelCreditRates, usageAdminPayload } from './conversation-usage.ts'
import { deploymentPayload, publishModelPolicy, publishAllModelPolicy, withTenantModelAssignmentRemoved } from './admin-model-deployments.ts'
import { adminRevision, registerRevisionResponse, sendRevision } from './admin-revision.ts'
import {
  activeEntitlementCatalog, consoleRoleBases, createRole, deleteRole, listRoles, loadConsoleState, loadEntitlementCatalog,
  resolveEntitlementSources, resolveFeatureStates, toEntitlementDraft, writeRoleEntitlements, writeRoleFeatures,
} from './admin-entitlements.ts'
import { capabilityReviewChanges, reviewRoleCapabilities } from './admin-capabilities.ts'
import { loadFeatureCatalog, toFeatureMap } from './admin-features.ts'
import { renderAdminPage, renderNotFoundPage } from './admin-page.ts'
import type { GatewayConfig, LuopanRecipientConfig } from './config.ts'
import {
  DEFAULT_HERO_EFFECTS, DEFAULT_REASONING_EFFORT, effectiveHeroEffects, effectiveLuopan, effectiveReasoningEffort,
  effectiveTenantTemplate, isReasoningEffort, loadConsoleSettings, parseHeroEffects, REASONING_EFFORTS,
  removeLuopanRecipientEverywhere, setHeroEffects, setLuopanRecipients, setReasoningEffort, setTenantTemplate,
} from './console-settings.ts'
import { BODY_TOO_LARGE, cacheBody, PayloadTooLargeError, readBody, sendPayloadTooLarge } from './http-body.ts'
import { getLuopanBackfill, previewLuopanBackfill, startLuopanBackfill } from './luopan-backfill.ts'
import { ModelMutationBusyError, withModelMutationLock } from './model-mutation-lock.ts'
import { issueLoginCredentials, LOGIN_LINK_PATH, revokeLoginLinks } from './login-links.ts'
import { revokeShareToken } from './share-token.ts'
import { resolveRolePatches, resolveTenantManagedRoots, type Supervisor } from './supervisor.ts'
import { beginDeleting, endDeleting, isDeleting, whenIdle } from './tenant-lifecycle.ts'
import { bindUnstampedHome, clearHomeDeleteFailed, clearLoginDeleted, deleteTenantHome, describeTemplate, homeDeleteBlocked, markHomeDeleteFailed, markLoginDeleted, releaseDeletedLogin } from './tenant-template.ts'
import { ensureUser, isValidUsername, loadUsers, resetUserPasswordToDefault, upsertUser } from './users.ts'
import { readProductTemplateNames, setProductShelfName, setProductTemplateName } from './product-template-names.ts'
import { readProductTemplateUsage } from './product-template-usage.ts'
import { setTemplateCreator } from './product-template-metadata.ts'
import { exportFeedback, FeedbackConflictError, listFeedback, parseFeedbackFilter, parseTriageRequest, putFeedbackTriage, readFeedbackItem } from './feedback-ledger.ts'
import { deleteModelProvider, publicModelProviders, putModelProvider } from './model-providers.ts'

/** Path prefix this module owns. */
export const ADMIN_PATH = '/__gw/admin'

/** Cap on an admin API body; a permission edit is a few kilobytes of JSON at most. */
const MAX_BODY_BYTES = 256 * 1024

/** How much of a tenant log to replay before streaming new lines. */
const LOG_TAIL_BYTES = 64 * 1024

/** How often an open log stream checks for appended bytes. */
const LOG_POLL_MS = 500

/** What a route needs from the running gateway. */
export interface AdminContext {
  /** Resolved deployment settings. */
  readonly config: GatewayConfig
  /** The backend pool, for status and restarts. */
  readonly supervisor: Supervisor
  /** Login name from the verified session cookie. */
  readonly user: string
}

async function recoverLuopan(context: AdminContext, body: Record<string, unknown>): Promise<void> {
  const { config, supervisor, user: actor } = context
  assertAdmin(config, actor)
  const { user, version, treeExited, batchChecked, batchState, treeEvidence, batchEvidence } = body
  if (typeof user !== 'string' || !isValidUsername(user) || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)
    || treeExited !== true || batchChecked !== true || (batchState !== 'present' && batchState !== 'absent')
    || typeof treeEvidence !== 'string' || treeEvidence.trim().length < 8 || treeEvidence.length > 1000
    || typeof batchEvidence !== 'string' || batchEvidence.trim().length < 8 || batchEvidence.length > 1000) {
    throw new Error('请确认旧进程树已退出、批次持久状态已核验，并提供各自核验依据和当前占位版本')
  }
  await supervisor.awaitLuopanRecoveryReady(user)
  recoverLuopanHold(config.tenantRoot, user, version, details => {
    assertAdmin(config, actor)
    supervisor.assertLuopanRecoveryReady(user)
    appendRecoveryAudit(config, { actor, action: 'luopan.recovery', target: user,
      summary: JSON.stringify({ version, treeEvidence: treeEvidence.trim(), batchState, batchEvidence: batchEvidence.trim(), reservation: details }) })
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  sendRevision(res)
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end(text)
}

function sendNotFound(res: ServerResponse): void {
  res.writeHead(404, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end(renderNotFoundPage())
}

/** Read and parse a JSON body, or undefined when it is absent or malformed. */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const body = await readBody(req, MAX_BODY_BYTES)
  if (body === BODY_TOO_LARGE) throw new PayloadTooLargeError()
  if (body === undefined || body.trim() === '') return undefined
  try {
    const parsed: unknown = JSON.parse(body)
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** Human-readable duration, for the status table. */
function humanizeMs(ms: number): string {
  if (ms < 60_000) return `${String(Math.round(ms / 1000))} 秒`
  if (ms < 3_600_000) return `${String(Math.round(ms / 60_000))} 分钟`
  return `${(ms / 3_600_000).toFixed(1)} 小时`
}

/**
 * One role's complete overlay stack, in the order the supervisor applies it.
 *
 * The shared `harness.patches` come first and are NOT part of
 * `resolveRolePatches`, which returns only the role's own layers. Leaving them
 * out would hide the shared tenant overlay from the per-value source display — the
 * exact layer an operator is most likely to be confused by, because nothing in
 * the role's own files explains a value it sets.
 * @param config - resolved deployment settings.
 * @param role - the role to resolve.
 * @param bases - console-created roles and their bases.
 * @returns absolute overlay paths, shared layer first.
 */
function patchesOf(config: GatewayConfig, role: string, bases: Map<string, string>): readonly string[] {
  try {
    return [...config.patches, ...resolveRolePatches(config, `role:${role}`, role, bases)]
  } catch {
    // A role whose overlays do not resolve is still worth showing — that is
    // exactly the state an operator opened the console to fix.
    return [...config.patches]
  }
}

/** The `GET /api/roles` payload: catalog and data together, in one round trip. */
function rolesPayload(context: AdminContext): Record<string, unknown> {
  const { config } = context
  const state = loadConsoleState(config)
  const bases = consoleRoleBases(state)
  const users = loadUsers(config.usersFile)
  const running = new Map(context.supervisor.running.map(backend => [backend.user, backend]))
  const features = loadFeatureCatalog(config)
  const entitlementCatalog = loadEntitlementCatalog(config)

  const holders = new Map<string, number>()
  for (const user of users.values()) {
    const role = effectiveRole(config, user)
    if (role !== undefined) holders.set(role, (holders.get(role) ?? 0) + 1)
  }

  return {
    writable: config.consoleOverlayDir !== '',
    catalogReady: entitlementCatalog !== undefined,
    catalog: activeEntitlementCatalog(entitlementCatalog ?? { keys: [] }),
    features: features.features,
    adminRoles: config.adminRoles,
    defaultRole: config.defaultRole,
    roles: listRoles(config, state).map((role) => {
      const patches = patchesOf(config, role.name, bases)
      const entitlementSources = resolveEntitlementSources(config, patches)
      // Match resolveRolePatches: finance can inherit a built-in role even
      // though built-in roles have no console-owned copy base.
      const inheritedFrom = role.name === 'finance' && config.rolePatches.finance !== undefined
        && config.financeRoleBase !== undefined ? config.financeRoleBase : role.base
      return {
        name: role.name,
        ...role.base === undefined ? {} : { base: role.base },
        ...inheritedFrom === undefined ? {} : { inheritedFrom },
        isProtected: role.isProtected,
        isAdmin: config.adminRoles.includes(role.name),
        holders: holders.get(role.name) ?? 0,
        layers: entitlementSources.layers,
        entitlementSources,
        featureStates: resolveFeatureStates(config, patches, features),
      }
    }),
    users: [...users.values()].map((user) => {
      const backend = running.get(user.name)
      return {
        name: user.name,
        displayName: user.displayName ?? '',
        hasPassword: user.password !== undefined,
        role: effectiveRole(config, user),
        explicit: user.role !== undefined,
        running: backend !== undefined,
        stale: backend !== undefined && context.supervisor.isStale(backend),
        port: backend?.port ?? 0,
      }
    }),
  }
}

/** Roles whose reviewed snapshot is behind the current feature and entitlement catalogs. */
function capabilityReviewPayload(context: AdminContext): { roles: { name: string; isAdmin: boolean; changes: ReturnType<typeof capabilityReviewChanges> }[] } {
  const { config } = context
  const vocabulary = loadEntitlementCatalog(config)
  if (vocabulary === undefined) return { roles: [] }
  const catalog = activeEntitlementCatalog(vocabulary)
  const state = loadConsoleState(config)
  const features = loadFeatureCatalog(config)
  const bases = consoleRoleBases(state)
  return {
    roles: listRoles(config, state).flatMap(role => {
      const isAdmin = config.adminRoles.includes(role.name)
      const changes = capabilityReviewChanges(
        role, features, catalog, isAdmin,
        resolveEntitlementSources(config, patchesOf(config, role.name, bases)).effective.allow,
      )
      return changes.length > 0 ? [{ name: role.name, isAdmin, changes }] : []
    }),
  }
}

/** Login names whose effective role is this one. */
function holdersOf(config: GatewayConfig, role: string): string[] {
  return [...loadUsers(config.usersFile).values()]
    .filter(user => effectiveRole(config, user) === role)
    .map(user => user.name)
    .sort()
}

/** Running tenants whose backend composes differently from what a restart would give them. */
function staleTenants(context: AdminContext): string[] {
  return context.supervisor.running
    .filter(backend => context.supervisor.isStale(backend))
    .map(backend => backend.user)
    .sort()
}

/** `GET /api/status`: the gateway itself and every running backend. */
function statusPayload(context: AdminContext): Record<string, unknown> {
  const { config, supervisor } = context
  const users = loadUsers(config.usersFile)
  const now = Date.now()
  return {
    gateway: {
      listen: `${config.listenHost}:${String(config.listenPort)}`,
      uptime: humanizeMs(Math.round(process.uptime() * 1000)),
      tenantRoot: config.tenantRoot,
      repoRoot: config.repoRoot,
      maxActive: config.maxActiveBackends,
      idleTimeout: config.idleTimeoutMs === 0 ? '不回收' : humanizeMs(config.idleTimeoutMs),
    },
    tenants: supervisor.running.map(backend => ({
      user: backend.user,
      displayName: users.get(backend.user)?.displayName ?? '',
      stale: supervisor.isStale(backend),
      role: effectiveRole(config, users.get(backend.user)) ?? config.defaultRole,
      port: backend.port,
      pid: backend.child?.pid,
      ready: backend.ready,
      activeSockets: backend.activeSockets,
      idleFor: humanizeMs(now - backend.lastActivity),
    })),
  }
}

/** Stream one tenant's backend log as Server-Sent Events. */
function streamLog(res: ServerResponse, config: GatewayConfig, user: string): void {
  if (!isValidUsername(user)) throw new Error('invalid tenant name')
  const file = join(config.tenantRoot, user, 'gateway-backend.log')
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  })
  let offset = 0
  try {
    const { size } = statSync(file)
    offset = Math.max(0, size - LOG_TAIL_BYTES)
  } catch {
    res.write('data: [还没有日志文件，后端可能从未启动过]\n\n')
  }
  let reading = false
  const pump = (): void => {
    if (reading) return
    let size: number
    try {
      size = statSync(file).size
    } catch {
      return
    }
    // A truncated or replaced file restarts from its new beginning rather than
    // seeking past the end and going silent.
    if (size < offset) offset = 0
    if (size === offset) return
    reading = true
    const from = offset
    offset = size
    const stream = createReadStream(file, { start: from, end: size - 1, encoding: 'utf8' })
    let buffered = ''
    stream.on('data', (chunk: string | Buffer) => { buffered += String(chunk) })
    stream.once('close', () => {
      reading = false
      for (const line of buffered.split('\n')) {
        if (line !== '') res.write(`data: ${line.replace(/\r$/, '')}\n\n`)
      }
    })
    stream.once('error', () => { reading = false })
  }
  pump()
  const timer = setInterval(pump, LOG_POLL_MS)
  watchFile(file, { interval: LOG_POLL_MS }, pump)
  const stop = (): void => {
    clearInterval(timer)
    unwatchFile(file, pump)
  }
  res.once('close', stop)
  res.once('error', stop)
}

/** Cap on one import or one batch of links; a roster is tens of people, not thousands. */
const MAX_BATCH = 500

/** Outcome of one row of a batch. */
interface BatchResult {
  readonly name: string
  readonly ok: boolean
  readonly error?: string
}

/** Add one link-only person, optionally with a role. */
function addUser(context: AdminContext, row: unknown): void {
  const { config, user: actor } = context
  assertAdmin(config, actor)
  if (typeof row !== 'object' || row === null) throw new Error('gateway admin: each user must be an object')
  const { name, displayName, role } = row as Record<string, unknown>
  if (typeof name !== 'string' || !isValidUsername(name)) {
    throw new Error('登录名只能用小写字母、数字和 . - _，最长 32 位')
  }
  if (displayName !== undefined && typeof displayName !== 'string') throw new Error('gateway admin: "displayName" must be a string')
  if (role !== undefined && typeof role !== 'string') throw new Error('gateway admin: "role" must be a string')
  if (loadUsers(config.usersFile).has(name)) throw new Error('已存在')
  // A leftover directory, a pending marker, or a deletion this process has not
  // finished would become this row's home or a launch that returns 502.
  // Checked before homeDeleteBlocked, which clears a marker once the home is gone.
  if (isDeleting(name) || homeDeleteBlocked(config.tenantRoot, name) || existsSync(join(config.tenantRoot, name)) || !releaseDeletedLogin(config.tenantRoot, name)) {
    throw new Error('租户目录上次删除失败，不能重建同名账号')
  }
  // Validated before anything is written, so a bad role never leaves a half-added row.
  const bases = consoleRoleBases(loadConsoleState(config))
  if (role !== undefined && role !== '' && Object.keys(config.rolePatches).length > 0
    && config.rolePatches[role] === undefined && !bases.has(role)) {
    throw new Error(`没有 ${role} 这个角色`)
  }
  ensureUser(config.usersFile, name, displayName === undefined ? {} : { displayName })
  appendAudit(config, { actor, action: 'user.create', target: name, summary: `added${displayName === undefined || displayName === '' ? '' : ` as ${displayName}`}; signs in with a login link` })
  // Through the guarded writer, so a role change on creation obeys the same rules as an edit.
  if (role !== undefined && role !== '') {
    applyUserRoleChange(config, actor, name, role, bases)
    appendAudit(config, { actor, action: 'user.role', target: name, summary: `role set to ${role} on creation` })
  }
}

/**
 * Apply `POST /api/users` with `{ users: [{ name, displayName?, role? }] }`:
 * add each person, one result per row. A bad or duplicate row is reported and
 * skipped; it does not stop the rest of the roster.
 */
function importUsers(context: AdminContext, body: Record<string, unknown>): BatchResult[] {
  assertAdmin(context.config, context.user)
  const rows = body.users
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('gateway admin: "users" must be a non-empty list')
  if (rows.length > MAX_BATCH) throw new Error(`gateway admin: at most ${String(MAX_BATCH)} users per import`)
  return rows.map((row: unknown) => {
    const name = typeof row === 'object' && row !== null && typeof (row as { name?: unknown }).name === 'string'
      ? (row as { name: string }).name
      : ''
    try {
      addUser(context, row)
      return { name, ok: true }
    } catch (error) {
      return { name, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
}

/** One issued link as the console shows it. */
interface IssuedLink {
  readonly name: string
  readonly displayName: string
  readonly url: string
  readonly expiresAt: number
  readonly initialPassword: string | null
}

/**
 * Apply `POST /api/login-links` with `{ names: [...] }`: issue a one-time link
 * per person, each revoking that person's previous one.
 */
async function createLoginLinks(context: AdminContext, req: IncomingMessage, body: Record<string, unknown>): Promise<IssuedLink[]> {
  const { config, user: actor } = context
  assertAdmin(config, actor)
  const names = body.names
  if (!Array.isArray(names) || names.length === 0 || names.some(name => typeof name !== 'string')) {
    throw new Error('gateway admin: "names" must be a non-empty list of login names')
  }
  if (names.length > MAX_BATCH) throw new Error(`gateway admin: at most ${String(MAX_BATCH)} links per batch`)
  const users = loadUsers(config.usersFile)
  const missing = (names as string[]).filter(name => !users.has(name))
  if (missing.length > 0) throw new Error(`gateway admin: no user named ${missing.map(name => JSON.stringify(name)).join(', ')}`)
  // The admin reached the console through this Host, so the people they send
  // the links to reach the gateway through it too.
  const publicUrl = config.internalAdmin?.publicUrl ?? `http://${req.headers.host ?? `${config.listenHost}:${String(config.listenPort)}`}`
  const links: IssuedLink[] = []
  for (const name of new Set(names as string[])) {
    const { token, expiresAt, initialPassword } = await issueLoginCredentials(config, name)
    if (initialPassword !== null) appendAudit(config, { actor, action: 'user.password', target: name, summary: 'initial password set when issuing a login link' })
    appendAudit(config, { actor, action: 'user.link', target: name, summary: `one-time login link issued, valid until ${new Date(expiresAt).toISOString()}` })
    links.push({ name, displayName: users.get(name)?.displayName ?? '', url: `${publicUrl}${LOGIN_LINK_PATH}?t=${token}`, expiresAt, initialPassword })
  }
  return links
}

/**
 * A workspace folder name as the console shows it: the last segment when the
 * stored value is a directory directly under that tenant's workspaces root,
 * else the stored value verbatim (a workspace id, or some other path).
 */
function workspaceNameOf(config: GatewayConfig, recipient: LuopanRecipientConfig): string {
  const root = resolveTenantManagedRoots(join(config.tenantRoot, recipient.user)).workspacesRoot
  const parent = dirname(recipient.workspace)
  return recipient.workspace !== '' && parent.toLowerCase() === root.toLowerCase() ? basename(recipient.workspace) : recipient.workspace
}

/** `GET /api/settings`: the console-owned deployment settings, with where each value comes from. */
function settingsPayload(config: GatewayConfig): Record<string, unknown> {
  const settings = loadConsoleSettings(config)
  const template = effectiveTenantTemplate(config)
  const users = loadUsers(config.usersFile)
  const luopan = effectiveLuopan(config)
  return {
    tenantRoot: config.tenantRoot,
    runtime: {
      listen: `${config.listenHost}:${String(config.listenPort)}`,
      tenantRoot: config.tenantRoot,
      repoRoot: config.repoRoot,
      patches: config.patches,
      rolePatches: config.rolePatches,
      adminRoles: config.adminRoles,
      defaultRole: config.defaultRole,
      overlayDir: config.consoleOverlayDir,
      featureCatalogFile: config.featureCatalogFile,
      maxActive: config.maxActiveBackends,
      idleTimeout: config.idleTimeoutMs === 0 ? '不回收' : humanizeMs(config.idleTimeoutMs),
      startupTimeout: humanizeMs(config.startupTimeoutMs),
      sessionMaxAge: humanizeMs(config.sessionMaxAgeMs),
      loginLinkTtl: humanizeMs(config.loginLinkTtlMs),
    },
    template: {
      path: template,
      source: settings.tenantTemplate === undefined ? 'config' : 'console',
      configPath: config.tenantTemplate,
      summary: template === '' ? null : describeTemplate(template),
    },
    modelProviders: publicModelProviders(config),
    luopan: {
      enabled: luopan !== undefined && luopan.tokenFile !== '',
      lanes: Object.entries(luopan?.lanes ?? {}).map(([name, lane]) => ({
        name,
        scopePrefixes: lane.scopePrefixes,
        source: settings.luopanRecipients?.[name] === undefined ? 'config' : 'console',
        recipients: lane.recipients.map(recipient => ({
          user: recipient.user,
          displayName: users.get(recipient.user)?.displayName ?? '',
          registered: users.has(recipient.user),
          workspace: recipient.workspace,
          workspaceName: workspaceNameOf(config, recipient),
        })),
      })),
    },
    reasoning: {
      effort: effectiveReasoningEffort(config) ?? DEFAULT_REASONING_EFFORT,
      source: effectiveReasoningEffort(config) === undefined ? 'default' : 'console',
      choices: REASONING_EFFORTS,
    },
    heroEffects: {
      ...effectiveHeroEffects(config),
      source: settings.heroEffects === undefined ? 'default' : 'console',
    },
    users: [...users.values()].map(user => ({ name: user.name, displayName: user.displayName ?? '' })),
  }
}

/**
 * Apply `PUT /api/settings/reasoning` with `{ effort }`: one of off/low/high/max,
 * or null for DeepSeek's default. Administrators are never affected.
 * @returns running tenants whose backend still uses the previous effort until restarted.
 */
function putReasoning(context: AdminContext, body: Record<string, unknown>): string[] {
  const { config, user: actor } = context
  assertAdmin(config, actor)
  const { effort } = body
  if (effort !== null && !isReasoningEffort(effort)) {
    throw new Error(`思考档位只能是 ${REASONING_EFFORTS.join(' / ')}，或 null 恢复默认`)
  }
  const before = effectiveReasoningEffort(config) ?? DEFAULT_REASONING_EFFORT
  setReasoningEffort(config, effort ?? undefined)
  const after = effectiveReasoningEffort(config) ?? DEFAULT_REASONING_EFFORT
  appendAudit(config, {
    actor,
    action: 'settings.reasoning',
    target: 'reasoning-effort',
    summary: `non-administrator thinking effort ${before} → ${after}; takes effect when their backend restarts`,
  })
  return staleTenants(context)
}

/**
 * Apply `PUT /api/settings/hero-effects` with a validated settings object or `{ reset: true }`.
 * Writes `hero-effects.cordis.patch.yml` so running `dsh-hmr` tenant backends hot-reload live.
 */
function putHeroEffects(context: AdminContext, body: Record<string, unknown>) {
  const { config, user: actor } = context
  assertAdmin(config, actor)
  const isReset = body.reset === true
  const parsed = isReset ? undefined : parseHeroEffects(body)
  if (!isReset && parsed === undefined) {
    throw new Error('首页特效配置无效：请检查开关与选项取值')
  }
  const saved = setHeroEffects(config, parsed)
  const source: 'default' | 'console' = isReset ? 'default' : 'console'
  appendAudit(config, {
    actor,
    action: 'settings.hero-effects',
    target: 'hero-effects',
    summary: isReset
      ? `reset hero effects to defaults (enabled=${String(DEFAULT_HERO_EFFECTS.enabled)})`
      : `hero effects enabled=${String(saved.enabled)} wordmark=${String(saved.showWordmark)} glow=${String(saved.showGlow)} garland=${String(saved.showGarland)} snow=${String(saved.showSnow)} locked=${String(saved.locked)} mode=${saved.logoMode} randomMode=${String(saved.randomLogoMode)} skin=${saved.logoSkin} randomSkin=${String(saved.randomLogoSkin)} ambience=${saved.ambience} engine=${saved.renderEngine}`,
  })
  return { ...saved, source }
}

/** Apply `PUT /api/settings/template` with `{ path }`: a directory, '' to disable, or null to fall back to the config file. */
function putTemplate(context: AdminContext, body: Record<string, unknown>): void {
  const { config, user: actor } = context
  assertAdmin(config, actor)
  const { path } = body
  if (path !== null && typeof path !== 'string') throw new Error('gateway admin: "path" must be a string or null')
  const trimmed = path?.trim()
  if (trimmed !== undefined && trimmed !== '') {
    if (!isAbsolute(trimmed)) throw new Error('模板路径必须是服务机上的绝对路径')
    if (!describeTemplate(trimmed).exists) throw new Error(`${trimmed} 不存在或不是目录`)
  }
  setTenantTemplate(config, trimmed)
  appendAudit(config, {
    actor,
    action: 'settings.template',
    target: 'tenant-template',
    summary: trimmed === undefined ? 'reverted to tenants.template from gateway.config.yaml'
      : trimmed === '' ? 'provisioning disabled' : `template set to ${trimmed}; applies to homes created from now on`,
  })
}

/**
 * Apply `PUT /api/settings/luopan/<lane>` with `{ recipients: [{ user, workspaceName }] }`,
 * or `{ recipients: null }` to fall back to the config file.
 * @returns tenants whose running backend holds stale report scope prefixes until restarted.
 */
function putLuopanLane(context: AdminContext, lane: string, body: Record<string, unknown>): string[] {
  const { config, user: actor } = context
  assertAdmin(config, actor)
  const before = effectiveLuopan(config)?.lanes[lane]
  if (before === undefined) throw new Error(`gateway admin: no luopan lane ${JSON.stringify(lane)} in gateway.config.yaml`)
  const rows = body.recipients
  let recipients: LuopanRecipientConfig[] | undefined
  if (rows !== null) {
    if (!Array.isArray(rows)) throw new Error('gateway admin: "recipients" must be a list or null')
    const users = loadUsers(config.usersFile)
    recipients = []
    for (const row of rows as unknown[]) {
      if (typeof row !== 'object' || row === null) throw new Error('gateway admin: each recipient must be an object')
      const { user, workspaceName } = row as { user?: unknown; workspaceName?: unknown }
      if (typeof user !== 'string' || !users.has(user)) throw new Error(`没有用户 ${JSON.stringify(user)}`)
      if (recipients.some(recipient => recipient.user === user)) throw new Error(`${user} 重复了`)
      const name = typeof workspaceName === 'string' ? workspaceName.trim() : ''
      if (name !== '' && (/[\\/:*?"<>|]/u.test(name) || name === '.' || name === '..')) {
        throw new Error(`工作区名 ${JSON.stringify(name)} 不能含路径分隔符或 Windows 保留字符`)
      }
      recipients.push({
        user,
        workspace: name === '' ? '' : join(resolveTenantManagedRoots(join(config.tenantRoot, user)).workspacesRoot, name),
      })
    }
  }
  setLuopanRecipients(config, lane, recipients)
  const after = effectiveLuopan(config)?.lanes[lane]?.recipients ?? []
  appendAudit(config, {
    actor,
    action: 'settings.luopan',
    target: lane,
    summary: recipients === undefined
      ? 'recipients reverted to gateway.config.yaml'
      : `recipients set to ${after.map(recipient => recipient.user).join(', ') || '(nobody: deliveries dropped)'}`,
  })
  const running = new Set(context.supervisor.running.map(backend => backend.user))
  return [...new Set([...before.recipients, ...after].map(recipient => recipient.user))].filter(user => running.has(user)).sort()
}

/** Apply `PUT /api/users/<name>`: a role change, a password reset, a display name, or several. */
async function putUser(context: AdminContext, name: string, body: Record<string, unknown>): Promise<string[]> {
  const { config, user: actor } = context
  const done: string[] = []
  if ('resetDefaultPassword' in body && (body.resetDefaultPassword !== true || 'password' in body)) {
    throw new Error('gateway admin: invalid default password reset request')
  }
  if (typeof body.displayName === 'string') {
    assertAdmin(config, actor)
    if (!loadUsers(config.usersFile).has(name)) throw new Error(`gateway admin: no user named ${JSON.stringify(name)}`)
    ensureUser(config.usersFile, name, { displayName: body.displayName })
    appendAudit(config, { actor, action: 'user.profile', target: name, summary: `display name set to ${body.displayName}` })
    done.push('姓名已更新')
  }
  if (typeof body.password === 'string') {
    assertAdmin(config, actor)
    await upsertUser(config.usersFile, name, body.password)
    appendAudit(config, {
      actor,
      action: 'user.password',
      target: name,
      summary: 'password reset from the admin console; existing sessions were NOT revoked',
    })
    done.push('密码已重置')
  }
  if (body.resetDefaultPassword === true) {
    assertAdmin(config, actor)
    await resetUserPasswordToDefault(config.usersFile, name)
    appendAudit(config, {
      actor, action: 'user.password', target: name,
      summary: 'password reset to default from the admin console; existing sessions were NOT revoked',
    })
    done.push('密码已重置')
  }
  if ('role' in body) {
    const role = body.role
    if (role !== undefined && typeof role !== 'string') throw new Error('gateway admin: "role" must be a string')
    const before = effectiveRole(config, loadUsers(config.usersFile).get(name))
    applyUserRoleChange(config, actor, name, role === '' ? undefined : role, consoleRoleBases(loadConsoleState(config)))
    if (config.financeRoot !== undefined) context.supervisor.stopRevokedFinanceAccess()
    const after = effectiveRole(config, loadUsers(config.usersFile).get(name))
    appendAudit(config, {
      actor,
      action: 'user.role',
      target: name,
      summary: `role ${String(before)} → ${String(after)}; takes effect when their backend restarts`,
    })
    done.push('角色已更新')
  }
  if (done.length === 0) throw new Error('gateway admin: nothing to change')
  return done
}

/** Outcome of `DELETE /api/users/<name>`: what was cleaned up, and what could not be. */
interface DeleteResult {
  readonly done: string[]
  readonly warnings: string[]
}

/** Run the pure user deletion guards before model state changes. */
function preflightUserDelete(config: GatewayConfig, actor: string, name: string): void {
  prepareUserDelete(config, actor, name, loadUsers(config.usersFile))
}

/**
 * Apply `DELETE /api/users/<name>`: remove the row from users.yaml, then tear
 * down everything that name owned.
 *
 * The pending marker and the deleted-login record are written before the row
 * or the directory is removed. If either write fails, the account is left as
 * it was. The share token is revoked before the wait. Deletion then waits
 * until the tenant runner reports that the dsh process tree has exited. The
 * wrapper exiting is not enough. The home is removed only after that report.
 * A timeout or a failed home delete keeps the pending marker. The deleted-login
 * record stays until the admin API recreates the name and the home is absent.
 * @param context - config, backend pool, and the acting admin.
 * @param name - login name to delete.
 * @returns what was cleaned up, and any step that failed.
 */
async function deleteUser(context: AdminContext, name: string): Promise<DeleteResult> {
  const { config, supervisor, user: actor } = context
  preflightUserDelete(config, actor, name)
  const home = join(config.tenantRoot, name)
  beginDeleting(name)
  // Before the wait, so a bearer still held by the dying process cannot be used through the gateway.
  revokeShareToken(name)
  try {
    // Best-effort generation stamp. The marker outside the home is the gate.
    try { bindUnstampedHome(home, loadUsers(config.usersFile).get(name)?.sessionPrincipalId) } catch { /* marker write below is what refuses the delete */ }
    markHomeDeleteFailed(config.tenantRoot, name)
    markLoginDeleted(config.tenantRoot, name)
  } catch {
    try { clearHomeDeleteFailed(config.tenantRoot, name) } catch { /* the row was not removed */ }
    try { clearLoginDeleted(config.tenantRoot, name) } catch { /* the row was not removed */ }
    await whenIdle(name)
    endDeleting(name)
    throw new Error('删除标记写失败，账号未删除')
  }
  try {
    withTenantModelAssignmentRemoved(config, name, () =>
      withConversationSelectionRemoved(config, name, () => applyUserDelete(config, actor, name)))
  } catch (error) {
    // The row is still there. A marker left behind would lock the live account out.
    try { clearHomeDeleteFailed(config.tenantRoot, name) } catch { /* the row was not removed */ }
    try { clearLoginDeleted(config.tenantRoot, name) } catch { /* the row was not removed */ }
    await whenIdle(name)
    endDeleting(name)
    throw error
  }
  await whenIdle(name)
  await supervisor.awaitPendingStart(name)
  const done: string[] = ['users.yaml 中的账号已删除']
  const warnings: string[] = []
  const stopped = supervisor.stopTenant(name, `deleted from the admin console by ${actor}`)
  const exited = await supervisor.awaitTenantExit(name)
  if (stopped && exited) done.push('正在运行的后端已停止')
  if (!exited) {
    warnings.push('后端未退出，租户目录未删除')
  } else {
    try {
      deleteTenantHome(home)
      if (existsSync(home)) throw new Error('租户目录仍在')
      try {
        clearHomeDeleteFailed(config.tenantRoot, name)
      } catch {
        warnings.push('删除标记清理失败')
      }
      if (!existsSync(home)) done.push('租户目录已删除')
    } catch (error) {
      warnings.push(`租户目录删除失败：${error instanceof Error ? error.message : String(error)}`)
    }
    // The process is gone. The marker, when it is still there, blocks the next start.
    endDeleting(name)
  }

  revokeLoginLinks(config, name)
  const lanes = removeLuopanRecipientEverywhere(config, name)
  if (lanes.length > 0) done.push(`已从罗盘收件人中移除（${lanes.join(', ')}）`)

  appendAudit(config, {
    actor,
    action: 'user.delete',
    target: name,
    summary: `${done.join('；')}${warnings.length > 0 ? `；警告：${warnings.join('；')}` : ''}`,
  })
  return { done, warnings }
}

/**
 * Stop one tenant's backend so its next request respawns on current settings.
 * @param context - config, backend pool, and the acting admin.
 * @param target - login name.
 * @returns whether a running backend was stopped.
 */
function restartTenant(context: AdminContext, target: string): boolean {
  assertAdmin(context.config, context.user)
  // announce: the tenant's open browsers get a 1012 close, so they show "updating" instead of a fault.
  const stopped = context.supervisor.stopTenant(target, `restarted from the admin console by ${context.user}`, true)
  appendAudit(context.config, {
    actor: context.user,
    action: 'tenant.restart',
    target,
    summary: stopped ? 'backend stopped; it respawns on their next request' : 'no backend was running',
  })
  return stopped
}

/**
 * Serve one `/__gw/admin*` request.
 *
 * @param req - the incoming request.
 * @param res - the response, owned by this call.
 * @param context - config, backend pool, and the verified session subject.
 */
export async function handleAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: AdminContext,
): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://gateway.invalid').pathname
  if (path !== `${ADMIN_PATH}/api/models` && !path.startsWith(`${ADMIN_PATH}/api/models/`)) {
    await dispatchAdminRequest(req, res, context)
    return
  }
  const method = (req.method ?? 'GET').toUpperCase()
  try {
    // Authenticate before exposing revisions or model preconditions. Native
    // browser callers and signed internal callers share the same write guard.
    assertAdmin(context.config, context.user)
    assertSameOrigin(req.headers, method)
    registerRevisionResponse(res, context.config)
    if (method === 'GET' || method === 'HEAD') {
      await dispatchAdminRequest(req, res, context)
      return
    }
    const revision = req.headers['if-match']
    if (typeof revision !== 'string' || revision === '') {
      sendJson(res, 428, { error: '请先刷新管理数据' })
      return
    }
    // Finish receiving the body before owning the cross-process lock. The
    // dispatcher will read these same bytes after its locked revision check.
    const body = await readBody(req, MAX_BODY_BYTES)
    if (body === BODY_TOO_LARGE) { sendPayloadTooLarge(res); return }
    if (body === undefined) { sendJson(res, 400, { error: 'invalid request body' }); return }
    cacheBody(req, body)
    await withModelMutationLock(context.config, async () => {
      if (revision !== adminRevision(context.config)) {
        sendJson(res, 409, { error: '配置已被其他管理员修改，请刷新后重试' })
        return
      }
      await dispatchAdminRequest(req, res, context)
    })
  } catch (error) { sendAdminError(res, error) }
}

function sendAdminError(res: ServerResponse, error: unknown): void {
  if (error instanceof PayloadTooLargeError) {
    if (!res.headersSent) sendPayloadTooLarge(res)
    else res.end()
    return
  }
  if (error instanceof AdminAuthorizationError && error.refusal === 'not-admin') {
    sendNotFound(res)
    return
  }
  const status = error instanceof UnifiedStorageError ? error.status
    : error instanceof ModelMutationBusyError ? 409 : error instanceof AdminAuthorizationError ? error.status : 400
  const message = error instanceof ModelMutationBusyError ? '配置正在更新，请刷新后重试' : error instanceof Error ? error.message : String(error)
  if (!res.headersSent) sendJson(res, status, { error: message })
  else res.end()
}

async function dispatchAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: AdminContext,
): Promise<void> {
  const { config } = context
  const path = new URL(req.url ?? '/', 'http://gateway.invalid').pathname
  const method = (req.method ?? 'GET').toUpperCase()
  try {
    // Gate one. Gate two lives inside each function that writes.
    assertAdmin(config, context.user)
    assertSameOrigin(req.headers, method)

    if (path === ADMIN_PATH || path === `${ADMIN_PATH}/`) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end(renderAdminPage(context.user))
      return
    }

    if (path === ADMIN_PATH + '/api/storage' || path === ADMIN_PATH + '/api/storage/actions') {
      // Business administrators on the tenant listener do not hold Console credentials.
      if (!isConsoleAdmin(context.user) || req.url !== path) { sendNotFound(res); return }
      if (method === 'GET' && path === ADMIN_PATH + '/api/storage') {
        sendJson(res, 200, await readUnifiedStorage(config, context.user))
      } else if (method === 'POST' && path === ADMIN_PATH + '/api/storage/actions') {
        sendJson(res, 200, await performUnifiedStorageAction(config, context.user, await readJson(req)))
      } else sendNotFound(res)
      return
    }

    if (path === `${ADMIN_PATH}/api/roles` && method === 'GET') {
      sendJson(res, 200, rolesPayload(context))
      return
    }

    if (path === `${ADMIN_PATH}/api/roles/capability-review` && method === 'GET') {
      sendJson(res, 200, capabilityReviewPayload(context))
      return
    }

    if (path === `${ADMIN_PATH}/api/roles` && method === 'POST') {
      const body = await readJson(req)
      const name = body?.name
      const copyFrom = body?.copyFrom
      if (typeof name !== 'string' || typeof copyFrom !== 'string') {
        sendJson(res, 400, { error: 'gateway admin: "name" and "copyFrom" are required' })
        return
      }
      createRole(config, context.user, name, copyFrom)
      sendJson(res, 200, { ok: true })
      return
    }

    const reviewMatch = /^\/__gw\/admin\/api\/roles\/([^/]+)\/capability-review$/u.exec(path)
    if (reviewMatch?.[1] !== undefined && method === 'POST') {
      reviewRoleCapabilities(config, context.user, decodeURIComponent(reviewMatch[1]))
      sendJson(res, 200, { ok: true })
      return
    }

    const featuresMatch = /^\/__gw\/admin\/api\/roles\/([^/]+)\/features$/u.exec(path)
    if (featuresMatch?.[1] !== undefined && method === 'PUT') {
      const role = decodeURIComponent(featuresMatch[1])
      const body = await readJson(req)
      const features = body === undefined ? undefined : toFeatureMap(body)
      if (features === undefined) {
        sendJson(res, 400, { error: 'gateway admin: a body of { "features": { "<feature id>": true | false } } is required' })
        return
      }
      const file = writeRoleFeatures(config, context.user, role, features)
      if (config.financeRoot !== undefined) context.supervisor.stopRevokedFinanceAccess()
      sendJson(res, 200, { ok: true, file, affected: holdersOf(config, role), stale: staleTenants(context) })
      return
    }

    const roleMatch = /^\/__gw\/admin\/api\/roles\/([^/]+)$/u.exec(path)
    if (roleMatch?.[1] !== undefined) {
      const role = decodeURIComponent(roleMatch[1])
      if (method === 'PUT') {
        const body = await readJson(req)
        if (body === undefined) {
          sendJson(res, 400, { error: 'gateway admin: a JSON body is required' })
          return
        }
        const draft = toEntitlementDraft(body)
        if (draft === undefined) {
          sendJson(res, 400, { error: 'gateway admin: a draft needs "allow" as a key-to-value-list mapping, "dailyLimits" as a key-to-number mapping, and an optional string "resetTimezone"' })
          return
        }
        const file = writeRoleEntitlements(config, context.user, role, draft)
        sendJson(res, 200, { ok: true, file, affected: holdersOf(config, role), stale: staleTenants(context) })
        return
      }
      if (method === 'DELETE') {
        deleteRole(config, context.user, role)
        sendJson(res, 200, { ok: true })
        return
      }
    }

    if (path === `${ADMIN_PATH}/api/users` && method === 'POST') {
      const body = await readJson(req)
      if (body === undefined) {
        sendJson(res, 400, { error: 'gateway admin: a JSON body is required' })
        return
      }
      sendJson(res, 200, { ok: true, results: importUsers(context, body) })
      return
    }

    if (path === `${ADMIN_PATH}/api/models` && method === 'GET') {
      sendJson(res, 200, modelPayload(config))
      return
    }
    if (path === `${ADMIN_PATH}/api/models/selection` && method === 'GET') {
      sendJson(res, 200, modelSelectionPayload(config))
      return
    }
    if (path === `${ADMIN_PATH}/api/models/selection` && method === 'PUT') {
      const body = await readJson(req)
      if (body === undefined) {
        sendJson(res, 400, { error: 'gateway admin: a JSON model-selection body is required' })
        return
      }
      setModelSelection(config, context.user, body, context.supervisor)
      await refreshConversationUsage(config).catch(() => undefined)
      sendJson(res, 200, modelSelectionPayload(config))
      return
    }
    if (path === `${ADMIN_PATH}/api/models/usage` && method === 'GET') {
      sendJson(res, 200, usageAdminPayload(config))
      return
    }
    if (path === `${ADMIN_PATH}/api/models/usage/refresh` && method === 'POST') {
      sendJson(res, 200, await refreshConversationUsage(config))
      return
    }
    if (path === `${ADMIN_PATH}/api/models/credit-rates` && method === 'GET') {
      sendJson(res, 200, readModelCreditRates(config))
      return
    }
    if (path === `${ADMIN_PATH}/api/models/credit-rates` && method === 'PUT') {
      const body = await readJson(req)
      if (body === undefined) {
        sendJson(res, 400, { error: 'gateway admin: a JSON credit-rates body is required' })
        return
      }
      const saved = setModelCreditRates(config, context.user, body)
      await refreshConversationUsage(config).catch(() => undefined)
      sendJson(res, 200, saved)
      return
    }
    if (path === `${ADMIN_PATH}/api/models/deployments` && method === 'GET') {
      sendJson(res, 200, deploymentPayload(config, process.env.DSH_MODEL_DEFAULT_RELEASE))
      return
    }
    if (path === `${ADMIN_PATH}/api/models/publish-all` && method === 'POST') {
      const body = await readJson(req)
      const defaultReleaseId = typeof body?.defaultReleaseId === 'string' ? body.defaultReleaseId : process.env.DSH_MODEL_DEFAULT_RELEASE
      sendJson(res, 200, { ok: true, assignment: publishAllModelPolicy(config, context.user, defaultReleaseId,
        (tenants, route, file) => context.supervisor.assertConversationModels(tenants, route, file)) })
      return
    }
    if (path === `${ADMIN_PATH}/api/models/publish` && method === 'POST') {
      const body = await readJson(req)
      sendJson(res, 200, { ok: true, assignment: publishModelPolicy(config, context.user, body?.tenant, body?.releaseId,
        (tenants, route, file) => context.supervisor.assertConversationModels(tenants, route, file)) })
      return
    }
    if (path === `${ADMIN_PATH}/api/models/credential` && method === 'PUT') {
      const body = await readJson(req)
      setModelCredential(config, context.user, body?.apiKey, body?.provider ?? 'qianwen-plan')
      sendJson(res, 200, { ok: true })
      return
    }
    if (path === `${ADMIN_PATH}/api/models/route` && method === 'PUT') {
      const body = await readJson(req)
      setModelRoute(config, context.user, body?.slot, body?.model, body?.provider ?? 'qianwen-plan')
      sendJson(res, 200, { ok: true })
      return
    }
    if (path === `${ADMIN_PATH}/api/settings` && method === 'GET') {
      sendJson(res, 200, settingsPayload(config))
      return
    }

    if (path === `${ADMIN_PATH}/api/settings/model-providers` && method === 'POST') {
      const body = await readJson(req)
      if (body === undefined) throw new Error('请填写供应商配置')
      const provider = putModelProvider(config, context.user, body)
      appendAudit(config, { actor: context.user, action: 'settings.model-provider', target: provider.id, summary: `created ${provider.name}; key ${provider.hasKey ? 'configured' : 'absent'}` })
      sendJson(res, 200, { ok: true, provider })
      return
    }

    const providerMatch = /^\/__gw\/admin\/api\/settings\/model-providers\/([^/]+)$/u.exec(path)
    if (providerMatch?.[1] !== undefined && (method === 'PUT' || method === 'DELETE')) {
      const id = decodeURIComponent(providerMatch[1])
      if (method === 'DELETE') {
        deleteModelProvider(config, context.user, id)
        appendAudit(config, { actor: context.user, action: 'settings.model-provider', target: id, summary: 'deleted provider' })
        sendJson(res, 200, { ok: true })
      } else {
        const body = await readJson(req)
        if (body === undefined) throw new Error('请填写供应商配置')
        const provider = putModelProvider(config, context.user, body, id)
        appendAudit(config, { actor: context.user, action: 'settings.model-provider', target: id, summary: `updated ${provider.name}; key ${typeof body.apiKey === 'string' && body.apiKey.trim() ? 'replaced' : 'retained'}` })
        sendJson(res, 200, { ok: true, provider })
      }
      return
    }

    if (path === `${ADMIN_PATH}/api/settings/template` && method === 'PUT') {
      const body = await readJson(req)
      if (body === undefined) {
        sendJson(res, 400, { error: 'gateway admin: a JSON body is required' })
        return
      }
      putTemplate(context, body)
      sendJson(res, 200, { ok: true })
      return
    }

    if (path === `${ADMIN_PATH}/api/settings/reasoning` && method === 'PUT') {
      const body = await readJson(req)
      if (body === undefined) {
        sendJson(res, 400, { error: 'gateway admin: a JSON body is required' })
        return
      }
      sendJson(res, 200, { ok: true, restart: putReasoning(context, body) })
      return
    }

    if (path === `${ADMIN_PATH}/api/luopan/holds` && method === 'GET') {
      sendJson(res, 200, { holds: readLuopanHolds(config.tenantRoot) })
      return
    }
    if (path === `${ADMIN_PATH}/api/luopan/stops` && method === 'GET') {
      sendJson(res, 200, { stops: context.supervisor.unresolvedStops() })
      return
    }
    if (path === `${ADMIN_PATH}/api/luopan/stops/recover` && method === 'POST') {
      const body = await readJson(req)
      if (body === undefined || typeof body.user !== 'string' || !isValidUsername(body.user) || typeof body.id !== 'string' || typeof body.version !== 'string' || !/^[a-f0-9]{64}$/.test(body.version)
        || body.treeExited !== true || typeof body.treeEvidence !== 'string' || body.treeEvidence.trim().length < 8 || body.treeEvidence.length > 1000) throw new Error('请核验停止代次及进程树退出，并提供依据')
      const { user, id, version, treeEvidence } = body
      await context.supervisor.recoverStop(user, id, version, () => {
        assertAdmin(config, context.user)
        appendRecoveryAudit(config, { actor: context.user, action: 'luopan.recovery', target: user, summary: JSON.stringify({ stopId: id, version, treeEvidence: treeEvidence.trim() }) })
      })
      sendJson(res, 200, { ok: true })
      return
    }
    if (path === `${ADMIN_PATH}/api/luopan/holds/recover` && method === 'POST') {
      const body = await readJson(req)
      if (body === undefined) throw new Error('需要 JSON 请求体')
      await recoverLuopan(context, body)
      sendJson(res, 200, { ok: true })
      return
    }

    if (path === `${ADMIN_PATH}/api/settings/hero-effects` && method === 'PUT') {
      const body = await readJson(req)
      if (body === undefined) {
        sendJson(res, 400, { error: 'gateway admin: a JSON body is required' })
        return
      }
      sendJson(res, 200, { ok: true, hotReload: true, heroEffects: putHeroEffects(context, body) })
      return
    }

    const backfillPreviewMatch = /^\/__gw\/admin\/api\/settings\/luopan\/([^/]+)\/backfill-preview$/u.exec(path)
    if (backfillPreviewMatch?.[1] !== undefined && method === 'GET') {
      const user = new URL(req.url ?? '/', 'http://gateway.invalid').searchParams.get('user')
      const preview = previewLuopanBackfill(config, context.user, decodeURIComponent(backfillPreviewMatch[1]), user)
      sendJson(res, 200, { ok: true, ...preview })
      return
    }
    const backfillMatch = /^\/__gw\/admin\/api\/settings\/luopan\/([^/]+)\/backfill$/u.exec(path)
    if (backfillMatch?.[1] !== undefined && method === 'POST') {
      const body = await readJson(req)
      if (body === undefined) throw new Error('需要 JSON 请求体')
      const job = startLuopanBackfill(config, context.supervisor, context.user, decodeURIComponent(backfillMatch[1]), body.user, body.fingerprint)
      sendJson(res, 200, { ok: true, job })
      return
    }
    const backfillJobMatch = /^\/__gw\/admin\/api\/settings\/luopan\/backfill\/([^/]+)$/u.exec(path)
    if (backfillJobMatch?.[1] !== undefined && method === 'GET') {
      const job = getLuopanBackfill(config, context.user, decodeURIComponent(backfillJobMatch[1]))
      if (job === undefined) { sendJson(res, 404, { error: '补发任务不存在或网关已重启，可重新补发' }); return }
      sendJson(res, 200, { ok: true, job })
      return
    }

    const laneMatch = /^\/__gw\/admin\/api\/settings\/luopan\/([^/]+)$/u.exec(path)
    if (laneMatch?.[1] !== undefined && method === 'PUT') {
      const body = await readJson(req)
      if (body === undefined) {
        sendJson(res, 400, { error: 'gateway admin: a JSON body is required' })
        return
      }
      sendJson(res, 200, { ok: true, restart: putLuopanLane(context, decodeURIComponent(laneMatch[1]), body) })
      return
    }

    if (path === `${ADMIN_PATH}/api/login-links` && method === 'POST') {
      const body = await readJson(req)
      if (body === undefined) {
        sendJson(res, 400, { error: 'gateway admin: a JSON body is required' })
        return
      }
      sendJson(res, 200, { ok: true, links: await createLoginLinks(context, req, body) })
      return
    }

    const userMatch = /^\/__gw\/admin\/api\/users\/([^/]+)$/u.exec(path)
    if (userMatch?.[1] !== undefined && method === 'PUT') {
      const body = await readJson(req)
      if (body === undefined) {
        sendJson(res, 400, { error: 'gateway admin: a JSON body is required' })
        return
      }
      const done = await putUser(context, decodeURIComponent(userMatch[1]), body)
      sendJson(res, 200, { ok: true, done })
      return
    }
    if (userMatch?.[1] !== undefined && method === 'DELETE') {
      const result = await deleteUser(context, decodeURIComponent(userMatch[1]))
      sendJson(res, 200, { ok: result.warnings.length === 0, ...result })
      return
    }

    if (path === `${ADMIN_PATH}/api/status` && method === 'GET') {
      sendJson(res, 200, statusPayload(context))
      return
    }

    if (path.startsWith(`${ADMIN_PATH}/api/feedback`)) {
      const params = new URL(req.url ?? '/', 'http://gateway.invalid').searchParams
      if (path === `${ADMIN_PATH}/api/feedback` && method === 'GET') {
        const offset = Number(params.get('offset') ?? '0')
        const limit = Number(params.get('limit') ?? '50')
        sendJson(res, 200, await listFeedback(config, context.user, parseFeedbackFilter(params), offset, limit))
        return
      }
      if (path === `${ADMIN_PATH}/api/feedback/item` && method === 'GET') {
        sendJson(res, 200, await readFeedbackItem(config, context.user, params.get('key') ?? ''))
        return
      }
      if (path === `${ADMIN_PATH}/api/feedback/export` && method === 'GET') {
        sendJson(res, 200, await exportFeedback(config, context.user, parseFeedbackFilter(params)))
        return
      }
      if (path === `${ADMIN_PATH}/api/feedback/triage` && method === 'PUT') {
        const request = parseTriageRequest(await readJson(req))
        try {
          sendJson(res, 200, { ok: true, triage: await putFeedbackTriage(config, context.user, request) })
        } catch (error) {
          if (!(error instanceof FeedbackConflictError)) throw error
          sendJson(res, 409, { error: error.message, triage: error.current })
        }
        return
      }
    }

    if (path === `${ADMIN_PATH}/api/product-template-usage` && method === 'GET') {
      const tenant = new URL(req.url ?? '/', 'http://gateway.invalid').searchParams.get('tenant') ?? undefined
      sendJson(res, 200, await readProductTemplateUsage(config, context.user, tenant))
      return
    }

    const creatorMatch = /^\/__gw\/admin\/api\/product-template-usage\/([^/]+)\/creator$/u.exec(path)
    if (creatorMatch?.[1] !== undefined && method === 'PUT') {
      const workflowId = decodeURIComponent(creatorMatch[1]), body = await readJson(req)
      if (body === undefined) throw new Error('需要 JSON 请求体')
      const report = await readProductTemplateUsage(config, context.user)
      if (!report.templates.some(row => row.workflowId === workflowId)) throw new Error('模板不存在于当前目录或统计记录中')
      const creator = setTemplateCreator(config, workflowId, body.creator)
      appendAudit(config, { actor: context.user, action: 'template.creator', target: workflowId, summary: creator === '' ? 'cleared template creator' : `creator set to ${creator}` })
      sendJson(res, 200, { ok: true, workflowId, creator })
      return
    }

    if (path === `${ADMIN_PATH}/api/product-template-names` && method === 'GET') {
      sendJson(res, 200, await readProductTemplateNames(config, context.user))
      return
    }

    const templateNameMatch = /^\/__gw\/admin\/api\/product-template-names\/templates\/([^/]+)$/u.exec(path)
    const shelfNameMatch = /^\/__gw\/admin\/api\/product-template-names\/shelves\/([^/]+)\/([^/]+)$/u.exec(path)
    if ((templateNameMatch !== null || shelfNameMatch !== null) && method === 'PUT') {
      const body = await readJson(req)
      if (body === undefined || !('name' in body)) {
        sendJson(res, 400, { error: 'gateway admin: a body of { "name": string | null } is required' })
        return
      }
      if (templateNameMatch?.[1] !== undefined) {
        await setProductTemplateName(config, context.user, decodeURIComponent(templateNameMatch[1]), body.name)
      } else if (shelfNameMatch?.[1] !== undefined && shelfNameMatch[2] !== undefined) {
        await setProductShelfName(config, context.user, decodeURIComponent(shelfNameMatch[1]), decodeURIComponent(shelfNameMatch[2]), body.name)
      }
      sendJson(res, 200, { ok: true })
      return
    }

    if (path === `${ADMIN_PATH}/api/audit` && method === 'GET') {
      sendJson(res, 200, readAudit(config))
      return
    }

    const logMatch = /^\/__gw\/admin\/api\/logs\/([^/]+)$/u.exec(path)
    if (logMatch?.[1] !== undefined && method === 'GET') {
      streamLog(res, config, decodeURIComponent(logMatch[1]))
      return
    }

    if (path === `${ADMIN_PATH}/api/restart` && method === 'POST') {
      const body = await readJson(req)
      const names = body?.names
      if (!Array.isArray(names) || names.length === 0 || names.some(name => typeof name !== 'string')) {
        sendJson(res, 400, { error: 'gateway admin: "names" must be a non-empty list of login names' })
        return
      }
      if (names.length > MAX_BATCH) throw new Error(`gateway admin: at most ${String(MAX_BATCH)} restarts per batch`)
      const stopped = [...new Set(names as string[])].filter(target => restartTenant(context, target))
      sendJson(res, 200, { ok: true, stopped })
      return
    }

    // The operator is about to restart the whole gateway (Console stop/restart): tell every open browser first.
    if (path === `${ADMIN_PATH}/api/announce-restart` && method === 'POST') {
      assertAdmin(context.config, context.user)
      sendJson(res, 200, { ok: true, announced: context.supervisor.announceRestartAll() })
      return
    }

    const restartMatch = /^\/__gw\/admin\/api\/restart\/([^/]+)$/u.exec(path)
    if (restartMatch?.[1] !== undefined && method === 'POST') {
      sendJson(res, 200, { ok: true, stopped: restartTenant(context, decodeURIComponent(restartMatch[1])) })
      return
    }

    sendNotFound(res)
  } catch (error) {
    sendAdminError(res, error)
  }
}

/**
 * Whether a request path belongs to the admin console.
 * @param path - the request pathname.
 * @returns true when this module owns it.
 */
export function isAdminPath(path: string): boolean {
  return path === ADMIN_PATH || path.startsWith(`${ADMIN_PATH}/`)
}

/**
 * Whether the signed-in user should be offered the console entry point.
 * @param config - resolved deployment settings.
 * @param user - the session subject.
 * @returns true when they currently hold an admin role.
 */
export function shouldOfferConsole(config: GatewayConfig, user: string): boolean {
  return isAdmin(config, user)
}
