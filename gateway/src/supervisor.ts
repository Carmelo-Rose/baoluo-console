/**
 * The tenant backend pool: one `dsh web` child process per logged-in user,
 * each with its own DSH_HOME. Separate homes and processes partition normal
 * product state, but every backend still runs as the same Windows account and
 * this pool is not an OS security boundary.
 *
 * Each backend binds 127.0.0.1 on a private port; only the gateway is exposed.
 * The backend's own browser-session cookie is minted here during a handshake
 * and kept server-side, so a browser never sees it.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, type WriteStream } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { basename, dirname, join } from 'node:path'
import type { Duplex } from 'node:stream'
import { consoleRoleBases, loadConsoleState, resolveFeatureStates } from './admin-entitlements.ts'
import { loadFeatureCatalog } from './admin-features.ts'
import { loadCordisYaml } from './cordis-yaml.ts'
import { modelSecretFile, PROVIDER_INFO, type ModelPolicy } from './admin-models.ts'
import { isAdminIn } from './admin-authorization.ts'
import { childEnvironment } from './child-environment.ts'
import { GATEWAY_DIR, storageEndpoint, type GatewayConfig } from './config.ts'
import { effectiveHeroEffects, effectiveLuopan, effectiveReasoningEffort, effectiveTenantTemplate, ensureHeroEffectsPatchFile, type ReasoningEffort } from './console-settings.ts'
import { modelProviderLaunch, syncModelCredentials } from './model-providers.ts'
import { productScope } from './product-feedback.ts'
import { BACKEND_COOKIE_PREFIX } from './session-cookie.ts'
import { currentShareToken, issueShareToken, revokeShareToken, shareTokenFor, userPrincipal } from './share-token.ts'
import { isDeleting } from './tenant-lifecycle.ts'
import { assertTenantHomeClaim, provisionTenantHome } from './tenant-template.ts'
import { ensureTenantProfile } from './tenant-profile.ts'
import { loadUsers, type GatewayUser } from './users.ts'
import { financeHome, usageProjectionFile } from './account-homes.ts'
import { assignNewTenantDefault, tenantDeploymentsFile } from './admin-model-deployments.ts'
import { isConversationModel, resolveTenantLaunch } from './tenant-deployments.ts'
import { closeFrame, SERVICE_RESTART_CLOSE_CODE } from './ws-close.ts'
import { isPreviousJobGone } from './windows-tenant-job.ts'
import { appendRecoveryAudit } from './admin-audit.ts'
import { beginStopHold, canonicalTenantRoot, confirmStopHold, endStopHold, hasLuopanHold, luopanHoldUsers, readStopHolds, updateStopPid } from './luopan-holds.ts'

export { financeAccountKey } from './account-homes.ts'

/** Readiness line printed by packages/bundle/web-app/src/index.ts. */
const READY_LINE = /^dsh web: (\S+)/m
const CONVERSATION_MODELS_LINE = /^dsh conversation models v1: (.+)$/m

/** How often idle backends are considered for reaping. */
const REAP_INTERVAL_MS = 60_000
/** Bound log retention when a descendant keeps an exited child's output pipe open. */
const LOG_CLOSE_GRACE_MS = 1_000

/** Absolute directories owned by one tenant's managed Workspace provider. */
export interface TenantManagedRoots {
  /** First-level registered Workspace directories. */
  readonly workspacesRoot: string
  /** Per-Session persistent scratch directories. */
  readonly scratchRoot: string
  /** Administrator-retained Workspace directories and journals. */
  readonly retiredRoot: string
}

/**
 * Resolve the three managed roots below one tenant home.
 * @param home - absolute tenant DSH_HOME.
 * @returns the roots passed to the tenant backend.
 */
export function resolveTenantManagedRoots(home: string): TenantManagedRoots {
  return {
    workspacesRoot: join(home, 'workspaces'),
    scratchRoot: join(home, 'scratch'),
    retiredRoot: join(home, 'retired-workspaces'),
  }
}

/**
 * Console-created roles, mapping each to the role it was copied from. A role
 * created through the admin console has no `harness.rolePatches` entry of its
 * own — the config file is never rewritten at runtime, because it is full of
 * load-bearing comments a YAML round-trip would eat — so it inherits its base
 * role's overlays and adds only its own generated one.
 */
export type ConsoleRoleBases = ReadonlyMap<string, string>

/** The admin console's generated overlay for one role, when it exists on disk. */
function generatedOverlayOf(config: GatewayConfig, role: string): readonly string[] {
  if (config.consoleOverlayDir === '') return []
  const path = join(config.consoleOverlayDir, `${role}.cordis.patch.yml`)
  return existsSync(path) ? [path] : []
}

/**
 * The `--patch` overlays one tenant's role adds on top of the shared ones.
 * An unknown role is a hard failure rather than a fallback to some other
 * role's overlays: silently downgrading would turn one configuration typo
 * into a permission incident.
 *
 * Layering, in application order: the hand-written overlays
 * `harness.rolePatches` names, then the admin console's generated overlay for
 * that role. `--patch` merges per row id with the last writer winning, so the
 * generated layer overrides the hand-written one without the hand-written file
 * being touched — which is the whole point of generating a separate file
 * rather than editing `gateway/roles/*.cordis.patch.yml` in place.
 *
 * @param config - resolved gateway settings.
 * @param user - login name, named in the failure text.
 * @param role - the user's declared role, or undefined to take `defaultRole`.
 * @param consoleRoleBases - console-created roles and the role each copies.
 * @returns absolute overlay paths; empty when no role table is configured at
 *   all, which is the pre-role behavior of one shared composition per tenant.
 * @throws when the resolved role is defined neither by `harness.rolePatches`
 *   nor as a console role, or when console role bases form a cycle.
 */
export function resolveRolePatches(
  config: GatewayConfig,
  user: string,
  role: string | undefined,
  consoleRoleBases: ConsoleRoleBases = new Map(),
): readonly string[] {
  const { rolePatches, defaultRole } = config
  if (Object.keys(rolePatches).length === 0) return []
  const walk = (name: string, seen: Set<string>): readonly string[] => {
    if (seen.has(name)) {
      throw new Error(`gateway: role ${JSON.stringify(name)} inherits from itself; fix the role bases in the admin console state`)
    }
    seen.add(name)
    const declared = rolePatches[name]
    if (name === 'finance' && config.financeRoleBase !== undefined && declared !== undefined) {
      return [...walk(config.financeRoleBase, seen), ...declared, ...generatedOverlayOf(config, name)]
    }
    if (declared !== undefined) return [...declared, ...generatedOverlayOf(config, name)]
    const base = consoleRoleBases.get(name)
    if (base !== undefined) return [...walk(base, seen), ...generatedOverlayOf(config, name)]
    throw new Error(`gateway: user ${JSON.stringify(user)} has role ${JSON.stringify(name)}, which harness.rolePatches does not define; refusing to start their backend with another role's entitlements`)
  }
  return walk(role ?? defaultRole, new Set())
}

/** The two ends of one proxied WebSocket: the browser's socket and the backend's. */
export interface ProxiedSocket {
  readonly client: Duplex
  readonly upstream: Duplex
}

/** One tenant's backend process and the state the proxy needs. */
export interface TenantBackend {
  /** Login name owning this backend. */
  readonly user: string
  /** Absolute DSH_HOME of this tenant. */
  home: string
  /** Loopback port the backend listens on. */
  port: number
  /** Backend browser-session cookies, held gateway-side and never sent downstream. */
  readonly cookies: Map<string, string>
  /** Open proxied WebSockets; a backend with any is never reaped. */
  activeSockets: number
  /** The open proxied WebSockets themselves, so a planned restart can tell their browsers first. */
  sockets?: Set<ProxiedSocket>
  /** Epoch milliseconds of the last proxied request or socket close. */
  lastActivity: number
  /** Whether the handshake completed and the backend may be proxied to. */
  ready: boolean
  /** The running child, absent while stopped. */
  child?: ChildProcess
  /** Append-only log of the child's stdout and stderr. */
  log?: WriteStream
  /** In-flight start, shared by concurrent requests for the same tenant. */
  starting?: Promise<TenantBackend>
  /** {@link launchSignature} of the running child's composition. */
  signature?: string
  /** Whether this generation was given access to the shared finance ledger. */
  financeEnabled?: boolean
  /** The quota path also identifies this generation when the ordinary home disappears. */
  usageProjection?: string | null
  /** Startup fingerprint limited to changes that still need a restart. */
  conversationSignature?: string
  /** Models the current child confirmed from its loaded adapter catalog. */
  conversationModels?: ReadonlySet<string>
  /** Registry the current child reads for conversations when registry mode is active. */
  conversationDeploymentsFile?: string
  /**
   * Spawn count for this record. Exit proof is stored against this number.
   * A resolved proof from an earlier count is not proof that this process exited.
   */
  generation?: number
}

/** What one tenant's login resolves to before its backend is composed. */
export interface TenantComposition {
  /** Role overlays in application order. */
  readonly rolePatches: readonly string[]
  /** Effective role of the current account; absent when no account exists. */
  readonly role?: string
  /** Whether the effective role is in `harness.admin.roles`. */
  readonly isAdmin: boolean
  /** The console's thinking effort for non-administrators; undefined keeps DeepSeek's default. */
  readonly reasoningEffort?: ReasoningEffort
}

