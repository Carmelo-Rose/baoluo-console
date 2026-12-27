/**
 * Gateway deployment configuration: load gateway.config.yaml, validate every
 * field, and resolve it into absolute paths and milliseconds so nothing
 * downstream has to re-interpret raw YAML.
 */

import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { isSessionPrincipalId, isValidRole, isValidUsername, loadUsers } from './users.ts'
import { windowsDriveDirectory } from './video-remake-jalen.ts'

/** Absolute path of the `gateway/` directory holding this source tree. */
export const GATEWAY_DIR = resolve(fileURLToPath(import.meta.url), '../..')

/** Absolute path of the repository the gateway ships inside. */
export const REPO_ROOT = GATEWAY_DIR

/**
 * Deployment data root from `DSH_GATEWAY_DATA`, or '' when unset. When set,
 * everything the deployment owns lives under it instead of beside the source:
 * `config/` (gateway.config.yaml, users.yaml, .secret), `state/` (console
 * state, audit log), `tenants/` (default tenant root) and `tmp/<user>/`.
 */
export const DATA_DIR = process.env.DSH_GATEWAY_DATA ? resolve(process.env.DSH_GATEWAY_DATA) : ''

const defaultConfigDir = DATA_DIR === '' ? GATEWAY_DIR : resolve(DATA_DIR, 'config')
const stateDir = DATA_DIR === '' ? GATEWAY_DIR : resolve(DATA_DIR, 'state')

/** One tenant receiving a lane's reports. */
export interface LuopanRecipientConfig {
  /** Login name of the receiving tenant. */
  user: string
  /** Workspace (id or registered path) the daily report Session is restored into; '' leaves the choice to the host plugin. */
  workspace: string
}

/** One luopan delivery lane: the only recipient mapping a collector may select. */
export interface LuopanLaneConfig {
  /** Tenants receiving this lane's reports, each into its own daily Session; delivered in order. */
  recipients: readonly LuopanRecipientConfig[]
  /** compass.db scope prefixes this lane covers; injected into every forwarded delivery. */
  scopePrefixes: readonly string[]
}

/** Collector-facing luopan delivery settings. Absent entirely = endpoint disabled. */
export interface LuopanConfig {
  /** Absolute path of the shared internal token file; '' disables the endpoint. */
  tokenFile: string
  /** Collector database; must match the tenant report plugin database. */
  dbPath?: string
  /** Lane name → recipient and scope. A collector can never name a user directly. */
  lanes: Readonly<Record<string, LuopanLaneConfig>>
}

/** Daily Session target and published material paths for newly accepted requests. */
export interface VideoRemakeJalenConfig {
  operator: string
  operatorPrincipal: string
  workspaceId: string
  workDir: string
  workClientDir: string
  deliveryClientDir: string
}

/** Optional manual video remake intake and delivery for selected accounts and roles. */
export interface VideoRemakeConfig {
  submitters: readonly string[]
  submitterRoles: readonly string[]
  operators: readonly string[]
  stateDir: string
  deliveryDir: string
  notificationTokenFile: string
  deliveryTokenFile?: string
  deliveryOperator?: string
  maxSourceBytes: number
  maxImageBytes: number
  maxJobBytes: number
  jalen?: VideoRemakeJalenConfig
}

/** The public instance runs independently. An empty cohort enables management only. */
export interface UnifiedStorageConfig {
  enabled: boolean
  /** Restrict shared storage to the public product-pipeline preview namespace. */
  previewOnly?: boolean
  url: string
  tokenFile: string
  root: string
  environment: string
  tenantPatch: string
  tenantPrincipals: readonly string[]
}

