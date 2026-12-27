/** Read, validate, and apply immutable per-tenant gateway release assignments. */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { isValidUsername } from './users.ts'

export interface TenantPatchTarget {
  readonly path: string
  readonly sha256: string
}

export interface TenantRelease {
  readonly repoRoot: string
  /** Optional immutable patch store for snapshots outside repoRoot. */
  readonly policyRoot?: string
  readonly cli: string
  readonly cliSha256: string
  /** Legacy Gateway CLI path accepted by the compatibility runner. */
  readonly sourceCli?: string
  /** Original absolute patch path → immutable release patch. */
  readonly patches: Readonly<Record<string, TenantPatchTarget>>
  /** Managed provider/model pairs verified for conversation hot switching on this release. */
  readonly conversationModels?: readonly string[]
}

export interface TenantPolicy {
  readonly file: string
  readonly sha256: string
  readonly keyFile: string
  /** Token Plan key snapshot; absent for policies published before the plan existed. */
  readonly planKeyFile?: string
  /** Managed OpenAI pool key snapshot; absent for policies that do not use it. */
  readonly openaiKeyFile?: string
}

export interface TenantAssignment {
  readonly releaseId: string
  readonly policyRevision: string
}

export interface TenantDeploymentRegistry {
  readonly version: 1
  readonly revision: number
  readonly tenantRoot: string
  readonly releases: Readonly<Record<string, TenantRelease>>
  readonly policies: Readonly<Record<string, TenantPolicy>>
  readonly assignments: Readonly<Record<string, TenantAssignment>>
  readonly defaults: { readonly newTenants: TenantAssignment | null }
}

export interface TenantLaunchInput {
  readonly deploymentsFile: string
  readonly tenantRoot: string
  readonly user: string
  readonly home: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
}

export interface TenantLaunch {
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly deployment?: { readonly releaseId: string; readonly policyRevision: string }
}

export interface TenantDeploymentsValidationOptions {
  /** Set false to validate the manifest schema without reading release/policy assets. */
  readonly validateAssets?: boolean
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const POLICY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const HASH_PATTERN = /^[a-f0-9]{64}$/u
const POLICY_PATCH_NAMES = new Set(['model-selection-policy.cordis.patch.yml', 'admin-surfaces.cordis.patch.yml'])
const ROLE_PATCH_DIRECTORIES = new Set(['roles', 'admin-overlays', 'role-overlays'])

function fail(message: string): never { throw new Error(`tenant deployments: ${message}`) }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a runtime capability names a managed provider and model. */
export function isConversationModel(value: unknown): value is string {
  return typeof value === 'string' && /^(?:qianwen|qianwen-plan|openai)\/[a-z0-9][a-z0-9._-]*$/u.test(value)
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional])
  return required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => allowed.has(key))
}

function validId(value: string): boolean { return ID_PATTERN.test(value) && value !== '.' && value !== '..' }
function validPolicyId(value: string): boolean { return POLICY_ID_PATTERN.test(value) && value !== '.' && value !== '..' }
function isRolePatchFile(path: string): boolean {
  return ROLE_PATCH_DIRECTORIES.has(basename(dirname(path)))
    && /^[a-z][a-z0-9_-]{0,31}\.cordis\.patch\.yml$/u.test(basename(path))
}

function validSha256(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) fail(`${label} must be a lowercase SHA-256 digest`)
}