/** Require an explicit role-layer grant as well as a configured shared ledger. */
function hasFinanceAccess(config: GatewayConfig, composition: TenantComposition): boolean {
  if (config.financeRoot === undefined || composition.role !== 'finance') return false
  const feature = loadFeatureCatalog(config).features.find(entry => entry.id === 'invoice-tracking')
  if (feature === undefined || feature.rows.length !== 1 || feature.rows[0] !== 'invoice-tracking-access') return false
  const state = resolveFeatureStates(config, composition.rolePatches, { features: [feature] })[feature.id]
  return state?.enabled === true && state.source !== undefined && state.source.layer !== 'shared'
}

/**
 * Build the `dsh web` arguments and environment for one tenant backend.
 *
 * Overlay order is load-bearing: `--patch` merges per row id with the last
 * writer winning, so the shared administrator policies (model picker, settings
 * surfaces) are appended after every role layer and a custom role cannot
 * inherit them from an administrator base.
 *
 * @param config - resolved gateway settings.
 * @param record - the tenant's login name, home, and allocated port.
 * @param managed - the tenant's managed Workspace roots.
 * @param composition - the tenant's role overlays and administrator status.
 * @param shareToken - bearer token for this launch. Omitted reuses or mints the
 *   in-memory token for the account. Callers that are about to spawn pass the
 *   token from {@link issueShareToken} so a staleness probe does not rotate it.
 * @returns child arguments for the installed DSH CLI and the child environment.
 */