/** Fully resolved deployment settings. */
export interface GatewayConfig {
  unifiedStorage?: UnifiedStorageConfig
  /** Shared invoice ledger directory. Absent keeps finance access disabled. */
  financeRoot?: string
  /** Base role of the built-in finance role, when supplied by the gateway. */
  financeRoleBase?: string
  /** Disabled when absent. */
  videoRemake?: VideoRemakeConfig
  /** Bind address of the public listener. */
  listenHost: string
  /** Bind port of the public listener. */
  listenPort: number
  /** Directory holding one DSH_HOME per user. */
  tenantRoot: string
  /**
   * Directory copied into a tenant's DSH_HOME the first time their backend
   * starts; '' starts every new tenant empty. `records` in its
   * `.credentials.yaml` are dropped on copy (see tenant-template.ts).
   */
  tenantTemplate: string
  /** Parent of each tenant's TEMP directory; '' leaves the inherited TEMP alone. */
  tempRoot: string
  /** Lowest backend port the supervisor may hand out. */
  basePort: number
  /** How many consecutive ports above `basePort` may be probed. */
  portSpan: number
  /** Deadline for a backend's readiness line, in milliseconds. */
  startupTimeoutMs: number
  /** Idle reaping threshold in milliseconds; 0 disables reaping. */
  idleTimeoutMs: number
  /** Cap on simultaneously running backends. */
  maxActiveBackends: number
  /** Working directory (and module anchor) for every spawned backend. */
  repoRoot: string
  /** Product template directory used by management statistics; omitted selects the installed package. */
  productTemplatesDir?: string
  /** Installed DSH CLI JavaScript entry, launched with plain Node. */
  dshCli?: string
  /** Baoluo-owned policy directory, independent of the DSH installation. */
  policyRoot?: string
  /** Installed base and web composition files used to validate feature rows. */
  baseCompositionFiles?: string[]
  /** Authenticated management listener. Always bound to 127.0.0.1. */
  internalAdmin?: { port: number; credentialFile: string; consoleUrl: string; publicUrl: string }
  /** Node binary used to spawn backends. */
  nodeExecutable: string
  /** Absolute `--patch` overlay paths, in application order. */
  patches: string[]
  /** Absolute `--patch` overlay paths per role, appended after {@link patches}. */
  rolePatches: Record<string, string[]>
  /** Role assumed for a user row without an explicit `role`. */
  defaultRole: string
  /** Business roles offered administrative tenant features and the Console link. Console authenticates independently. */
  adminRoles: readonly string[]
  /** Gateway login-cookie lifetime in milliseconds. */
  sessionMaxAgeMs: number
  /** How long an unused one-time login link stays valid, in milliseconds. */
  loginLinkTtlMs: number
  /** Absolute path of the outstanding login-link table (token hashes only). */
  loginLinksFile: string
  /** Absolute path of the user table. */
  usersFile: string
  /** Absolute path of the cookie-signing secret. */
  secretFile: string
  /**
   * Directory the admin console writes generated role overlays into. Empty
   * disables console writes entirely, which is the default: a deployment that
   * has not opted in gets a read-only console rather than a surface that can
   * silently start rewriting what tenants may do.
   */
  consoleOverlayDir: string
  /** Absolute path of the console's own state (role list, bases, drafts). */
  consoleStateFile: string
  /** Absolute path of the console-owned settings layered over this file (console-settings.ts). */
  consoleSettingsFile: string
  /** Absolute directory of Console-published documents every tenant reads (published-documents.ts). */
  publishedDir: string
  /** Absolute path of the append-only admin audit log. */
  auditFile: string
  /** Absolute path of the Console-owned triage state of tenant feedback (feedback-ledger.ts). */
  feedbackTriageFile: string
  /** Absolute path of the generated entitlement catalog the console renders from. */
  entitlementCatalogFile: string
  /** Absolute path of the per-role business feature catalog (admin-features.ts). */
  featureCatalogFile: string
  /**
   * Absolute path of the sealed management release descriptor.
   * A normal gateway process leaves this unset; {@link verifyManagementRelease}
   * requires it when checking an exported runtime. Not read from
   * gateway.config.yaml, so serving a gateway needs no new setting.
   */
  managementReleaseFile?: string
  /** Versioned tenant runtime/model assignments; absent keeps legacy launches. */
  tenantDeploymentsFile?: string
  /** Protected draft credential location for an independent model control plane. */
  modelCredentialFile?: string
  /**
   * Luopan report delivery settings. Optional: a deployment without a
   * `luopan:` section serves no `/__gw/internal/luopan-deliveries` route at
   * all, which is the right default for a gateway that has no collector.
   */
  luopan?: LuopanConfig
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function section(root: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = root[key]
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error(`gateway config: "${key}" must be a mapping`)
  return value
}

function readString(source: Record<string, unknown>, key: string, fallback: string): string {
  const value = source[key]
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new Error(`gateway config: "${key}" must be a string`)
  return value
}

function readNumber(source: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = source[key]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`gateway config: "${key}" must be a number`)
  }
  if (value < min || value > max) {
    throw new Error(`gateway config: "${key}" must be between ${String(min)} and ${String(max)}, got ${String(value)}`)
  }
  return value
}