function assertAbsolutePath(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || !isAbsolute(value)) {
    fail(`${label} must be an absolute path`)
  }
  if (/^[\\/]{2}[?.][\\/]/u.test(value)) fail(`${label} uses a device path`)
  if (value.split(/[\\/]+/u).some(component => component === '..')) fail(`${label} contains path traversal`)
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLocaleLowerCase('en-US') === b.toLocaleLowerCase('en-US') : a === b
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function lstatOrMissing(path: string): ReturnType<typeof lstatSync> | undefined {
  try { return lstatSync(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Reject symbolic links and Windows junctions at every component, not just the leaf. */
function assertNoReparseComponents(path: string, allowMissingLeaf = false): boolean {
  const absolute = resolve(path)
  const root = parse(absolute).root
  const parsed = { root, rest: absolute.slice(root.length) }
  let current = parsed.root
  const components = parsed.rest.split(/[\\/]+/u).filter(Boolean)
  for (let index = 0; index < components.length; index += 1) {
    current = join(current, components[index]!)
    const stat = lstatOrMissing(current)
    if (stat === undefined) {
      if (allowMissingLeaf) return false
      fail(`path component does not exist: ${current}`)
    }
    if (stat.isSymbolicLink()) fail(`reparse point is not allowed: ${current}`)
    if (index < components.length - 1 && !stat.isDirectory()) fail(`parent is not a directory: ${current}`)
  }
  return true
}

function assertSecurePath(path: unknown, label: string, kind: 'file' | 'directory', allowMissing = false): string | undefined {
  assertAbsolutePath(path, label)
  const absolute = resolve(path)
  const exists = assertNoReparseComponents(absolute, allowMissing)
  if (!exists) return undefined
  let resolved: string
  try { resolved = realpathSync.native(absolute) }
  catch (error) { fail(`${label} cannot be resolved: ${error instanceof Error ? error.message : String(error)}`) }
  if (!samePath(absolute, resolved)) fail(`${label} resolves through a reparse path`)
  const stat = lstatSync(absolute)
  if (kind === 'file' ? !stat.isFile() : !stat.isDirectory()) fail(`${label} is not a ${kind}`)
  return absolute
}

function registryPath(path: unknown, label: string, kind: 'file' | 'directory', validateAssets: boolean, allowMissing = false): string | undefined {
  if (validateAssets) return assertSecurePath(path, label, kind, allowMissing)
  assertAbsolutePath(path, label)
  return resolve(path)
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function verifyFile(path: string, digest: string, label: string): void {
  const secure = assertSecurePath(path, label, 'file')!
  if (sha256(secure) !== digest) fail(`${label} SHA-256 does not match the registry`)
}

function optionalReleasePackage(from: string, releaseId: string, name: string, subpath = ''): string | undefined {
  const lookup = createRequire(from).resolve
  try { return lookup(name + subpath) }
  catch (error) {
    // A missing export target also raises MODULE_NOT_FOUND for an installed package.
    if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND'
      && !lookup.paths(name)?.some(dir => lstatOrMissing(join(dir, name)) !== undefined)) return undefined
    fail(`release ${releaseId} ${name} cannot be resolved: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Check the installed Web provider without running release code in the Gateway.
 * @param releaseId Registry identifier for operator diagnostics.
 * @param release DSH installation selected for a Windows tenant.
 * @returns The checked bundle path, or undefined if the optional provider is absent.
 */
export function validateWindowsTenantRuntime(
  releaseId: string,
  release: Pick<TenantRelease, 'cli' | 'repoRoot'>,
): string | undefined {
  const provider = '@deepseek-ai/dsh-cua-windows'
  const web = optionalReleasePackage(release.cli, releaseId, '@deepseek-ai/dsh-web-app', '/package.json') ?? release.cli
  const entry = optionalReleasePackage(web, releaseId, provider)
  if (entry === undefined) return undefined
  const label = `release ${releaseId} ${provider}`
  if (!isWithin(release.repoRoot, entry)) fail(`${label} entry must be inside repoRoot`)
  const bundle = assertSecurePath(entry, label, 'file')!
  const marker = '/*! @dsh-capability cua-windows-gateway-deny-v2 */'
  if (!readFileSync(bundle, 'utf8').split(/\r?\n/u).includes(marker)) {
    fail(`${label} lacks the tenant generation desktop guard. Install a compatible Windows CUA bundle before launching this release.`)
  }
  return bundle
}

function assignment(value: unknown, label: string): TenantAssignment {
  if (!record(value) || !exactKeys(value, ['releaseId', 'policyRevision'])
    || typeof value.releaseId !== 'string' || !validId(value.releaseId)
    || typeof value.policyRevision !== 'string' || !validPolicyId(value.policyRevision)) {
    fail(`${label} is invalid`)
  }
  return { releaseId: value.releaseId, policyRevision: value.policyRevision }
}

/** Validate the complete v1 registry, including every referenced path and digest. */
export function validateTenantDeployments(
  value: unknown,
  options: TenantDeploymentsValidationOptions = {},
): TenantDeploymentRegistry {
  const validateAssets = options.validateAssets !== false
  if (!record(value) || !exactKeys(value, ['version', 'revision', 'tenantRoot', 'releases', 'policies', 'assignments', 'defaults'])) {
    fail('registry must contain exactly the v1 fields')
  }
  if (value.version !== 1 || !Number.isSafeInteger(value.revision) || (value.revision as number) < 1) {
    fail('registry version or revision is invalid')
  }
  const tenantRoot = registryPath(value.tenantRoot, 'tenantRoot', 'directory', validateAssets)!
  if (!record(value.releases)) fail('releases must be an object')
  if (!record(value.policies)) fail('policies must be an object')
  if (!record(value.assignments)) fail('assignments must be an object')
  if (!record(value.defaults) || !exactKeys(value.defaults, ['newTenants'])) fail('defaults must contain newTenants')

  const releases: Record<string, TenantRelease> = Object.create(null) as Record<string, TenantRelease>
  for (const [id, raw] of Object.entries(value.releases)) {
    if (!validId(id) || !record(raw) || !exactKeys(raw, ['repoRoot', 'cli', 'cliSha256', 'patches'], ['sourceCli', 'policyRoot', 'conversationModels'])) {
      fail(`release ${JSON.stringify(id)} is invalid`)
    }
    const repoRoot = registryPath(raw.repoRoot, `release ${id} repoRoot`, 'directory', validateAssets)!
    const policyRoot = raw.policyRoot === undefined ? undefined : registryPath(raw.policyRoot, `release ${id} policyRoot`, 'directory', validateAssets)!
    const cli = registryPath(raw.cli, `release ${id} cli`, 'file', validateAssets)!
    const conversationModels = raw.conversationModels
    if (conversationModels !== undefined && (!Array.isArray(conversationModels) || !conversationModels.every(isConversationModel))) {
      fail(`release ${id} has invalid conversation models`)
    }
    validSha256(raw.cliSha256, `release ${id} cliSha256`)
    if (!isWithin(repoRoot, cli)) fail(`release ${id} cli must be inside repoRoot`)
    if (validateAssets) verifyFile(cli, raw.cliSha256, `release ${id} cli`)
    let sourceCli: string | undefined
    if (raw.sourceCli !== undefined) sourceCli = registryPath(raw.sourceCli, `release ${id} sourceCli`, 'file', validateAssets)!
    if (!record(raw.patches)) fail(`release ${id} patches must be an object`)
    const patches: Record<string, TenantPatchTarget> = Object.create(null) as Record<string, TenantPatchTarget>
    const normalizedSources = new Set<string>()
    const normalizedTargets = new Set<string>()
    for (const [source, rawTarget] of Object.entries(raw.patches)) {
      const sourcePath = registryPath(source, `release ${id} patch source`, 'file', validateAssets)!
      const sourceKey = process.platform === 'win32' ? sourcePath.toLocaleLowerCase('en-US') : sourcePath
      if (normalizedSources.has(sourceKey)) fail(`release ${id} has duplicate normalized patch sources`)
      normalizedSources.add(sourceKey)
      if (!record(rawTarget) || !exactKeys(rawTarget, ['path', 'sha256'])) fail(`release ${id} patch target is invalid`)
      const target = registryPath(rawTarget.path, `release ${id} patch target`, 'file', validateAssets)!
      validSha256(rawTarget.sha256, `release ${id} patch SHA-256`)
      if (!isWithin(repoRoot, target) && (policyRoot === undefined || !isWithin(policyRoot, target))) {
        fail(`release ${id} patch target must be inside repoRoot or policyRoot`)
      }
      if (validateAssets) verifyFile(target, rawTarget.sha256, `release ${id} patch target`)
      const targetKey = pathMapKey(target)
      if (normalizedTargets.has(targetKey)) fail(`release ${id} has duplicate normalized patch targets`)
      if (normalizedSources.has(targetKey) && targetKey !== sourceKey) fail(`release ${id} patch source and target paths overlap ambiguously`)
      normalizedTargets.add(targetKey)
      patches[sourcePath] = { path: target, sha256: rawTarget.sha256 }
    }
    for (const [source, target] of Object.entries(patches)) {
      const sourceKey = pathMapKey(source)
      const targetKey = pathMapKey(target.path)
      if (normalizedSources.has(targetKey) && targetKey !== sourceKey) {
        fail(`release ${id} patch source and target paths overlap ambiguously`)
      }
    }
    releases[id] = {
      repoRoot,
      ...(policyRoot === undefined ? {} : { policyRoot }),
      cli,
      cliSha256: raw.cliSha256,
      ...(sourceCli === undefined ? {} : { sourceCli }),
      patches,
      ...(conversationModels === undefined ? {} : { conversationModels }),
    }
  }

  const policies: Record<string, TenantPolicy> = Object.create(null) as Record<string, TenantPolicy>
  for (const [revision, raw] of Object.entries(value.policies)) {
    if (!validPolicyId(revision)
      || !record(raw) || !exactKeys(raw, ['file', 'sha256', 'keyFile'], ['planKeyFile', 'openaiKeyFile'])) fail(`policy ${JSON.stringify(revision)} is invalid`)
    const file = registryPath(raw.file, `policy ${revision} file`, 'file', validateAssets)!
    validSha256(raw.sha256, `policy ${revision} SHA-256`)
    if (validateAssets) verifyFile(file, raw.sha256, `policy ${revision} file`)
    const keyFile = registryPath(raw.keyFile, `policy ${revision} keyFile`, 'file', validateAssets, true)
    const planKeyFile = raw.planKeyFile === undefined ? undefined
      : registryPath(raw.planKeyFile, `policy ${revision} planKeyFile`, 'file', validateAssets, true)
    const openaiKeyFile = raw.openaiKeyFile === undefined ? undefined
      : registryPath(raw.openaiKeyFile, `policy ${revision} openaiKeyFile`, 'file', validateAssets, true)
    policies[revision] = { file, sha256: raw.sha256, keyFile: keyFile ?? resolve(raw.keyFile as string),
      ...(planKeyFile === undefined ? {} : { planKeyFile }), ...(openaiKeyFile === undefined ? {} : { openaiKeyFile }) }
  }

  const assignments: Record<string, TenantAssignment> = Object.create(null) as Record<string, TenantAssignment>
  for (const [user, rawAssignment] of Object.entries(value.assignments)) {
    if (!isValidUsername(user)) fail(`assignment username ${JSON.stringify(user)} is invalid`)
    const resolved = assignment(rawAssignment, `assignment for ${user}`)
    if (!Object.hasOwn(releases, resolved.releaseId)) fail(`assignment for ${user} references an unknown release`)
    if (!Object.hasOwn(policies, String(resolved.policyRevision))) fail(`assignment for ${user} references an unknown policy`)
    assignments[user] = resolved
  }
  const newTenants = value.defaults.newTenants === null ? null : assignment(value.defaults.newTenants, 'defaults.newTenants')
  if (newTenants !== null && (!Object.hasOwn(releases, newTenants.releaseId)
    || !Object.hasOwn(policies, String(newTenants.policyRevision)))) fail('defaults.newTenants references an unknown release or policy')

  return {
    version: 1,
    revision: value.revision as number,
    tenantRoot,
    releases,
    policies,
    assignments,
    defaults: { newTenants },
  }
}

/** Read a registry; absence is a supported legacy mode, malformed files fail closed. */
export function readTenantDeployments(
  file: string,
  options: TenantDeploymentsValidationOptions = {},
): TenantDeploymentRegistry | undefined {
  assertAbsolutePath(file, 'registry file')
  const secure = assertSecurePath(file, 'registry file', 'file', true)
  if (secure === undefined) return undefined
  const secureFile = secure
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(secureFile, 'utf8')) }
  catch (error) { fail(`registry is not valid JSON: ${error instanceof Error ? error.message : String(error)}`) }
  return validateTenantDeployments(parsed, options)
}

/** Verify only the release and model policy selected for one tenant launch. */
export function validateTenantDeploymentAssets(
  registry: TenantDeploymentRegistry,
  releaseId: string,
  policyRevision: string,
): TenantDeploymentRegistry {
  const rawRelease = registry.releases[releaseId]
  const rawPolicy = registry.policies[policyRevision]
  if (rawRelease === undefined || rawPolicy === undefined) fail('selected release or policy is not registered')

  const repoRoot = assertSecurePath(rawRelease.repoRoot, `release ${releaseId} repoRoot`, 'directory')!
  const policyRoot = rawRelease.policyRoot === undefined
    ? undefined
    : assertSecurePath(rawRelease.policyRoot, `release ${releaseId} policyRoot`, 'directory')!
  const cli = assertSecurePath(rawRelease.cli, `release ${releaseId} cli`, 'file')!
  if (!isWithin(repoRoot, cli)) fail(`release ${releaseId} cli must be inside repoRoot`)
  verifyFile(cli, rawRelease.cliSha256, `release ${releaseId} cli`)
  const sourceCli = rawRelease.sourceCli === undefined
    ? undefined
    : assertSecurePath(rawRelease.sourceCli, `release ${releaseId} sourceCli`, 'file')!
  const patches: Record<string, TenantPatchTarget> = Object.create(null) as Record<string, TenantPatchTarget>
  for (const [source, target] of Object.entries(rawRelease.patches)) {
    const sourcePath = assertSecurePath(source, `release ${releaseId} patch source`, 'file')!
    const targetPath = assertSecurePath(target.path, `release ${releaseId} patch target`, 'file')!
    if (!isWithin(repoRoot, targetPath) && (policyRoot === undefined || !isWithin(policyRoot, targetPath))) {
      fail(`release ${releaseId} patch target must be inside repoRoot or policyRoot`)
    }
    verifyFile(targetPath, target.sha256, `release ${releaseId} patch target`)
    patches[sourcePath] = { path: targetPath, sha256: target.sha256 }
  }
  const file = assertSecurePath(rawPolicy.file, `policy ${policyRevision} file`, 'file')!
  verifyFile(file, rawPolicy.sha256, `policy ${policyRevision} file`)
  const keyFile = assertSecurePath(rawPolicy.keyFile, `policy ${policyRevision} keyFile`, 'file', true)
  const release: TenantRelease = {
    repoRoot,
    ...(policyRoot === undefined ? {} : { policyRoot }),
    cli,
    cliSha256: rawRelease.cliSha256,
    ...(sourceCli === undefined ? {} : { sourceCli }),
    patches,
    ...(rawRelease.conversationModels === undefined ? {} : { conversationModels: rawRelease.conversationModels }),
  }
  const planKeyFile = rawPolicy.planKeyFile === undefined ? undefined
    : assertSecurePath(rawPolicy.planKeyFile, `policy ${policyRevision} planKeyFile`, 'file', true) ?? resolve(rawPolicy.planKeyFile)
  const openaiKeyFile = rawPolicy.openaiKeyFile === undefined ? undefined
    : assertSecurePath(rawPolicy.openaiKeyFile, `policy ${policyRevision} openaiKeyFile`, 'file', true) ?? resolve(rawPolicy.openaiKeyFile)
  const policy: TenantPolicy = { file, sha256: rawPolicy.sha256, keyFile: keyFile ?? resolve(rawPolicy.keyFile),
    ...(planKeyFile === undefined ? {} : { planKeyFile }), ...(openaiKeyFile === undefined ? {} : { openaiKeyFile }) }
  return {
    ...registry,
    tenantRoot: assertSecurePath(registry.tenantRoot, 'tenantRoot', 'directory')!,
    releases: { ...registry.releases, [releaseId]: release },
    policies: { ...registry.policies, [policyRevision]: policy },
  }
}

function validateTenantIdentity(registry: TenantDeploymentRegistry, tenantRoot: string, user: string, home: string): void {
  const expectedRoot = assertSecurePath(tenantRoot, 'tenantRoot input', 'directory')!
  if (!samePath(registry.tenantRoot, expectedRoot)) fail('registry tenantRoot does not match the requested tenantRoot')
  if (!isValidUsername(user)) fail('user is not a valid tenant username')
  const tenantHome = assertSecurePath(home, 'tenant home', 'directory')!
  if (!samePath(dirname(tenantHome), expectedRoot) || basename(tenantHome) !== user) {
    fail('tenant home must be the named direct child of registry tenantRoot')
  }
}

function pathMapKey(path: string): string {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLocaleLowerCase('en-US') : absolute
}

/** Check that a release accepts the gateway CLI used to start tenants.
 * @param release - The selected release.
 * @param inputCli - The gateway startup CLI path.
 */
export function validateTenantGatewayCli(release: TenantRelease, inputCli: string): void {
  const sourceCli = assertSecurePath(inputCli, 'source CLI', 'file')!
  if (release.sourceCli !== undefined && !samePath(sourceCli, release.sourceCli)) {
    fail('source CLI does not match the release mapping')
  }
  if (release.sourceCli === undefined && !samePath(sourceCli, release.cli)) {
    fail('legacy CLI mapping requires sourceCli in the release registry')
  }
}

function patchArgs(args: readonly string[], release: TenantRelease): string[] {
  if (args.length === 0) fail('launch arguments do not contain a CLI path')
  validateTenantGatewayCli(release, args[0]!)
  const mapped = args.slice()
  mapped[0] = release.cli
  const mappings = new Map(Object.entries(release.patches).map(([source, target]) => [pathMapKey(source), target.path]))
  const usedMappings = new Set<string>()
  for (let index = 1; index < mapped.length; index += 1) {
    const arg = mapped[index]!
    let patchIndex = index + 1
    let sourcePath: string | undefined
    if (arg === '--patch') {
      sourcePath = mapped[patchIndex]
      if (sourcePath === undefined) fail('launch arguments contain an incomplete --patch option')
    }
    else if (arg.startsWith('--patch=')) { sourcePath = arg.slice('--patch='.length); patchIndex = index }
    if (sourcePath === undefined) continue
    const source = assertSecurePath(sourcePath, 'launch patch', 'file')!
    const target = mappings.get(pathMapKey(source))
    if (target !== undefined) {
      usedMappings.add(pathMapKey(source))
      if (patchIndex === index) mapped[index] = `--patch=${target}`
      else mapped[patchIndex] = target
      if (patchIndex > index) index = patchIndex
      continue
    }
    const policyRoot = [...mappings.keys()].filter(key => POLICY_PATCH_NAMES.has(basename(key)))
      .map(key => dirname(key)).find(root => isWithin(root, source))
    if (policyRoot !== undefined && isWithin(policyRoot, source)) {
      const relativePath = relative(policyRoot, source)
      const firstDirectory = relativePath.split(sep)[0] ?? ''
      const rolePatch = ROLE_PATCH_DIRECTORIES.has(firstDirectory)
        && /^[a-z][a-z0-9_-]{0,31}\.cordis\.patch\.yml$/u.test(basename(source))
      if (!rolePatch) fail(`unmapped patch inside immutable policyRoot: ${source}`)
    }
    if (patchIndex > index) index = patchIndex
  }
  const requiredMappings = [...mappings.keys()].filter(source => !isRolePatchFile(source))
  if (requiredMappings.some(source => !usedMappings.has(source))) {
    fail('launch arguments are missing one or more registered fixed patches')
  }
  return mapped
}

function validateResolvedArgs(args: readonly string[], release: TenantRelease): void {
  if (args.length === 0 || !samePath(args[0]!, release.cli)) fail('resolved launch CLI does not match the release')
  assertSecurePath(args[0], 'resolved CLI', 'file')
  const sourceKeys = new Set(Object.keys(release.patches).map(pathMapKey))
  const targetKeys = new Set(Object.values(release.patches).map(target => pathMapKey(target.path)))
  const seenTargets = new Set<string>()
  const livePatches: string[] = []
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index]!
    let patchIndex = index + 1
    let patch: string | undefined
    if (arg === '--patch') {
      patch = args[patchIndex]
      if (patch === undefined) fail('resolved launch has an incomplete --patch option')
    } else if (arg.startsWith('--patch=')) {
      patch = arg.slice('--patch='.length)
      patchIndex = index
    }
    if (patch === undefined) continue
    const secure = assertSecurePath(patch, 'resolved launch patch', 'file')!
    const key = pathMapKey(secure)
    if (sourceKeys.has(key) && !targetKeys.has(key)) fail('resolved launch still contains an original fixed patch')
    if (targetKeys.has(key)) seenTargets.add(key)
    else livePatches.push(secure)
    if (patchIndex > index) index = patchIndex
  }
  const requiredTargets = Object.entries(release.patches)
    .filter(([source]) => !isRolePatchFile(source))
    .map(([, target]) => pathMapKey(target.path))
  if (requiredTargets.some(target => !seenTargets.has(target))) {
    fail('resolved launch is missing one or more registered fixed patches')
  }
  const policyRoot = [...sourceKeys].filter(key => POLICY_PATCH_NAMES.has(basename(key)))
    .map(key => dirname(key)).find(root => livePatches.some(path => isWithin(root, path)))
  if (policyRoot !== undefined) {
    for (const patch of livePatches) {
      if (!isWithin(policyRoot, patch)) continue
      const firstDirectory = relative(policyRoot, patch).split(sep)[0] ?? ''
      const rolePatch = ROLE_PATCH_DIRECTORIES.has(firstDirectory)
        && /^[a-z][a-z0-9_-]{0,31}\.cordis\.patch\.yml$/u.test(basename(patch))
      if (!rolePatch) fail(`unmapped patch inside immutable policyRoot: ${patch}`)
    }
  }
}

function defaultTenantLaunch(input: TenantLaunchInput): TenantLaunch {
  const cli = input.args[0]
  if (process.platform === 'win32' && cli !== undefined) {
    validateWindowsTenantRuntime('default', { cli: resolve(input.cwd, cli), repoRoot: input.cwd })
  }
  return { args: input.args, env: input.env, cwd: input.cwd }
}

/** Resolve one tenant launch; unassigned users keep the exact input argv/env/cwd. */
export function resolveTenantLaunch(input: TenantLaunchInput): TenantLaunch {
  const registry = readTenantDeployments(input.deploymentsFile, { validateAssets: false })
  if (registry === undefined) return defaultTenantLaunch(input)
  validateTenantIdentity(registry, input.tenantRoot, input.user, input.home)
  const selected = registry.assignments[input.user]
  if (selected === undefined) return defaultTenantLaunch(input)
  const verified = validateTenantDeploymentAssets(registry, selected.releaseId, selected.policyRevision)
  const release = verified.releases[selected.releaseId]!
  if (process.platform === 'win32') validateWindowsTenantRuntime(selected.releaseId, release)
  const policy = verified.policies[selected.policyRevision]!
  const releaseMarker = input.env.DSH_TENANT_RELEASE_ID
  const policyMarker = input.env.DSH_MODEL_POLICY_REVISION
  if (releaseMarker !== undefined || policyMarker !== undefined) {
    if (releaseMarker !== selected.releaseId || policyMarker !== String(selected.policyRevision)
      || input.args[0] !== release.cli || !samePath(input.cwd, release.repoRoot)
      || input.env.DSH_MODEL_ROUTING_FILE !== policy.file || input.env.DSH_QIANWEN_KEY_FILE !== policy.keyFile
      || (policy.planKeyFile !== undefined && input.env.DSH_QIANWEN_PLAN_KEY_FILE !== policy.planKeyFile)
      || (policy.openaiKeyFile !== undefined && input.env.DSH_OPENAI_KEY_FILE !== policy.openaiKeyFile)
      || input.env.DSH_TENANT_DEPLOYMENTS_FILE !== resolve(input.deploymentsFile)) {
      fail('resolved launch markers do not match the assigned release and policy')
    }
    validateResolvedArgs(input.args, release)
    return { args: input.args, env: input.env, cwd: input.cwd, deployment: selected }
  }
  const env: NodeJS.ProcessEnv = {
    ...input.env,
    DSH_MODEL_ROUTING_FILE: policy.file,
    DSH_QIANWEN_KEY_FILE: policy.keyFile,
    ...(policy.planKeyFile === undefined ? {} : { DSH_QIANWEN_PLAN_KEY_FILE: policy.planKeyFile }),
    ...(policy.openaiKeyFile === undefined ? {} : { DSH_OPENAI_MANAGED_KEY: '1', DSH_OPENAI_KEY_FILE: policy.openaiKeyFile }),
    DSH_TENANT_DEPLOYMENTS_FILE: resolve(input.deploymentsFile),
    DSH_TENANT_RELEASE_ID: selected.releaseId,
    DSH_MODEL_POLICY_REVISION: String(selected.policyRevision),
  }
  return {
    args: patchArgs(input.args, release),
    env,
    cwd: release.repoRoot,
    deployment: selected,
  }
}

/** Runner helper: a registry may resolve itself as the tenant-root authority. */
export function tenantRootFromDeploymentsFile(file: string): string | undefined {
  return readTenantDeployments(file, { validateAssets: false })?.tenantRoot
}