export function tenantLaunch(
  config: GatewayConfig,
  record: Pick<TenantBackend, 'user' | 'home' | 'port'>,
  managed: TenantManagedRoots,
  composition: TenantComposition,
  shareToken?: string,
): { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv; readonly cwd?: string } {
  // Only an explicit account incarnation may join the cohort. The separate
  // finance home must never mount the ordinary account's query database.
  const configured = config.unifiedStorage
  const account = config.usersFile ? loadUsers(config.usersFile).get(record.user) : undefined
  const principal = account?.sessionPrincipalId
  const usageFile = account && usageProjectionFile(config, account)
  const finance = hasFinanceAccess(config, composition)
  if (finance && (!account || (account.role ?? config.defaultRole) !== 'finance' || !config.financeRoot
    || record.home !== financeHome(config.financeRoot, account))) {
    throw new Error('gateway: finance account or home changed during launch')
  }
  const managedModels = modelProviderLaunch(config, record.home, composition.rolePatches)
  const previewPrincipal = account === undefined ? undefined
    : `preview-${productScope({ name: record.user, sessionPrincipalId: account.sessionPrincipalId })}`
  const previewGranted = configured?.previewOnly === true && account !== undefined && !finance
    && hasProductPipelineGrant(config, composition)
  const storagePrincipal = configured?.previewOnly === true ? previewPrincipal : principal
  const storage = !finance && configured?.enabled && (!configured.previewOnly || previewGranted)
    && storagePrincipal !== undefined && configured.tenantPrincipals.includes(storagePrincipal)
    ? configured : undefined
  const heroEffectsPatch = ensureHeroEffectsPatchFile(config)
  const args = [
    config.dshCli ?? join(config.repoRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'web',
    ...config.patches.flatMap(patch => ['--patch', patch]),
    ...composition.rolePatches.flatMap(patch => ['--patch', patch]),
    ...(storage ? ['--patch', storage.tenantPatch] : []),
    '--patch', heroEffectsPatch,
    ...(managedModels.patch === undefined ? [] : ['--patch', managedModels.patch]),
    // Last, so they follow every role layer, whether hand-written or generated.
    '--patch', join(config.policyRoot ?? config.repoRoot, 'model-selection-policy.cordis.patch.yml'),
    '--patch', join(config.policyRoot ?? config.repoRoot, 'admin-surfaces.cordis.patch.yml'),
    '--no-open', '--host', '127.0.0.1', '--port', String(record.port),
  ]
  const env: NodeJS.ProcessEnv = {
    ...childEnvironment({ ...process.env, ...managedModels.env }),
    DSH_HOME: record.home,
    DSH_MODEL_ROUTING_FILE: join(dirname(config.consoleSettingsFile), 'model-routing.json'),
    DSH_CONVERSATION_SELECTION_FILE: join(dirname(config.consoleSettingsFile), 'conversation-model-selection.json'),
    ...(usageFile ? { DSH_CONVERSATION_USAGE_STATE_FILE: usageFile } : {}),
    DSH_QIANWEN_KEY_FILE: join(dirname(config.consoleSettingsFile), '.qianwen-api-key'),
    // Legacy (unassigned) tenants never carry plan routes; an assigned tenant
    // replaces this with its policy's immutable key snapshot.
    DSH_QIANWEN_PLAN_KEY_FILE: join(dirname(config.consoleSettingsFile), '.qianwen-plan-api-key'),
    DSH_GATEWAY_ADMIN: String(composition.isAdmin),
    DSH_GATEWAY_TENANT_SCOPE: productScope({ name: record.user, sessionPrincipalId: principal }),
    DSH_GATEWAY_PUBLISHED_DIR: config.publishedDir,
    DSH_LUOPAN_TOKEN_FILE: config.luopan?.tokenFile ?? '',
    ...(config.luopan?.dbPath ? { LUOPAN_DB_PATH: config.luopan.dbPath } : {}),
    DSH_LUOPAN_SCOPE_PREFIXES: JSON.stringify([...new Set(Object.values(config.luopan?.lanes ?? {}).filter(lane => lane.recipients.some(recipient => recipient.user === record.user)).flatMap(lane => lane.scopePrefixes))]),
    DSH_TENANT_ROOT: managed.workspacesRoot,
    DSH_TENANT_WORKSPACES_ROOT: managed.workspacesRoot,
    DSH_TENANT_SCRATCH_ROOT: managed.scratchRoot,
    DSH_TENANT_RETIRED_ROOT: managed.retiredRoot,
  }
  // Windows environment names are case insensitive. Remove every inherited
  // spelling before publishing the gateway's own per-tenant verdict.
  for (const key of Object.keys(env)) {
    if (['DSH_FINANCE_ROOT', 'DSH_FINANCE_ACTOR', 'DSH_FINANCE_ENABLED'].includes(key.toUpperCase())) delete env[key]
  }
  env.DSH_FINANCE_ENABLED = '0'
  if (storage) {
    env.DSH_UNIFIED_TENANT_ID = storagePrincipal!
    env.DSH_UNIFIED_ROOT = storage.root
    env.DSH_UNIFIED_ENV = storage.environment
    env.DSH_UNIFIED_PORT = storageEndpoint(storage.url).port || '80'
  }
  if (finance) {
    env.DSH_FINANCE_ENABLED = '1'
    env.DSH_FINANCE_ROOT = config.financeRoot
    env.DSH_FINANCE_ACTOR = record.user
    if (principal) {
      env.DSH_ANALYTICS_POLICY_HOME = join(config.tenantRoot, record.user)
      env.DSH_ANALYTICS_POLICY_PRINCIPAL = principal
    }
  }
  if (env.DSH_FINANCE_ENABLED === '1' || config.tempRoot !== '') {
    const temp = env.DSH_FINANCE_ENABLED === '1'
      ? join(config.financeRoot!, 'temp', basename(dirname(record.home)), record.user)
      : join(config.tempRoot, record.user)
    for (const key of Object.keys(env)) {
      if (['TEMP', 'TMP', 'TMPDIR'].includes(key.toUpperCase())) delete env[key]
    }
    env.TEMP = temp
    env.TMP = temp
    env.TMPDIR = temp
  }
  // The tenant patch pins the sandbox mode, but the approval row still reads
  // this variable; the operator's shell must not be able to hand every tenant
  // a never-ask agent.
  delete env.DSH_PERMISSION_MODE
  // The console is the only source of the tenant thinking effort: the variable
  // is removed for every tenant, so an operator's shell or runtime.env never
  // reaches one, and only a non-administrator gets the console value back.
  // An administrator's backend therefore never sees the variable and runs on
  // its profile's own effort, or DeepSeek's default when it sets none.
  delete env.DEEPSEEK_REASONING_EFFORT
  if (!composition.isAdmin && composition.reasoningEffort !== undefined) {
    env.DEEPSEEK_REASONING_EFFORT = composition.reasoningEffort
  }
  // Drop inherited copies first, then write the gateway's own values. An
  // operator shell must not be able to name the tenant or present a token.
  const token = shareToken ?? shareTokenFor(record.user, principal)
  delete env.DSH_GATEWAY_USER
  delete env.DSH_GATEWAY_SHARE_TOKEN
  delete env.DSH_GATEWAY_INTERNAL_URL
  delete env.DSH_VIDEO_REMAKE_ENABLED
  if (config.videoRemake !== undefined) env.DSH_VIDEO_REMAKE_ENABLED = '1'
  env.DSH_GATEWAY_USER = record.user
  env.DSH_GATEWAY_SHARE_TOKEN = token
  env.DSH_GATEWAY_INTERNAL_URL = `http://127.0.0.1:${String(config.listenPort)}`
  // Unassigned tenants retain their legacy launch contract. These legacy files
  // are separate from the management plane's model-drafts directory. An
  // explicit assignment below replaces both paths with immutable snapshots.
  const deploymentsFile = tenantDeploymentsFile(config)
  delete env.DSH_CONVERSATION_DEPLOYMENTS_FILE
  if (existsSync(deploymentsFile)) env.DSH_CONVERSATION_DEPLOYMENTS_FILE = deploymentsFile
  env.DSH_OPENAI_MANAGED_KEY = '1'
  env.DSH_OPENAI_KEY_FILE = modelSecretFile(config, 'openai')
  env.DSH_CONVERSATION_MODELS = Object.entries(PROVIDER_INFO)
    .flatMap(([provider, entry]) => entry.models.map(model => `${provider}/${model.id}`)).join(',')
  return resolveTenantLaunch({ deploymentsFile, tenantRoot: config.tenantRoot,
    user: record.user, home: record.home, args, env, cwd: config.repoRoot })
}

/** Resolve the product-pipeline feature using the same overlays used for launch. */
function hasProductPipelineGrant(config: GatewayConfig, composition: TenantComposition): boolean {
  try {
    const patches = [...config.patches, ...composition.rolePatches]
    for (const file of patches) {
      if (!Array.isArray(loadCordisYaml(readFileSync(file, 'utf8')))) return false
    }
    const catalog = loadFeatureCatalog(config)
    const feature = catalog.features.find(entry => entry.id === 'product-pipeline')
    if (feature === undefined || feature.rows.length === 0) return false
    const state = resolveFeatureStates(config, patches, { features: [feature] })[feature.id]
    return state?.enabled === true
  } catch {
    return false
  }
}

/**
 * Fingerprint of everything one spawn composes from: the argument vector, the
 * content of every `--patch` file it names, and the environment values the
 * overlays read. Two spawns with equal fingerprints compose the same
 * backend, so a running backend whose fingerprint no longer matches what a
 * spawn would use now is running on stale roles, features, or entitlements.
 * @param args - the child arguments from {@link tenantLaunch}.
 * @param env - the child environment from {@link tenantLaunch}.
 * @param conversationLive - the backend can read conversation updates at turn start.
 * @returns a hex digest.
 */
export function launchSignature(args: readonly string[], env: NodeJS.ProcessEnv, conversationLive = false): string {
  const hash = createHash('sha256')
  for (const [index, arg] of args.entries()) {
    hash.update(arg).update('\0')
    if (args[index - 1] !== '--patch') continue
    try {
      hash.update(readFileSync(arg))
    } catch {
      // A missing overlay fails the spawn itself; here it only has to differ.
      hash.update('<missing>')
    }
    hash.update('\0')
  }
  hash.update(env.DSH_GATEWAY_ADMIN ?? '').update('\0').update(env.DSH_LUOPAN_SCOPE_PREFIXES ?? '')
    .update('\0').update(env.DSH_GATEWAY_TENANT_SCOPE ?? '')
    .update('\0').update(env.DSH_UNIFIED_TENANT_ID ?? '')
    .update('\0').update(env.DSH_UNIFIED_ROOT ?? '')
    .update('\0').update(env.DSH_UNIFIED_ENV ?? '')
    .update('\0').update(env.DSH_UNIFIED_PORT ?? '')
    .update('\0').update(env.DSH_ANALYTICS_POLICY_HOME ?? '')
    .update('\0').update(env.DSH_ANALYTICS_POLICY_PRINCIPAL ?? '')
    .update('\0').update(env.DSH_FINANCE_ENABLED ?? '0')
    .update('\0').update(env.DSH_FINANCE_ROOT ?? '')
    .update('\0').update(env.DSH_FINANCE_ACTOR ?? '')
    .update('\0').update(env.LUOPAN_DB_PATH ?? '')
    .update('\0').update(env.DSH_GATEWAY_PUBLISHED_DIR ?? '')
    .update('\0').update(env.DSH_VIDEO_REMAKE_ENABLED ?? '')
    .update('\0').update(env.DEEPSEEK_REASONING_EFFORT ?? '')
    .update('\0').update(env.DSH_TENANT_RELEASE_ID ?? '')
    .update('\0').update(env.DSH_CONVERSATION_DEPLOYMENTS_FILE ?? '')
    .update('\0').update(env.DSH_CONVERSATION_SELECTION_FILE ?? '')
    .update('\0').update(env.DSH_CONVERSATION_USAGE_STATE_FILE ?? '')
    .update('\0').update(env.DSH_BAOLUO_MODEL_REVISION ?? '')
  if (conversationLive) {
    for (const part of restartModelPolicy(env)) hash.update('\0').update(part)
  } else {
    hash.update('\0').update(env.DSH_MODEL_POLICY_REVISION ?? '')
      .update('\0').update(env.DSH_MODEL_ROUTING_FILE ?? '').update('\0').update(env.DSH_QIANWEN_KEY_FILE ?? '')
      .update('\0').update(env.DSH_QIANWEN_PLAN_KEY_FILE ?? '')
      .update('\0').update(env.DSH_OPENAI_KEY_FILE ?? '')
  }
  // DSH_GATEWAY_SHARE_TOKEN is random per launch. Hashing it would mark every
  // running backend stale and restart it on the next admin status poll.
  return hash.digest('hex')
}

function restartModelPolicy(env: NodeJS.ProcessEnv): (string | Buffer)[] {
  const file = env.DSH_MODEL_ROUTING_FILE
  if (!file || !existsSync(file)) return []
  const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (typeof data !== 'object' || data === null || !('routes' in data) || typeof data.routes !== 'object' || data.routes === null) {
    throw new Error('invalid model policy while checking tenant staleness')
  }
  const routes: [string, unknown][] = Object.entries(data.routes)
  const restartRoutes = routes.filter(([slot, route]) => slot !== 'conversation' && route !== null)
    .sort(([left], [right]) => left.localeCompare(right))
  if (restartRoutes.length === 0) return []
  const parts: (string | Buffer)[] = [JSON.stringify(restartRoutes)]
  for (const [provider, keyFile] of [['qianwen', env.DSH_QIANWEN_KEY_FILE], ['qianwen-plan', env.DSH_QIANWEN_PLAN_KEY_FILE], ['openai', env.DSH_OPENAI_KEY_FILE]]) {
    if (restartRoutes.some(([, route]) => typeof route === 'object' && route !== null && 'provider' in route && route.provider === provider)) {
      parts.push(keyFile && existsSync(keyFile) ? readFileSync(keyFile) : '<missing>')
    }
  }
  return parts
}

/** Raised when the concurrency cap is reached and every backend is busy. */
export class BackendsBusyError extends Error {
  constructor(limit: number) {
    super(`gateway: all ${String(limit)} backend slots are busy`)
    this.name = 'BackendsBusyError'
  }
}

let platformForTests: NodeJS.Platform | undefined
let runnerStopWaitForTests: number | undefined

/**
 * Test seam for the Windows stop branch. Unset uses `process.platform`.
 * Applied only to the tenant-runner process, and any inherited copy is stripped
 * so an operator shell cannot select the branch.
 */
export function setSupervisorPlatformForTests(platform: NodeJS.Platform | undefined): void {
  platformForTests = platform
}

/** Test seam for the runner's Windows graceful-stop deadline. Unset is 7s. */
export function setRunnerStopWaitForTests(ms: number | undefined): void {
  runnerStopWaitForTests = ms
}

function supervisorPlatform(): NodeJS.Platform {
  return platformForTests ?? process.platform
}

/** Whether a loopback port can be bound right now. */
function portFree(port: number): Promise<boolean> {
  return new Promise((settle) => {
    const probe = createServer()
    probe.once('error', () => { settle(false) })
    probe.once('listening', () => { probe.close(() => { settle(true) }) })
    probe.listen(port, '127.0.0.1')
  })
}

/** Stable per-user starting offset, so a user normally keeps their port across restarts. */
function preferredOffset(user: string, span: number): number {
  return createHash('sha256').update(user).digest().readUInt32BE(0) % span
}

/** Perform the launch-token exchange and collect the backend's session cookies. */
function handshake(port: number, path: string): Promise<string[]> {
  return new Promise((settle, fail) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      // The backend trust fence accepts a loopback Host with no configured
      // trustedHosts at all; see client/connection/src/api-request-trust.ts.
      headers: { host: `127.0.0.1:${String(port)}`, accept: 'text/html' },
    }, (res) => {
      res.resume()
      res.once('end', () => {
        const cookies = res.headers['set-cookie'] ?? []
        if (cookies.length === 0) {
          fail(new Error(`gateway: backend handshake returned ${String(res.statusCode)} without a session cookie`))
          return
        }
        settle(cookies)
      })
    })
    req.once('error', fail)
    req.end()
  })
}