function readStringList(source: Record<string, unknown>, key: string, fallback: string[]): string[] {
  const value = source[key]
  if (value === undefined) return fallback
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    throw new Error(`gateway config: "${key}" must be a list of strings`)
  }
  return value as string[]
}

function readStringListMap(source: Record<string, unknown>, key: string): Record<string, string[]> {
  const value = source[key]
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error(`gateway config: "${key}" must be a mapping of role name to a list of strings`)
  const map: Record<string, string[]> = {}
  for (const [role, entry] of Object.entries(value)) {
    if (!Array.isArray(entry) || entry.some(item => typeof item !== 'string')) {
      throw new Error(`gateway config: "${key}.${role}" must be a list of strings`)
    }
    map[role] = entry as string[]
  }
  return map
}

/** Whether one resolved directory contains the other, including equality. */
function containsDirectory(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
}

/** Read an explicitly configured shared ledger outside the tenant tree. */
function readFinanceRoot(parsed: Record<string, unknown>, tenantRoot: string): string | undefined {
  if (parsed.finance === undefined) return undefined
  const finance = section(parsed, 'finance')
  const root = readString(finance, 'root', '')
  if (!isAbsolute(root)) throw new Error('gateway config: finance.root must be an absolute directory path')
  const resolved = resolve(root)
  if (containsDirectory(tenantRoot, resolved) || containsDirectory(resolved, tenantRoot)) {
    throw new Error('gateway config: finance.root and tenants.root must be separate directory trees')
  }
  return resolved
}

/** Constrain both the token-bearing management endpoint and the tenant port. */
export function storageEndpoint(url: string): URL {
  if (!/^http:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?\/?$/u.test(url)) {
    throw new Error('gateway config: unifiedStorage.url must be an HTTP base URL on 127.0.0.1')
  }
  try { return new URL(url) }
  catch { throw new Error('gateway config: invalid unifiedStorage.url port') }
}

function readUnifiedStorageConfig(parsed: Record<string, unknown>, directory: string, repoRoot: string, tenantRoot: string,
  financeRoot?: string): UnifiedStorageConfig | undefined {
  const storage = section(parsed, 'unifiedStorage')
  if (storage.enabled === undefined || storage.enabled === false) return undefined
  if (storage.enabled !== true) throw new Error('gateway config: unifiedStorage.enabled must be a boolean')
  if (storage.previewOnly !== undefined && typeof storage.previewOnly !== 'boolean') {
    throw new Error('gateway config: unifiedStorage.previewOnly must be a boolean')
  }
  const previewOnly = storage.previewOnly === true
  const url = storageEndpoint(readString(storage, 'url', 'http://127.0.0.1:9487')).origin
  const environment = readString(storage, 'environment', 'production')
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/u.test(environment) || environment.endsWith('.')) {
    throw new Error('gateway config: invalid unifiedStorage.environment')
  }
  const rawRoot = readString(storage, 'root', '')
  if (!isAbsolute(rawRoot) || /^[\\/]{2}/u.test(rawRoot) || rawRoot.includes('\0')
    || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/u.test(rawRoot))) {
    throw new Error('gateway config: unifiedStorage.root must be an absolute local directory')
  }
  const root = resolve(rawRoot)
  const token = readString(storage, 'tokenFile', process.env.DSH_UNIFIED_TOKEN_FILE ?? '').trim()
  if (!token) throw new Error('gateway config: unifiedStorage.tokenFile is required')
  const tokenFile = resolve(directory, token)
  const patch = readString(storage, 'tenantPatch', '').trim()
  if (previewOnly && patch !== '@runtime') {
    throw new Error('gateway config: preview-only unified storage requires tenantPatch: @runtime')
  }
  const tenantPatch = patch === '@runtime' ? join(repoRoot, 'storage', previewOnly
    ? 'unified-storage-preview.patch.yml' : 'unified-storage-tenant.patch.yml')
    : patch ? resolve(directory, patch) : ''
  if (tenantPatch && relative(tenantPatch, tokenFile) === '') {
    throw new Error('gateway config: unifiedStorage.tenantPatch and tokenFile must be separate files')
  }
  const tenantPrincipals = readStringList(storage, 'tenantPrincipals', [])
  const validPrincipal = previewOnly ? (value: string): boolean => /^preview-[0-9a-f]{64}$/u.test(value) : isSessionPrincipalId
  if (!tenantPrincipals.every(validPrincipal) || new Set(tenantPrincipals).size !== tenantPrincipals.length) {
    throw new Error(previewOnly
      ? 'gateway config: preview-only unifiedStorage.tenantPrincipals must contain unique preview account scopes'
      : 'gateway config: unifiedStorage.tenantPrincipals must contain unique sessionPrincipalId values')
  }
  if (tenantPrincipals.length && !tenantPatch) throw new Error('gateway config: unifiedStorage.tenantPatch is required for selected tenants')
  const privateData = resolve(root, environment, 'tenants')
  if (containsDirectory(privateData, tokenFile) || (tenantPatch && containsDirectory(privateData, tenantPatch))) {
    throw new Error('gateway config: storage token and patch must be outside private tenant data')
  }
  for (const home of [tenantRoot, financeRoot]) {
    if (home && (containsDirectory(home, tokenFile) || (tenantPatch && containsDirectory(home, tenantPatch))
      || containsDirectory(home, root) || containsDirectory(root, home))) {
      throw new Error('gateway config: keep unifiedStorage data, token and patch separate from tenant and finance homes')
    }
  }
  return { enabled: true, ...(previewOnly ? { previewOnly: true } : {}), url, tokenFile, root, environment, tenantPatch, tenantPrincipals }
}