/** Owns every tenant backend process for the lifetime of the gateway. */
export class Supervisor {
  private readonly backends = new Map<string, TenantBackend>()
  private readonly ports = new Map<string, number>()
  private readonly exitGates = new Map<string, { readonly generation: number, readonly promise: Promise<boolean>, readonly runnerPid?: number, readonly observed?: boolean }>()
  /** Share POSTs that have been sent and have not yet returned a status. */
  private readonly shareHolds = new Map<string, number>()
  /** Stop has been asked. Cleared only when a newer spawn is ready. */
  private readonly quiescing = new Set<string>()
  private readonly observedRunners = new WeakSet<ChildProcess>()
  private readonly stopIds = new Map<string, string>()
  /** Process signal deferred until the in-flight share POSTs finish. */
  private readonly deferredStops = new Map<string, () => void>()
  private readonly reaper: NodeJS.Timeout
  private stopped = false

  constructor(private readonly config: GatewayConfig, private readonly validateRoot?: () => void) {
    mkdirSync(config.tenantRoot, { recursive: true })
    canonicalTenantRoot(config.tenantRoot)
    this.reaper = setInterval(() => {
      try { this.reapIdle() } catch (error) { console.error(`gateway: idle reaper skipped: ${error instanceof Error ? error.message : String(error)}`) }
    }, REAP_INTERVAL_MS)
    this.reaper.unref()
  }

  /** Refuse work when the leased tenant-root identity is no longer present. */
  assertRootIdentity(): void { this.validateRoot?.() }

  /**
   * Resolve the current account's business features using its tenant overlay stack.
   * @param user - authenticated gateway account.
   * @returns enabled feature IDs, excluding ungranted shared finance access.
   * @throws when the role or an overlay cannot be resolved.
   */
  releaseFeatures(user: string): string[] {
    const composition = this.compositionOf(user)
    const patches = [...this.config.patches, ...composition.rolePatches]
    // Feature state inspection tolerates unreadable layers for the admin UI.
    // A permission response must refuse to grant access in that case.
    for (const file of patches) {
      if (!Array.isArray(loadCordisYaml(readFileSync(file, 'utf8')))) {
        throw new Error('Invalid tenant feature overlay')
      }
    }
    const catalog = loadFeatureCatalog(this.config)
    const states = resolveFeatureStates(this.config, patches, catalog)
    return catalog.features.filter(feature => states[feature.id]?.enabled === true
      && (feature.id !== 'invoice-tracking' || hasFinanceAccess(this.config, composition)))
      .map(feature => feature.id)
  }

  /** The remake demonstration belongs to the video generation entitlement. */
  hasVideoRemakeFeature(features: readonly string[]): boolean {
    return features.includes('generate-video')
      && loadFeatureCatalog(this.config).features.some(feature =>
        feature.id === 'generate-video' && feature.rows.includes('video-remake'))
  }

  /** Currently running backends, for diagnostics and capacity decisions. */
  get running(): readonly TenantBackend[] {
    return [...this.backends.values()].filter(backend => backend.child !== undefined)
  }

  /**
   * Whether this account's backend is already running and ready to proxy.
   * Does not start a backend, and cannot see another account's process.
   * @param user - login name.
   * @returns true when a live child has finished its handshake.
   */
  isReady(user: string): boolean {
    const existing = this.backends.get(user)
    return existing?.ready === true && existing.child !== undefined
  }

  /** The operator must also verify the old process tree outside this supervisor. */
  assertLuopanRecoveryReady(user: string): void {
    this.assertRootIdentity()
    const backend = this.backends.get(user)
    if (backend?.child !== undefined || backend?.starting !== undefined || this.deferredStops.has(user)) {
      throw new Error('gateway: tenant backend is still running, starting, or waiting to stop')
    }
  }

  /** Let any scheduled stop deadline settle before an operator releases a hold. */
  async awaitLuopanRecoveryReady(user: string): Promise<void> {
    this.assertLuopanRecoveryReady(user)
    const gate = this.exitGates.get(user)
    if (gate !== undefined) await gate.promise
    this.assertLuopanRecoveryReady(user)
  }

  /** List stops whose process-tree exit has not been confirmed. */
  unresolvedStops(): ReturnType<typeof readStopHolds> {
    return readStopHolds(this.config.tenantRoot).filter(row => this.backends.get(row.user)?.child === undefined)
  }

  /** Clear only the stop the operator inspected after its signal deadline settled. */
  async recoverStop(user: string, id: string, version: string, audit: () => void): Promise<void> {
    await this.awaitLuopanRecoveryReady(user)
    if (hasLuopanHold(this.config.tenantRoot, user)) throw new Error('resolve the luopan reservation first')
    endStopHold(this.config.tenantRoot, user, id, audit, version)
    this.quiescing.delete(user)
    this.stopIds.delete(user)
  }