/** Preserve a console-created role if the deployment already uses the name. */
function hasStoredFinanceRole(): boolean {
  let content: string
  try { content = readFileSync(resolve(stateDir, 'console-state.yaml'), 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  const state: unknown = yaml.load(content)
  return isRecord(state) && Array.isArray(state.roles)
    && state.roles.some((role: unknown) => isRecord(role) && role.name === 'finance' && role.isProtected !== true)
}

const LANE_NAME = /^[a-z0-9-]{1,64}$/

function readLanes(source: Record<string, unknown>, key: string): Record<string, LuopanLaneConfig> {
  const value = source[key]
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error(`gateway config: "${key}" must be a mapping of lane name to its recipient`)
  const lanes: Record<string, LuopanLaneConfig> = {}
  for (const [lane, entry] of Object.entries(value)) {
    if (!LANE_NAME.test(lane)) {
      throw new Error(`gateway config: "${key}" lane name ${JSON.stringify(lane)} must match ${LANE_NAME.source}`)
    }
    if (!isRecord(entry)) throw new Error(`gateway config: "${key}.${lane}" must be a mapping`)
    lanes[lane] = {
      recipients: readRecipients(entry, `${key}.${lane}`),
      scopePrefixes: readStringList(entry, 'scopePrefixes', []),
    }
  }
  return lanes
}

/**
 * A lane names its tenants as a `recipients` list, or as one inline `user` +
 * `workspace`. Neither (or an empty list) is a lane whose recipients are set in
 * the admin console; with none there either, its deliveries are dropped.
 */
function readRecipients(entry: Record<string, unknown>, where: string): LuopanRecipientConfig[] {
  const list = entry.recipients
  const raw: unknown[] = list === undefined ? (entry.user === undefined ? [] : [entry]) : Array.isArray(list) ? list : []
  if (list !== undefined && !Array.isArray(list)) throw new Error(`gateway config: "${where}.recipients" must be a list`)
  const recipients: LuopanRecipientConfig[] = []
  for (const [index, item] of raw.entries()) {
    const at = list === undefined ? where : `${where}.recipients[${String(index)}]`
    if (!isRecord(item)) throw new Error(`gateway config: "${at}" must be a mapping`)
    const user = readString(item, 'user', '')
    if (user === '') throw new Error(`gateway config: "${at}.user" must name the recipient tenant`)
    if (recipients.some(recipient => recipient.user === user)) throw new Error(`gateway config: "${where}" names ${JSON.stringify(user)} twice`)
    recipients.push({ user, workspace: readString(item, 'workspace', '') })
  }
  return recipients
}

function readVideoRemake(parsed: Record<string, unknown>, configPath: string): VideoRemakeConfig | undefined {
  if (parsed.videoRemake === undefined) return undefined
  const raw = section(parsed, 'videoRemake')
  const submitters = readStringList(raw, 'submitters', [])
  const submitterRoles = readStringList(raw, 'submitterRoles', [])
  const operators = readStringList(raw, 'operators', [])
  if ((submitters.length === 0 && submitterRoles.length === 0) || operators.length === 0
    || [...submitters, ...operators].some(name => !isValidUsername(name))
    || submitterRoles.some(role => !isValidRole(role))) {
    throw new Error('gateway config: videoRemake requires submitter accounts or roles and explicit operator accounts')
  }
  const path = (key: string): string => {
    const value = readString(raw, key, '')
    if (value === '') throw new Error(`gateway config: videoRemake.${key} is required`)
    return resolve(configPath, value)
  }
  const stateDir = path('stateDir')
  const deliveryDir = path('deliveryDir')
  if (stateDir === deliveryDir) throw new Error('gateway config: videoRemake state and delivery directories must differ')
  const notificationTokenFile = path('notificationTokenFile')
  const deliveryTokenFile = raw.deliveryTokenFile === undefined ? undefined : path('deliveryTokenFile')
  const deliveryOperator = readString(raw, 'deliveryOperator', '')
  if ((deliveryTokenFile !== undefined && (!operators.includes(deliveryOperator) || deliveryTokenFile === notificationTokenFile))
    || (deliveryTokenFile === undefined && deliveryOperator !== '')) {
    throw new Error('gateway config: videoRemake delivery bearer needs a distinct token file and a configured operator')
  }
  let jalen: VideoRemakeJalenConfig | undefined
  if (raw.jalen !== undefined) {
    const lane = section(raw, 'jalen')
    const operator = readString(lane, 'operator', '')
    const operatorPrincipal = readString(lane, 'operatorPrincipal', '')
    const workspaceId = readString(lane, 'workspaceId', '')
    const workSetting = readString(lane, 'workDir', '')
    const workClientDir = windowsDriveDirectory(readString(lane, 'workClientDir', workSetting))
    const deliveryClientDir = windowsDriveDirectory(readString(lane, 'deliveryClientDir', deliveryDir))
    if (!operators.includes(operator) || !isSessionPrincipalId(operatorPrincipal) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(workspaceId)
      || workSetting === '' || workClientDir === undefined || workClientDir.length + 37 > 512 || deliveryClientDir === undefined) {
      throw new Error('gateway config: videoRemake.jalen requires a configured operator with account principal, workspace ID, work directory and client drive paths')
    }
    jalen = { operator, operatorPrincipal, workspaceId, workDir: resolve(configPath, workSetting), workClientDir, deliveryClientDir }
  }
  return { submitters, submitterRoles, operators, stateDir, deliveryDir, notificationTokenFile,
    ...(deliveryTokenFile === undefined ? {} : { deliveryTokenFile, deliveryOperator }),
    ...(jalen === undefined ? {} : { jalen }),
    maxSourceBytes: readNumber(raw, 'maxSourceMiB', 512, 1, 2048) * 1024 * 1024,
    maxImageBytes: readNumber(raw, 'maxImageMiB', 20, 1, 100) * 1024 * 1024,
    maxJobBytes: readNumber(raw, 'maxJobMiB', 600, 1, 4096) * 1024 * 1024,
  }
}

/**
 * Read and validate the deployment configuration.
 * @param file - config path; defaults to `gateway/gateway.config.yaml`.
 * @returns the resolved settings.
 */
export function loadGatewayConfig(file = resolve(defaultConfigDir, 'gateway.config.yaml')): GatewayConfig {
  const configDir = resolve(file, '..')
  let parsed: unknown
  try {
    parsed = yaml.load(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`gateway config: cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === undefined || parsed === null) parsed = {}
  if (!isRecord(parsed)) throw new Error(`gateway config: ${file} must contain a mapping`)

  const listen = section(parsed, 'listen')
  const tenants = section(parsed, 'tenants')
  const backends = section(parsed, 'backends')
  const harness = section(parsed, 'harness')
  const sessionSection = section(parsed, 'session')
  const admin = section(parsed, 'admin')
  const luopan = section(parsed, 'luopan')
  const internal = section(parsed, 'internalAdmin')
  const videoRemake = readVideoRemake(parsed, configDir)
  if (internal.host !== undefined && internal.host !== '127.0.0.1') throw new Error('internalAdmin.host must be 127.0.0.1')

  // Validate business role names before tenant policy composition.
  const adminRoles = readStringList(admin, 'roles', ['admin'])
  if (adminRoles.length === 0) {
    throw new Error('gateway config: "admin.roles" must list at least one business administrator role')
  }
  for (const role of adminRoles) {
    if (!isValidRole(role)) {
      throw new Error(`gateway config: "admin.roles" entry ${JSON.stringify(role)} is not a valid role name`)
    }
  }

  const configuredRepoRoot = readString(harness, 'repoRoot', '')
  const repoRoot = configuredRepoRoot === '' ? resolve(GATEWAY_DIR, 'runtime') : resolve(configuredRepoRoot)
  const tenantRoot = resolve(readString(tenants, 'root', resolve(DATA_DIR === '' ? GATEWAY_DIR : DATA_DIR, 'tenants')))
  const financeRoot = readFinanceRoot(parsed, tenantRoot)
  const unifiedStorage = readUnifiedStorageConfig(parsed, configDir, repoRoot, tenantRoot, financeRoot)
  const resolvePatch = (entry: string): string => (isAbsolute(entry) ? entry : resolve(GATEWAY_DIR, entry))
  const patches = readStringList(harness, 'patches', []).map(resolvePatch)
  const rolePatches = Object.fromEntries(
    Object.entries(readStringListMap(harness, 'rolePatches'))
      .map(([role, entries]) => [role, entries.map(resolvePatch)]),
  )
  // Keep existing finance assignments resolvable if the ledger is later disabled.
  // Existing built-in or console-created roles retain their own definition.
  const financeRoleNeeded = financeRoot !== undefined || (rolePatches.member !== undefined && rolePatches.finance === undefined
    && [...loadUsers(resolve(configDir, 'users.yaml')).values()].some(user => user.role === 'finance'))
  const financeRoleBase = financeRoleNeeded && rolePatches.member !== undefined && !adminRoles.includes('member')
    && rolePatches.finance === undefined && !hasStoredFinanceRole() ? 'member' : undefined
  if (financeRoleBase !== undefined) {
    rolePatches.finance = [resolve(GATEWAY_DIR, 'roles', 'finance.cordis.patch.yml')]
  }
  const basePort = readNumber(backends, 'basePort', 4100, 1024, 65_000)
  const portSpan = readNumber(backends, 'portSpan', 512, 1, 65_535 - basePort)
  const listenPort = readNumber(listen, 'port', 9090, 1, 65_535)
  const adminPort = readNumber(internal, 'port', 9091, 1, 65_535)
  if (unifiedStorage) {
    // A stopped publisher's port must not be reassigned to a tenant and receive a bearer.
    const port = Number(storageEndpoint(unifiedStorage.url).port || 80)
    if (port === listenPort || port === adminPort || (port >= basePort && port < basePort + portSpan)) {
      throw new Error('gateway config: unifiedStorage.url port overlaps a gateway or tenant listener')
    }
  }

  return {
    ...(financeRoot === undefined ? {} : { financeRoot }),
    ...(unifiedStorage === undefined ? {} : { unifiedStorage }),
    ...(financeRoleBase === undefined ? {} : { financeRoleBase }),
    ...(videoRemake === undefined ? {} : { videoRemake }),
    listenHost: readString(listen, 'host', '0.0.0.0'),
    listenPort,
    tenantRoot,
    tenantTemplate: readString(tenants, 'template', '') === '' ? '' : resolve(readString(tenants, 'template', '')),
    tempRoot: DATA_DIR === '' ? '' : resolve(DATA_DIR, 'tmp'),
    basePort,
    portSpan,
    startupTimeoutMs: readNumber(backends, 'startupTimeoutSeconds', 180, 5, 3600) * 1000,
    idleTimeoutMs: readNumber(backends, 'idleTimeoutMinutes', 30, 0, 10_080) * 60_000,
    maxActiveBackends: readNumber(backends, 'maxActive', 8, 1, 64),
    repoRoot,
    productTemplatesDir: resolve(readString(harness, 'productTemplatesDir',
      resolve(repoRoot, 'node_modules/@deepseek-ai/dsh-product-pipeline/templates'))),
    dshCli: resolve(repoRoot, readString(harness, 'cli', 'node_modules/@deepseek-ai/dsh/lib/bin.js')),
    policyRoot: GATEWAY_DIR,
    baseCompositionFiles: [
      resolve(repoRoot, 'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml'),
      resolve(repoRoot, 'node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml'),
    ],
    internalAdmin: {
      port: adminPort,
      credentialFile: resolve(readString(internal, 'credentialFile', resolve(configDir, '.admin-service-key'))),
      consoleUrl: readString(internal, 'consoleUrl', 'http://localhost:8090/#/baoluo/users'),
      publicUrl: readString(internal, 'publicUrl', 'http://localhost:9090'),
    },
    nodeExecutable: readString(harness, 'nodeExecutable', '') || process.execPath,
    patches,
    rolePatches,
    defaultRole: readString(harness, 'defaultRole', 'member'),
    adminRoles,
    sessionMaxAgeMs: readNumber(sessionSection, 'maxAgeHours', 168, 1, 8760) * 3_600_000,
    loginLinkTtlMs: readNumber(sessionSection, 'loginLinkHours', 72, 1, 720) * 3_600_000,
    loginLinksFile: resolve(stateDir, 'login-links.json'),
    usersFile: resolve(configDir, 'users.yaml'),
    secretFile: resolve(configDir, '.secret'),
    consoleOverlayDir: readString(admin, 'overlayDir', '') === ''
      ? ''
      : resolvePatch(readString(admin, 'overlayDir', '')),
    consoleStateFile: resolve(stateDir, 'console-state.yaml'),
    consoleSettingsFile: resolve(stateDir, 'console-settings.yaml'),
    tenantDeploymentsFile: resolve(stateDir, 'tenant-deployments.json'),
    publishedDir: resolve(stateDir, 'published'),
    auditFile: resolve(stateDir, 'audit.jsonl'),
    feedbackTriageFile: resolve(stateDir, 'feedback-triage.json'),
    entitlementCatalogFile: resolve(GATEWAY_DIR, 'catalog', 'entitlement-catalog.json'),
    featureCatalogFile: resolve(GATEWAY_DIR, 'features.yaml'),
    luopan: {
      tokenFile: readString(luopan, 'tokenFile', '') === ''
        ? ''
        : resolvePatch(readString(luopan, 'tokenFile', '')),
      dbPath: resolve(repoRoot, readString(luopan, 'dbPath', process.env.LUOPAN_DB_PATH || 'D:/hyk_sort/apps/luopan/data/compass.db')),
      lanes: readLanes(luopan, 'lanes'),
    },
  }
}