  /** Retry a confirmed generation without inferring process exit from a PID. */
  private async recoverConfirmedStop(user: string): Promise<void> {
    const backend = this.backends.get(user)
    if (backend?.child !== undefined || backend?.starting !== undefined || this.deferredStops.has(user)) return
    let hold = readStopHolds(this.config.tenantRoot).find(row => row.user === user)
    if (hold === undefined) return
    const gate = this.exitGates.get(user)
    if (gate && (gate.generation !== backend?.generation || gate.runnerPid === undefined || gate.runnerPid !== hold.pid)) return
    if ((gate || this.stopIds.has(user)) && this.stopIds.get(user) !== hold.id) return
    const graceful = gate !== undefined && await gate.promise
    if (this.exitGates.get(user) !== gate) return
    // A failed graceful stop remains ineligible for deletion. An independent
    // Job receipt can still permit a new login after the original runner exits.
    if (!graceful && this.quiescing.has(user) && process.platform === 'win32' && platformForTests === undefined) {
      const deadline = performance.now() + 1500
      while (!hold.jobDrained && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 40))
        const updated = readStopHolds(this.config.tenantRoot).find(row => row.user === user)
        if (!updated || updated.id !== hold.id || updated.pid !== hold.pid) return
        hold = updated
      }
    }
    if (this.exitGates.get(user) !== gate || this.backends.get(user)?.child !== undefined ||
        this.backends.get(user)?.starting !== undefined || this.deferredStops.has(user)) return
    if (this.quiescing.has(user) && !graceful && !hold.jobDrained) return
    try {
      this.assertRootIdentity()
      if (hold.confirmed !== true && graceful && gate !== undefined && this.stopIds.get(user) === hold.id) {
        if (!gate.observed) confirmStopHold(this.config.tenantRoot, user, hold.id, gate.runnerPid!)
        const current = readStopHolds(this.config.tenantRoot).find(row => row.user === user)
        if (current?.id !== hold.id || current.pid !== hold.pid || (gate.observed && !current.jobDrained)) return
        hold = current
      }
      // Only a replacement gateway can take this path. Never override an
      // in-flight stop or manufacture an observer receipt after tree kill.
      const recoveredJob = !hold.confirmed && !gate && !this.stopIds.has(user) && this.validateRoot !== undefined &&
        hold.jobName !== undefined && hold.pid !== null && isPreviousJobGone(hold.jobName, hold.pid)
      if (!hold.confirmed && !recoveredJob) return
      const { id, version, jobDrained } = hold
      endStopHold(this.config.tenantRoot, user, id, () => {
        appendRecoveryAudit(this.config, { actor: 'gateway', action: 'luopan.recovery', target: user,
          summary: JSON.stringify({ stopId: id, version, treeEvidence: recoveredJob
            ? 'replacement gateway verified original runner absent and attached Windows Job empty or gone'
            : jobDrained ? 'original runner handle signalled and Windows Job empty' : 'same-generation graceful runner report and runner exit' }) })
      }, version, true)
      this.quiescing.delete(user)
      if (this.stopIds.get(user) === id) this.stopIds.delete(user)
    } catch (error) {
      console.error(`gateway: could not automatically recover confirmed stop for ${user}: ${String(error)}`)
    }
  }

  /**
   * Return this tenant's backend, starting it when needed. Concurrent callers
   * for the same tenant share one start.
   * @param user - login name.
   * @returns the ready backend.
   */
  async ensureReady(user: string): Promise<TenantBackend> {
    this.assertRootIdentity()
    if (this.stopped) throw new Error('gateway: shutting down')
    await this.recoverConfirmedStop(user)
    this.assertRootIdentity()
    if (this.stopped) throw new Error('gateway: shutting down')
    // The ready path is a launch too: a leftover home must not be handed out.
    // Deletion is checked here so an unconfirmed stop still reports that refusal.
    this.assertAccountHome(user)
    if (this.quiescing.has(user)) {
      const gate = this.exitGates.get(user)
      if (gate === undefined || !await gate.promise) throw new Error(`gateway: ${user} backend exit is not confirmed`)
      if (readStopHolds(this.config.tenantRoot).some(row => row.user === user)) throw new Error(`gateway: ${user} stop record requires verification`)
      if (this.exitGates.get(user) === gate) { this.quiescing.delete(user); this.stopIds.delete(user) }
      return this.ensureReady(user)
    }
    const existing = this.backends.get(user)
    let home: string
    try { home = this.selectedHome(user) }
    catch (error) {
      if (existing?.financeEnabled && existing.child !== undefined) {
        this.retainFinanceAccess(existing)
        throw new Error('gateway: finance access revoked')
      }
      if (existing?.child !== undefined) { this.stop(existing, 'account or finance authorization cannot be resolved'); this.flushStop(user) }
      throw error
    }
    if (existing?.ready === true && existing.child !== undefined) {
      if (existing.financeEnabled && !this.retainFinanceAccess(existing)) {
        throw new Error('gateway: finance access revoked')
      }
      if (existing.home !== home) {
        if (existing.child !== undefined) {
          revokeShareToken(user)
          for (const { client, upstream } of existing.sockets ?? []) { client.destroy(); upstream.destroy() }
          existing.sockets?.clear()
          this.stop(existing, 'finance home changed')
          this.flushStop(user)
        }
        throw new Error('gateway: account or finance access changed; retry after backend exit')
      }
      existing.lastActivity = Date.now()
      return existing
    }
    if (hasLuopanHold(this.config.tenantRoot, user)) throw new Error(`gateway: ${user} has an unconfirmed luopan delivery; operator verification required`)
    const hold = readStopHolds(this.config.tenantRoot).find(row => row.user === user)
    // A live start reserves its runner before the handshake completes. Only
    // share that exact generation's wait; a foreign or damaged hold still blocks.
    const ownsStartingHold = hold === undefined
      ? existing?.child === undefined
      : existing?.child?.pid !== undefined && hold.pid === existing.child.pid
        && hold.id === this.stopIds.get(user) && hold.state === undefined && !hold.confirmed
    if (existing?.starting !== undefined && ownsStartingHold) {
      await existing.starting
      // Recheck the current account and home ownership after the wait.
      return this.ensureReady(user)
    }
    if (hold !== undefined || existing?.starting !== undefined) throw new Error(`gateway: ${user} has an unconfirmed backend stop`)
    if (existing?.generation !== undefined && existing.child === undefined
      && (existing.financeEnabled === true || existing.home !== home)) {
      if (!await this.awaitTenantExit(user)) throw new Error('gateway: previous backend exit is unconfirmed')
      if (existing.starting !== undefined || existing.child !== undefined) return this.ensureReady(user)
      home = this.selectedHome(user)
    }
    const record = existing ?? this.createRecord(user)
    record.home = home
    this.backends.set(user, record)
    const start = this.start(record).finally(() => { delete record.starting })
    record.starting = start
    return start
  }

  /** Wait for an in-flight start to settle so deletion can then signal the child. */
  async awaitPendingStart(user: string): Promise<void> {
    const pending = this.backends.get(user)?.starting
    if (pending === undefined) return
    await pending.catch(() => undefined)
  }

  /**
   * Whether deletion may remove the home.
   * True when this supervisor never spawned the user: that is the confirmed
   * absence of a live process, not a leftover exit result.
   * True when the current spawn's runner reported `tenant-tree-exit` with
   * `ok` and `graceful`. That answer stays readable for this same generation.
   * Only the next spawn invalidates it.
   * A timeout, a force-kill, a spawn that is still running, or no proof for
   * the current generation is false, and the caller keeps the home.
   */
  async awaitTenantExit(user: string): Promise<boolean> {
    const generation = this.backends.get(user)?.generation
    if (generation === undefined) return true
    const gate = this.exitGates.get(user)
    if (gate?.generation !== generation) return false
    return gate.promise
  }

  /** How long deletion waits for the child to exit. Tests override this. */
  protected backendExitWaitMs(): number {
    return 10_000
  }

  /**
   * Stop one tenant's backend so the next request to it respawns with whatever
   * `users.yaml` and the role overlays now say. This is how an entitlement
   * change reaches somebody who is already signed in: the composition is
   * assembled once at spawn, so nothing short of a restart re-reads it.
   * @param user - login name.
   * @param reason - recorded in that tenant's own backend log.
   * @param announce - tell the tenant's open browsers this is a planned restart (close code 1012) before stopping.
   * @returns whether a running backend was actually stopped.
   */
  stopTenant(user: string, reason: string, announce = false): boolean {
    const backend = this.backends.get(user)
    if (backend?.child === undefined) return false
    this.stop(backend, reason, announce)
    return true
  }

  /** Stop finance-enabled generations whose current role no longer grants access. */
  stopRevokedFinanceAccess(): void {
    for (const backend of this.running) {
      if (backend.financeEnabled) this.retainFinanceAccess(backend)
    }
  }

  private retainFinanceAccess(backend: TenantBackend): boolean {
    try {
      if (hasFinanceAccess(this.config, this.compositionOf(backend.user))
        && this.selectedHome(backend.user) === backend.home) return true
    } catch { /* An unreadable role cannot retain access. */ }
    revokeShareToken(backend.user)
    for (const { client, upstream } of backend.sockets ?? []) {
      upstream.destroy()
      client.destroy()
    }
    backend.sockets?.clear()
    this.stopTenant(backend.user, 'finance access revoked')
    this.flushStop(backend.user)
    return false
  }

  /**
   * Tell every open browser that a restart is coming, without stopping anything.
   * The operator restarts the whole gateway right after; each browser then
   * shows "updating" and reconnects instead of reading the drop as a fault.
   * @returns how many WebSockets were told.
   */
  announceRestartAll(): number {
    let told = 0
    for (const backend of this.backends.values()) told += this.announceRestart(backend)
    return told
  }

  /**
   * Close one backend's proxied WebSockets with 1012 "Service Restart".
   * Backend bytes stop being relayed first, so the close frame cannot land
   * inside a frame the backend was still writing.
   */
  private announceRestart(backend: TenantBackend): number {
    const sockets = backend.sockets
    if (sockets === undefined) return 0
    let told = 0
    const frame = closeFrame(SERVICE_RESTART_CLOSE_CODE, 'restarting')
    for (const { client, upstream } of sockets) {
      upstream.unpipe(client)
      if (client.destroyed || !client.writable) continue
      client.end(frame)
      told += 1
    }
    sockets.clear()
    return told
  }

  /**
   * Whether a running backend composes differently from what a spawn would
   * use now — a role, feature, entitlement, or luopan recipient change saved
   * since it started. Only a restart applies such a change.
   * @param backend - a running backend.
   * @returns true when a restart would change its composition, or when its
   *   composition no longer resolves at all.
   */
  isStale(backend: TenantBackend): boolean {
    if (backend.signature === undefined) return false
    try {
      // Probe with the token the running process already has. A fresh spawn
      // mints a new one in start(); that difference is not part of the signature.
      const shareToken = currentShareToken(backend.user, userPrincipal(this.config, backend.user)) ?? ''
      const { args, env } = this.launchOf(backend, shareToken)
      if (backend.conversationModels !== undefined && backend.conversationSignature !== undefined) {
        return launchSignature(args, env, true) !== backend.conversationSignature
      }
      return launchSignature(args, env) !== backend.signature
    } catch {
      // A role that no longer resolves will refuse the next spawn; flagging
      // it is what gets an operator to look.
      return true
    }
  }

  /**
   * Reject publication when an affected live process cannot use it.
   * @param tenants - tenant accounts selected by the publication.
   * @param route - the proposed managed route, or null to inherit the default.
   * @param registryFile - registry path in registry deployments.
   */
  assertConversationModels(tenants: ReadonlySet<string>, route: ModelPolicy['routes']['conversation'], registryFile?: string): void {
    const model = route === null ? undefined : `${route.provider}/${route.model}`
    for (const user of tenants) {
      const backend = this.backends.get(user)
      if (backend?.child === undefined) continue
      if (backend.conversationDeploymentsFile !== registryFile || backend.conversationModels === undefined
        || (model !== undefined && !backend.conversationModels.has(model))) {
        throw new Error(`租户 ${user} 的运行进程尚未确认支持对话模型热切换${model === undefined ? '' : `（${model}）`}`)
      }
    }
  }

  /** Stop every backend and the reaper. Idempotent. */
  shutdown(): void {
    if (this.stopped) return
    this.assertRootIdentity()
    const reserved = new Map<string, string>()
    try {
      for (const backend of this.backends.values()) {
        if (backend.child?.pid === undefined) continue
        const existingId = this.stopIds.get(backend.user)
        if (existingId === undefined) reserved.set(backend.user, beginStopHold(this.config.tenantRoot, backend.user, backend.child.pid))
        else if (readStopHolds(this.config.tenantRoot).find(row => row.user === backend.user)?.id !== existingId) throw new Error('backend generation record is missing or changed')
      }
    } catch (error) {
      for (const [user, id] of reserved) {
        try { endStopHold(this.config.tenantRoot, user, id) }
        catch (cleanupError) { console.error(`gateway: could not release unused stop record for ${user}: ${String(cleanupError)}`) }
      }
      throw error
    }
    this.stopped = true
    clearInterval(this.reaper)
    for (const backend of this.backends.values()) this.stop(backend, 'gateway shutdown', true, reserved.get(backend.user))
    for (const user of [...this.deferredStops.keys()]) this.flushStop(user)
  }

  /** Wait for the stop watchers and their persistent records to settle. */
  async awaitShutdown(): Promise<void> {
    await Promise.all([...this.exitGates.values()].map(gate => gate.promise))
    await new Promise<void>(resolve => { setImmediate(resolve) })
  }

  /**
   * Reserve one share POST.
   * False once this generation has been asked to stop: the body must not be sent.
   */
  beginShare(user: string): boolean {
    if (this.quiescing.has(user)) return false
    this.shareHolds.set(user, (this.shareHolds.get(user) ?? 0) + 1)
    return true
  }

  /** The share POST has a status. A stop that was waiting can now signal. */
  endShare(user: string): void {
    const left = (this.shareHolds.get(user) ?? 0) - 1
    if (left <= 0) this.shareHolds.delete(user)
    else this.shareHolds.set(user, left)
    if (left <= 0) this.flushStop(user)
  }

  /** Note traffic on a backend so the reaper leaves it alone. */
  touch(backend: TenantBackend): void {
    backend.lastActivity = Date.now()
  }

  /**
   * Record backend Set-Cookie values, replacing any earlier value per name.
   * Only the harness session cookie is kept; nothing else is worth replaying.
   * @param backend - the tenant whose cookie jar to update.
   * @param values - raw Set-Cookie header values from the backend.
   */
  storeCookies(backend: TenantBackend, values: readonly string[]): void {
    for (const value of values) {
      const pair = value.split(';', 1)[0] ?? ''
      const at = pair.indexOf('=')
      if (at === -1) continue
      const name = pair.slice(0, at).trim()
      if (!name.startsWith(BACKEND_COOKIE_PREFIX)) continue
      backend.cookies.set(name, pair.slice(at + 1).trim())
    }
  }

  private createRecord(user: string): TenantBackend {
    return {
      user,
      home: join(this.config.tenantRoot, user),
      port: 0,
      cookies: new Map(),
      activeSockets: 0,
      lastActivity: Date.now(),
      ready: false,
    }
  }

  /**
   * Resolve role overlays and administrator status from current user data.
   * @param user - login name.
   * @returns role overlay paths and whether the effective role is in `admin.roles`.
   */
  private compositionOf(user: string): TenantComposition {
    const users = loadUsers(this.config.usersFile)
    const account = users.get(user)
    return {
      ...(account === undefined ? {} : { role: account.role ?? this.config.defaultRole }),
      rolePatches: resolveRolePatches(
        this.config,
        user,
        users.get(user)?.role,
        // Read per start so console-created role bases take effect after one
        // tenant restart without restarting the whole gateway.
        consoleRoleBases(loadConsoleState(this.config)),
      ),
      // One resolution shared with the admin console's own checks, so a role the
      // console treats as an administrator keeps the admin picker even without a
      // tenant permission entry.
      isAdmin: isAdminIn(this.config, users, user),
      // Read per start, like roles: a saved effort needs one tenant restart, not a gateway restart.
      reasoningEffort: effectiveReasoningEffort(this.config),
    }
  }

  private selectedHome(user: string): string {
    if (this.config.financeRoot === undefined) return join(this.config.tenantRoot, user)
    const account = loadUsers(this.config.usersFile).get(user)
    if (account === undefined) throw new Error(`gateway: account ${user} is missing`)
    const composition = this.compositionOf(user)
    if (!hasFinanceAccess(this.config, composition)) return join(this.config.tenantRoot, user)
    // The current runner and deployment registry only accept tenantRoot/user.
    // Do not bypass that validation for a private finance home.
    if (existsSync(tenantDeploymentsFile(this.config))) {
      throw new Error('gateway: finance homes are incompatible with tenant deployment registry')
    }
    return financeHome(this.config.financeRoot!, account)
  }

  private assertSelectedHome(record: TenantBackend): void {
    if (this.selectedHome(record.user) !== record.home) {
      throw new Error('gateway: account or finance access changed during startup')
    }
  }

  /**
   * The spawn arguments and environment this tenant's backend gets now.
   * Luopan recipients decide the report scope prefixes and the console may
   * have changed them since the gateway started, so they resolve per call.
   * @param record - the tenant's login name, home, and allocated port.
   * @returns child arguments and environment.
   * @throws when the tenant's role does not resolve.
   */
  private launchOf(record: Pick<TenantBackend, 'user' | 'home' | 'port'>, shareToken: string): ReturnType<typeof tenantLaunch> {
    const composition = this.compositionOf(record.user)
    const luopan = effectiveLuopan(this.config)
    const launchConfig = luopan === undefined ? this.config : { ...this.config, luopan }
    return tenantLaunch(launchConfig, record, resolveTenantManagedRoots(record.home), composition, shareToken)
  }

  private async start(record: TenantBackend): Promise<TenantBackend> {
    this.assertRootIdentity()
    // An existing home is never re-provisioned, so a failed delete or a foreign
    // generation must not start. The ready path checks this too.
    this.assertAccountHome(record.user)
    this.assertSelectedHome(record)
    // Only a first launch may inherit the approved default. Merely adding a
    // user or publishing a model never creates a home or grants any feature.
    assignNewTenantDefault(this.config, record.user, join(this.config.tenantRoot, record.user))
    await this.makeRoom(record.user)
    // Before anything below creates the home: an existing home is never re-provisioned.
    // The admin console may override the template; read per start, like roles.
    const template = effectiveTenantTemplate(this.config)
    if (template !== '' && provisionTenantHome(template, record.home)) {
      console.log(`gateway: provisioned ${record.home} from ${template}`)
    }
    syncModelCredentials(this.config, record.home)
    const { workspacesRoot, scratchRoot, retiredRoot } = resolveTenantManagedRoots(record.home)
    ensureTenantProfile(record.home)
    for (const root of [workspacesRoot, scratchRoot, retiredRoot]) mkdirSync(root, { recursive: true })
    // The home directory exists now, so a legacy home can take the current generation.
    this.assertAccountHome(record.user)
    if (record.home !== join(this.config.tenantRoot, record.user)) {
      mkdirSync(join(this.config.financeRoot!, 'temp', basename(dirname(record.home)), record.user), { recursive: true })
    } else if (this.config.tempRoot !== '') mkdirSync(join(this.config.tempRoot, record.user), { recursive: true })
    record.port = await this.allocatePort(record.user)
    this.assertRootIdentity()
    if (this.stopped || isDeleting(record.user)) {
      throw new Error(this.stopped ? 'gateway: shutting down' : `gateway: refusing to start ${record.user}: account deletion in progress`)
    }
    this.assertAccountHome(record.user)
    this.assertSelectedHome(record)
    const { config } = this
    const log = createWriteStream(join(record.home, 'gateway-backend.log'), { flags: 'a' })
    // Keep stream errors handled while output remains attached through child close.
    log.on('error', () => undefined)
    log.write(`\n=== ${new Date().toISOString()} spawn on port ${String(record.port)} ===\n`)
    let launch: ReturnType<Supervisor['launchOf']>
    try {
      // New token per launch. The previous grant for this name stops working.
      const shareToken = issueShareToken(record.user, userPrincipal(this.config, record.user))
      launch = this.launchOf(record, shareToken)
      if ((launch.env.DSH_FINANCE_ENABLED === '1') !== (record.home !== join(config.tenantRoot, record.user))) {
        throw new Error('gateway: finance authorization changed during startup')
      }
    } catch (error) {
      // Fail loud in the tenant's own log as well as to the caller: a role
      // typo must never read as a silent downgrade to some other entitlement.
      log.write(`=== ${error instanceof Error ? error.message : String(error)} ===\n`)
      log.end()
      throw error
    }
    const { args, env } = launch
    record.signature = launchSignature(args, env)
    record.financeEnabled = env.DSH_FINANCE_ENABLED === '1'
    record.usageProjection = env.DSH_CONVERSATION_USAGE_STATE_FILE ?? null
    delete record.conversationModels
    record.conversationDeploymentsFile = env.DSH_CONVERSATION_DEPLOYMENTS_FILE
    delete record.conversationSignature
    if (env.DSH_CONVERSATION_DEPLOYMENTS_FILE !== undefined) {
      try { record.conversationSignature = launchSignature(args, env, true) }
      catch (error: unknown) { log.write(`=== cannot fingerprint startup model policy: ${String(error)} ===\n`) }
    }
    const childEnv: NodeJS.ProcessEnv = { ...env }
    delete childEnv.DSH_RUNNER_PLATFORM
    delete childEnv.DSH_RUNNER_STOP_WAIT_MS
    if (platformForTests !== undefined) childEnv.DSH_RUNNER_PLATFORM = platformForTests
    if (runnerStopWaitForTests !== undefined) childEnv.DSH_RUNNER_STOP_WAIT_MS = String(runnerStopWaitForTests)
    const generationId = beginStopHold(this.config.tenantRoot, record.user, 0)
    this.stopIds.set(record.user, generationId)
    for (const key of Object.keys(childEnv)) {
      if (key.toUpperCase() === 'DSH_GATEWAY_TENANT_GENERATION') delete childEnv[key]
    }
    if (supervisorPlatform() === 'win32') childEnv.DSH_GATEWAY_TENANT_GENERATION = generationId
    const jobArgs = process.platform === 'win32' && platformForTests === undefined
      ? ['--managed-job', canonicalTenantRoot(config.tenantRoot), record.user] : []
    const child = spawn(config.nodeExecutable, [join(GATEWAY_DIR, 'dist', 'tenant-runner.js'), ...jobArgs, config.nodeExecutable, ...args], {
      cwd: launch.cwd ?? config.repoRoot,
      env: childEnv,
      // A Gateway crash closes IPC. The runner and observer must survive
      // libuv's own kill-on-close group to drain and record the tenant Job.
      detached: jobArgs.length !== 0,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    })
    if (jobArgs.length !== 0) this.observedRunners.add(child)
    this.nextGeneration(record)
    this.exitGates.delete(record.user)
    record.child = child
    record.log = log
    record.ready = false
    record.cookies.clear()
    let logCloseTimer: NodeJS.Timeout | undefined
    let logFinished = false
    const finishLog = (): void => {
      if (logFinished) return
      logFinished = true
      clearTimeout(logCloseTimer)
      if (record.log === log) delete record.log
      log.end()
    }
    const onStderr = (chunk: Buffer): void => { if (!log.writableEnded && !log.destroyed) log.write(chunk) }
    const onStdout = (chunk: Buffer): void => { if (!log.writableEnded && !log.destroyed) log.write(chunk) }
    child.stderr?.on('data', onStderr)
    // The readiness parser removes its own stdout listener once the ready line
    // arrives, so without this the child's stdout is dropped for the rest of its
    // life. Keep the full transcript in the tenant's log.
    child.stdout?.on('data', onStdout)
    child.once('close', () => {
      finishLog()
      child.stderr?.off('data', onStderr)
      child.stdout?.off('data', onStdout)
    })
    child.once('exit', (code, signal) => {
      if (!log.writableEnded && !log.destroyed) log.write(`=== exit code=${String(code)} signal=${String(signal)} ===\n`)
      logCloseTimer = setTimeout(finishLog, LOG_CLOSE_GRACE_MS)
      logCloseTimer.unref()
      // A stop() that already replaced the record must not be undone here.
      if (record.child !== child) return
      if (child.pid === undefined) {
        try { endStopHold(this.config.tenantRoot, record.user, generationId); this.stopIds.delete(record.user) }
        catch (error) { console.error(`gateway: could not release unspawned backend record: ${String(error)}`) }
      } else {
        this.quiescing.add(record.user)
      }
      console.error(`gateway: backend for ${record.user} exited unexpectedly (code ${String(code)}); tree verification required`)
      delete record.child
      record.ready = false
      record.cookies.clear()
    })
    if (child.pid !== undefined) {
      try { updateStopPid(this.config.tenantRoot, record.user, generationId, child.pid) }
      catch (error) { this.stop(record, 'cannot persist runner identity', false, generationId); throw error }
    }
    try {
      const url = await this.awaitReadyUrl(record, child, log)
      const cookies = await handshake(record.port, url.pathname + url.search)
      this.assertRootIdentity()
      this.assertAccountHome(record.user)
      this.assertSelectedHome(record)
      if (record.child !== child || (record.financeEnabled && !this.retainFinanceAccess(record))) {
        throw new Error('gateway: backend stopped during handshake')
      }
      this.storeCookies(record, cookies)
      record.ready = true
      record.lastActivity = Date.now()
      this.quiescing.delete(record.user)
      console.log(`gateway: backend for ${record.user} ready on 127.0.0.1:${String(record.port)}`)
      return record
    } catch (error) {
      this.stop(record, 'startup failed')
      throw error
    }
  }

  /** Resolve the readiness URL from the child's stdout, or reject on exit or timeout. */
  private awaitReadyUrl(record: TenantBackend, child: ChildProcess, log: WriteStream): Promise<URL> {
    return new Promise<URL>((settle, fail) => {
      let buffered = ''
      let done = false
      const finish = (action: () => void): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        child.stdout?.off('data', onData)
        child.off('exit', onExit)
        child.off('error', onError)
        action()
      }
      const onData = (chunk: Buffer): void => {
        log.write(chunk)
        buffered += chunk.toString('utf8')
        const match = READY_LINE.exec(buffered)
        if (match !== null) {
          const catalog = CONVERSATION_MODELS_LINE.exec(buffered.slice(0, match.index))?.[1]
          if (catalog !== undefined) {
            try {
              const models: unknown = JSON.parse(catalog)
              if (Array.isArray(models) && models.every(isConversationModel)) record.conversationModels = new Set(models)
            } catch (error: unknown) {
              log.write(`=== invalid conversation model capability: ${String(error)} ===\n`)
            }
          }
        }
        const raw = match?.[1]
        if (raw === undefined) {
          // Retain only what a readiness line split across chunks could need.
          if (buffered.length > 8192) buffered = buffered.slice(-4096)
          return
        }
        finish(() => {
          try {
            settle(new URL(raw))
          } catch {
            fail(new Error(`gateway: backend for ${record.user} printed an unparsable URL ${JSON.stringify(raw)}`))
          }
        })
      }
      const onExit = (code: number | null): void => {
        finish(() => {
          fail(new Error(`gateway: backend for ${record.user} exited with code ${String(code)} before becoming ready; see ${join(record.home, 'gateway-backend.log')}`))
        })
      }
      const onError = (error: Error): void => { finish(() => { fail(error) }) }
      const timer = setTimeout(() => {
        finish(() => {
          fail(new Error(`gateway: backend for ${record.user} was not ready within ${String(this.config.startupTimeoutMs / 1000)}s; see ${join(record.home, 'gateway-backend.log')}`))
        })
      }, this.config.startupTimeoutMs)
      timer.unref()
      child.stdout?.on('data', onData)
      child.once('exit', onExit)
      child.once('error', onError)
    })
  }

  /** Pick this tenant's loopback port: their stable preference when free, else the next free one. */
  private async allocatePort(user: string): Promise<number> {
    const assigned = this.ports.get(user)
    if (assigned !== undefined && await portFree(assigned)) return assigned
    const { basePort, portSpan } = this.config
    const taken = new Set([...this.ports.entries()]
      .filter(([name]) => name !== user && this.backends.get(name)?.child !== undefined)
      .map(([, port]) => port))
    const start = preferredOffset(user, portSpan)
    for (let step = 0; step < portSpan; step += 1) {
      const candidate = basePort + (start + step) % portSpan
      if (taken.has(candidate)) continue
      if (!await portFree(candidate)) continue
      // Another concurrent start may reserve this port while the bind probe yields.
      if ([...this.ports].some(([name, port]) => name !== user && port === candidate
        && (this.backends.get(name)?.child !== undefined || this.backends.get(name)?.starting !== undefined))) continue
      this.ports.set(user, candidate)
      return candidate
    }
    throw new Error(`gateway: no free backend port in ${String(basePort)}..${String(basePort + portSpan - 1)}`)
  }

  /** Free a slot for a new backend, evicting the least recently used idle one. */
  private async makeRoom(user: string): Promise<void> {
    for (;;) {
      this.assertRootIdentity()
      if (this.stopped) throw new Error('gateway: shutting down')
      for (const hold of readStopHolds(this.config.tenantRoot)) {
        if (hold.user !== user && (hold.confirmed || hold.jobName)) await this.recoverConfirmedStop(hold.user)
      }
      this.assertRootIdentity()
      if (this.stopped) throw new Error('gateway: shutting down')
      const held = luopanHoldUsers(this.config.tenantRoot)
      const others = [...this.backends.values()].filter(backend => backend.user !== user
        && (backend.child !== undefined || backend.starting !== undefined))
      const occupied = new Set([...others.map(backend => backend.user), ...held, ...this.quiescing, ...readStopHolds(this.config.tenantRoot).map(row => row.user)].filter(name => name !== user))
      if (occupied.size < this.config.maxActiveBackends) return
      const idle = others
        .filter(backend => !held.has(backend.user) && backend.activeSockets === 0 && backend.child !== undefined && backend.ready)
        .sort((left, right) => left.lastActivity - right.lastActivity)[0]
      if (idle === undefined) throw new BackendsBusyError(this.config.maxActiveBackends)
      this.stop(idle, 'evicted to free a slot for another session')
      const gate = this.exitGates.get(idle.user)
      if (this.quiescing.has(idle.user) && (gate === undefined || !await gate.promise)) throw new BackendsBusyError(this.config.maxActiveBackends)
      if (readStopHolds(this.config.tenantRoot).some(row => row.user === idle.user)) throw new BackendsBusyError(this.config.maxActiveBackends)
      if (gate !== undefined && this.exitGates.get(idle.user) === gate) { this.quiescing.delete(idle.user); this.stopIds.delete(idle.user) }
    }
  }

  private reapIdle(): void {
    this.assertRootIdentity()
    if (this.config.financeRoot !== undefined) this.stopRevokedFinanceAccess()
    const { idleTimeoutMs } = this.config
    if (idleTimeoutMs === 0) return
    const deadline = Date.now() - idleTimeoutMs
    for (const backend of this.running) {
      if (!backend.ready || backend.starting !== undefined || backend.activeSockets > 0 || hasLuopanHold(this.config.tenantRoot, backend.user) || backend.lastActivity > deadline) continue
      this.stop(backend, `idle for ${String(idleTimeoutMs / 60_000)} minutes`)
    }
  }

  /**
   * Refuse a launch whose home is pending deletion or belongs to another generation.
   * A running child that fails the check is signaled; deletion waits for the exit.
   */
  private assertAccountHome(user: string): void {
    if (isDeleting(user)) throw new Error(`gateway: refusing to start ${user}: account deletion in progress`)
    let account: GatewayUser | undefined
    try {
      account = loadUsers(this.config.usersFile).get(user)
    } catch {
      throw new Error(`gateway: refusing to start ${user}: account table is unreadable`)
    }
    try {
      const principal = account?.sessionPrincipalId
      const active = this.backends.get(user)
      if (active?.child && active.usageProjection !== undefined
        && (!account || active.usageProjection !== (usageProjectionFile(this.config, account) ?? null))) {
        revokeShareToken(user)
        for (const { client, upstream } of active.sockets ?? []) { client.destroy(); upstream.destroy() }
        active.sockets?.clear()
        throw new Error('gateway: account identity changed during session')
      }
      const root = realpathSync(this.config.tenantRoot)
      const home = join(root, user)
      let stat: ReturnType<typeof lstatSync> | undefined
      try { stat = lstatSync(home) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (stat !== undefined) {
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`gateway: refusing linked or non-directory tenant home for ${user}`)
        const parent = dirname(realpathSync(home))
        const same = process.platform === 'win32' ? parent.toLowerCase() === root.toLowerCase() : parent === root
        if (!same) throw new Error(`gateway: refusing tenant home outside root for ${user}`)
      }
      assertTenantHomeClaim(this.config.tenantRoot, user, principal)
    } catch (error) {
      const existing = this.backends.get(user)
      if (existing?.child !== undefined) this.stop(existing, 'home is not owned by the current account')
      throw error
    }
  }

  private stop(backend: TenantBackend, reason: string, announce = false, reserved?: string): void {
    this.assertRootIdentity()
    if (announce) this.announceRestart(backend)
    const child = backend.child
    const stopId = child?.pid === undefined ? undefined : (reserved ?? this.stopIds.get(backend.user) ?? beginStopHold(this.config.tenantRoot, backend.user, child.pid))
    if (stopId !== undefined && readStopHolds(this.config.tenantRoot).find(row => row.user === backend.user)?.id !== stopId) throw new Error('backend generation record is missing or changed')
    delete backend.child
    backend.ready = false
    backend.cookies.clear()
    backend.activeSockets = 0
    if (child === undefined) return
    console.log(`gateway: stopping backend for ${backend.user} (${reason})`)
    backend.log?.write(`=== stopped by gateway: ${reason} ===\n`)
    delete backend.log
    const generation = backend.generation ?? this.nextGeneration(backend)
    if (child.pid === undefined) {
      const unspawned = this.stopIds.get(backend.user)
      if (unspawned !== undefined) {
        try { endStopHold(this.config.tenantRoot, backend.user, unspawned); this.stopIds.delete(backend.user) }
        catch (error) { console.error(`gateway: could not release unspawned backend record: ${String(error)}`) }
      }
      this.noteExit(backend.user, generation, true)
      return
    }
    // An in-flight share must get its status before draining starts. Signaling
    // now would drop the socket and turn a commit the backend already accepted
    // into recipient_unavailable.
    const signal = (): void => {
      this.deferredStops.delete(backend.user)
      this.armExit(backend.user, generation, child)
      const exit = this.exitGates.get(backend.user)
      if (exit?.generation === generation) void exit.promise.then(confirmed => {
        if (confirmed && this.exitGates.get(backend.user) === exit && stopId !== undefined) {
          try {
            this.assertRootIdentity()
            if (exit.observed) {
              const receipt = readStopHolds(this.config.tenantRoot).find(row => row.user === backend.user)
              if (!receipt?.jobDrained || receipt.id !== stopId || receipt.pid !== child.pid) throw new Error('missing matching Job receipt')
              endStopHold(this.config.tenantRoot, backend.user, stopId, undefined, receipt.version, true)
            } else {
              const version = confirmStopHold(this.config.tenantRoot, backend.user, stopId, child.pid!)
              endStopHold(this.config.tenantRoot, backend.user, stopId, undefined, version)
            }
          }
          catch (error) { console.error(`gateway: could not confirm stopped backend ${backend.user}: ${String(error)}`); return }
          this.quiescing.delete(backend.user); this.stopIds.delete(backend.user)
        }
      })
      // Windows has no process group. Ask the runner to drain dsh first.
      // SIGTERM is not an exit; armExit waits for one.
      try {
        if (supervisorPlatform() === 'win32') child.send({ type: 'tenant-stop', id: randomUUID() })
        else child.kill('SIGTERM')
      } catch {
        // The exit watcher still settles, on the event or on the timeout.
      }
    }
    this.quiescing.add(backend.user)
    this.stopIds.set(backend.user, stopId!)
    if ((this.shareHolds.get(backend.user) ?? 0) === 0) signal()
    else this.deferredStops.set(backend.user, signal)
  }

  /** Run a deferred process signal once. A second call is a no-op. */
  private flushStop(user: string): void {
    const signal = this.deferredStops.get(user)
    if (signal === undefined) return
    this.deferredStops.delete(user)
    signal()
  }

  /** One spawn. Stop and delete share this number; the next spawn gets the next one. */
  private nextGeneration(backend: TenantBackend): number {
    const generation = (backend.generation ?? 0) + 1
    backend.generation = generation
    return generation
  }

  /** Remember an exit that has already happened. A later real exit of this same spawn must not be overwritten. */
  private noteExit(user: string, generation: number, exited: boolean): void {
    if (this.exitGates.get(user)?.generation === generation) return
    this.exitGates.set(user, { generation, promise: Promise.resolve(exited) })
  }

  /**
   * Resolve when this spawn's runner reports that the dsh tree has exited.
   * The wrapper's own exit is not that report: a runner can die while dsh is still alive.
   * A gate left by an older spawn is not reused.
   */
  private armExit(user: string, generation: number, child: ChildProcess): void {
    if (this.exitGates.get(user)?.generation === generation) return
    const timeoutMs = this.backendExitWaitMs()
    const observed = this.observedRunners.has(child)
    this.exitGates.set(user, { generation, runnerPid: child.pid, observed, promise: new Promise(resolve => {
      let settled = false
      let proved = false
      let failedProof = false
      let failedSettle: NodeJS.Timeout | undefined
      // The observer inherits stderr until its receipt is committed and the
      // per-tenant lock is released. Close orders the read, never proves exit.
      let streamsClosed = !observed
      let exitObserved = child.exitCode != null || child.signalCode != null
      let ipcDisconnected = false
      const finish = (exited: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(failedSettle)
        // A numeric PID can be reused before Node observes exit. Preserve the
        // stop hold instead of signalling an identity we no longer control.
        resolve(exited)
      }
      const finishIfComplete = (): void => {
        if (exitObserved && proved) {
          if (streamsClosed) finish(true)
        } else if (exitObserved && (failedProof || ipcDisconnected) && streamsClosed) {
          // A force-kill report is not a graceful proof. Still wait until this
          // runner has exited and, on Windows, the observer has released stdio
          // so Job drain can finish before callers treat the stop as settled.
          finish(false)
        }
      }
      const timer = setTimeout(() => { finish(false) }, timeoutMs)
      timer.unref()
      child.on('message', (message: unknown) => {
        const proof = acceptedTreeExit(message, process.platform === 'win32' && platformForTests === undefined)
        if (proof === undefined) return
        if (!proof.ok || !proof.graceful) {
          failedProof = true
          finishIfComplete()
          // The runner reports a failed tree exit, then exits within 200ms.
          // Keep a short drain window, but do not sit on the full stop timeout
          // when a fake or stuck runner never emits exit.
          if (!settled) {
            failedSettle = setTimeout(() => { finish(false) }, Math.min(timeoutMs, 1_000))
            failedSettle.unref()
          }
          return
        }
        proved = true
        finishIfComplete()
      })
      child.once('exit', () => {
        exitObserved = true
        finishIfComplete()
      })
      if (observed) child.once('close', () => {
        streamsClosed = true
        finishIfComplete()
      })
      child.once('disconnect', () => {
        // Node emits disconnect after its receive queue has drained. It can
        // precede exit, so retain it as state and wait for the process event
        // when no proof has arrived. A proof plus exit is already sufficient.
        ipcDisconnected = true
        finishIfComplete()
      })
      finishIfComplete()
    }) })
  }
}

/** The runner sends this only after dsh has exited. Home deletion needs both flags. */
function acceptedTreeExit(message: unknown, requireJob: boolean): { readonly ok: boolean, readonly graceful: boolean } | undefined {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    console.warn('gateway: ignored tenant ipc')
    return undefined
  }
  const row = message as Record<string, unknown>
  const codeOk = row.code === null || (typeof row.code === 'number' && Number.isInteger(row.code))
  const jobProof = row.scope === 'win32-job-v1' && Object.keys(row).length === 5
  if (row.type !== 'tenant-tree-exit' || (!jobProof && (requireJob || Object.keys(row).length !== 4))
    || typeof row.ok !== 'boolean' || typeof row.graceful !== 'boolean' || !codeOk) {
    console.warn('gateway: ignored tenant ipc')
    return undefined
  }
  return { ok: row.ok, graceful: row.graceful }
}
