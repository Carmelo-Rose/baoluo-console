/**
 * Reading and writing role entitlements from the admin console.
 *
 * THE RULE THIS MODULE EXISTS TO ENFORCE: the console never edits
 * `gateway/roles/*.cordis.patch.yml`. Those files carry load-bearing comments
 * explaining why each row narrows what it narrows, and a js-yaml round-trip
 * eats every one of them. Instead the console owns one extra layer —
 * `<consoleOverlayDir>/<role>.cordis.patch.yml` — applied last. `--patch`
 * merges per row id with the last writer winning, so the generated layer
 * overrides the hand-written one while leaving it byte-for-byte untouched.
 *
 * That makes the effective entitlement a three-layer stack, which is exactly
 * why {@link resolveEntitlementSources} exists: an operator who sees a value and
 * cannot tell which layer produced it cannot tell which file to edit, and a
 * three-layer stack that never shows which layer set a value is a black box.
 *
 * The parser and all deployment catalogs belong to this project.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import yaml from 'js-yaml'
import { loadCordisYaml } from './cordis-yaml.ts'
import { assertAdmin, assertRoleDeletable } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import type { ReviewedCapabilities } from './admin-capabilities.ts'
import { featureRowPatches, loadFeatureCatalog, type FeatureCatalog, type FeatureRowPatch } from './admin-features.ts'
import type { GatewayConfig } from './config.ts'
import { isValidRole, loadUsers } from './users.ts'

/** Loader row id the entitlement policy is configured under. */
const POLICY_ROW_ID = 'entitlement-policy'

/** Cordis plugin name of the entitlement policy. */
const POLICY_PLUGIN = '@deepseek-ai/dsh-entitlement-policy'

/** One entitlement value: the vocabularies are strings today and numbers for slot counts. */
export type EntitlementValue = string | number

/** One role's entitlement configuration, in the shape the policy plugin takes. */
export interface EntitlementDraft {
  /** IANA zone the daily counters roll over in; absent leaves the composition default. */
  readonly resetTimezone?: string
  /** Permitted values per key. A key absent here is unrestricted. */
  readonly allow: Readonly<Record<string, readonly EntitlementValue[]>>
  /** Units one value of a key may spend per local day, keyed by stringified value. */
  readonly dailyLimits: Readonly<Record<string, Readonly<Record<string, number>>>>
}

/** An empty draft, used for a role the console has never written. */
export const EMPTY_DRAFT: EntitlementDraft = Object.freeze({ allow: {}, dailyLimits: {} })

/** A parsed JSON node that carries named fields, so `Object.entries` sees `unknown` values rather than `any`. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Interpret one parsed admin request body as an {@link EntitlementDraft}.
 *
 * `PUT /api/roles/<role>` receives JSON, which states no relation to this type,
 * while everything downstream assumes it: {@link validateEntitlements} iterates
 * `Object.entries(draft.allow)` and `Object.entries(draft.dailyLimits)`, so a
 * null, array, or scalar in either field throws a TypeError inside the request,
 * and a limit that is a string lands in the generated overlay quoted, where the
 * policy plugin's `===` comparison silently never matches. Only field presence
 * and value type are decided here; whether a value is one the catalog offers
 * stays with {@link validateEntitlements}, which owns the catalog.
 * @param body - the parsed JSON object of the request.
 * @returns the draft, or undefined when any field is absent or mistyped, which
 *   the route answers as a 400 naming the rejected body.
 */
export function toEntitlementDraft(body: Record<string, unknown>): EntitlementDraft | undefined {
  const { resetTimezone, allow, dailyLimits } = body
  if (resetTimezone !== undefined && typeof resetTimezone !== 'string') return undefined
  if (!isRecord(allow)) return undefined
  const draftAllow: Record<string, readonly EntitlementValue[]> = {}
  for (const [key, values] of Object.entries(allow)) {
    if (!Array.isArray(values)) return undefined
    const list: EntitlementValue[] = []
    for (const value of values) {
      if (typeof value !== 'string' && typeof value !== 'number') return undefined
      list.push(value)
    }
    draftAllow[key] = list
  }
  if (!isRecord(dailyLimits)) return undefined
  const draftLimits: Record<string, Readonly<Record<string, number>>> = {}
  for (const [key, limits] of Object.entries(dailyLimits)) {
    if (!isRecord(limits)) return undefined
    const entry: Record<string, number> = {}
    for (const [valueKey, limit] of Object.entries(limits)) {
      if (typeof limit !== 'number' || !Number.isFinite(limit)) return undefined
      entry[valueKey] = limit
    }
    draftLimits[key] = entry
  }
  return resetTimezone === undefined
    ? { allow: draftAllow, dailyLimits: draftLimits }
    : { resetTimezone, allow: draftAllow, dailyLimits: draftLimits }
}

/** One role as the console knows it. */
export interface ConsoleRole {
  /** Role name; also the `harness.rolePatches` key for a built-in role. */
  readonly name: string
  /** The role this one was copied from; absent for a built-in role. */
  readonly base?: string
  /** Built-in roles cannot be deleted, only overridden. */
  readonly isProtected: boolean
  /** What the console has written for this role, if anything. */
  readonly entitlements?: EntitlementDraft
  /** Business features the console switched on or off, by feature id (admin-features.ts). */
  readonly features?: Readonly<Record<string, boolean>>
  /**
   * Capability definitions an operator has already reviewed for this role,
   * including deliberate denials. Absent until admin-capabilities.ts records one.
   */
  readonly reviewedCapabilities?: ReviewedCapabilities
}

/** The console's own state file contents. */
export interface ConsoleState {
  /** Console-created roles and any console-written entitlements for built-in ones. */
  readonly roles: readonly ConsoleRole[]
}

/** An empty state, used before the console has ever written. */
const EMPTY_STATE: ConsoleState = Object.freeze({ roles: [] })

/** One entry of the generated entitlement catalog. */
export interface CatalogEntry {
  /** The declared entitlement key. */
  readonly key: string
  /** Stable grouping id. */
  readonly group: string
  /** Group label, English. */
  readonly groupName: string
  /** Group label, Chinese. */
  readonly groupNameZh: string
  /** Declaring feature id. */
  readonly module: string
  /** Module label, English. */
  readonly moduleName: string
  /** Module label, Chinese. */
  readonly moduleNameZh: string
  /** What this key narrows, English. */
  readonly axisName: string
  /** What this key narrows, Chinese. */
  readonly axisNameZh: string
  /** Whether values are strings or numbers. */
  readonly valueKind: 'string' | 'number'
  /** Every value the consumer offers, in display order. */
  readonly values: readonly EntitlementValue[]
}

/** The generated catalog, as the console renders it. */
export interface EntitlementCatalog {
  /** One entry per declared key. */
  readonly keys: readonly CatalogEntry[]
}

/**
 * Read the generated entitlement catalog.
 *
 * A missing catalog degrades the console to read-only rather than to a
 * free-text field: an unknown entitlement key narrows nothing at runtime and a
 * misspelled role or model name is a tenant backend that will not start, so
 * "let the operator type it" is the one option that must never exist here.
 * @param config - resolved deployment settings.
 * @returns the catalog, or undefined when it has not been generated.
 */
export function loadEntitlementCatalog(config: GatewayConfig): EntitlementCatalog | undefined {
  let content: string
  try {
    content = readFileSync(config.entitlementCatalogFile, 'utf8')
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const { keys } = parsed as { keys?: unknown }
  if (!Array.isArray(keys)) return undefined
  return { keys: keys as CatalogEntry[] }
}

const RETIRED_IMAGE2_OPTIONS: Readonly<Record<string, Readonly<Record<string, string | null>>>> = {
  'image2.model': { 'gpt-image-2': 'gpt-image-2.5', 'gpt-image-2.6-flare': 'gpt-image-2.6-sunburst' },
  'image2.referenceModel': { 'gpt-image-2': 'gpt-image-2.5', 'nano-banana-2': null },
}

/** Options shown and reviewed by administrators. Runtime validation still accepts older saved roles. */
export function activeEntitlementCatalog(catalog: EntitlementCatalog): EntitlementCatalog {
  return {
    keys: catalog.keys.map(entry => {
      const retired = RETIRED_IMAGE2_OPTIONS[entry.key]
      return retired === undefined ? entry : { ...entry, values: entry.values.filter(value => !Object.hasOwn(retired, value)) }
    }),
  }
}

/** Move saved Image2 grants to supported routes, keeping explicit replacement quotas. */
export function migrateImage2Entitlements(catalog: EntitlementCatalog, draft: EntitlementDraft): EntitlementDraft {
  const allow = { ...draft.allow }
  const dailyLimits = { ...draft.dailyLimits }
  const sizes = catalog.keys.find(entry => entry.key === 'image2.hdSize')?.values
  const allows4K = sizes?.includes('4K') === true && (allow['image2.hdSize']?.includes('4K') ?? true)
  let changed = false
  for (const [key, retired] of Object.entries(RETIRED_IMAGE2_OPTIONS)) {
    const available = catalog.keys.find(entry => entry.key === key)?.values
    if (available === undefined) continue
    for (const [model, replacement] of Object.entries(retired)) {
      const allowed = allow[key]
      const limits = dailyLimits[key]
      let replacements = replacement === null ? [] : [replacement]
      if (key === 'image2.model' && model === 'gpt-image-2' && allows4K && available.includes('gpt-image-2.5-sunburst')) {
        // Keep the 4K and transparent paths. A capped grant has one replacement budget.
        replacements = limits?.[model] === undefined
          ? ['gpt-image-2.5', 'gpt-image-2.5-sunburst']
          : ['gpt-image-2.5-sunburst']
      }
      replacements = replacements.filter(value => available.includes(value))
      if (replacement !== null && replacements.length === 0) continue
      if (allowed?.includes(model)) {
        const next = allowed.filter(value => value !== model)
        next.push(...replacements.filter(value => !next.includes(value)))
        allow[key] = next
        changed = true
      }
      if (limits !== undefined && Object.hasOwn(limits, model)) {
        const { [model]: count, ...remaining } = limits
        const retained: Record<string, number> = remaining
        const [budgetModel] = replacements
        if (budgetModel !== undefined && count !== undefined && !Object.hasOwn(retained, budgetModel)) {
          retained[budgetModel] = count
        }
        dailyLimits[key] = retained
        changed = true
      }
    }
  }
  return changed ? { ...draft, allow, dailyLimits } : draft
}

/** One reason a draft was refused, addressed at the field that caused it. */
export interface DraftProblem {
  /** Dotted path of the offending field, e.g. `allow.image2.model`. */
  readonly path: string
  /** One sentence an operator can act on. */
  readonly message: string
}

/**
 * Whether a string names an IANA zone this runtime knows.
 * @param zone - the candidate zone.
 * @returns true when `Intl` accepts it.
 */
function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/**
 * Coerce one submitted `allow` value to the JS type the catalog declares for
 * its key (`valueKind`). A browser form only ever hands back strings — an
 * HTML `dataset` attribute has no numeric type — so a slot-count axis like
 * `image2.variants` arrives as `'1'`, `'2'`, … even though the consumer
 * declared the numbers `1`, `2`, … . `entitlementPolicy.declare()` compares
 * configured values against the vocabulary with `===`, which a string never
 * satisfies against a number, so writing the raw string through would pass
 * this module's own checks (see below) yet throw at the next tenant spawn and
 * silently drop every entitlement declared alongside it. Coercing here, once,
 * is what keeps the generated overlay's value types matching the vocabulary
 * that will actually compare them.
 * @param value - the submitted value, of whatever type JSON produced.
 * @param valueKind - the catalog's declared type for this axis.
 * @returns the coerced value, or undefined when it cannot be represented as
 *   that kind (e.g. a non-numeric string for a number axis).
 */
function coerceEntitlementValue(value: unknown, valueKind: 'string' | 'number'): EntitlementValue | undefined {
  if (valueKind === 'number') {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
    return undefined
  }
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return undefined
}

/**
 * Rebuild a draft's `allow` values through {@link coerceEntitlementValue}, so
 * whatever a caller wrote to disk carries the exact JS types the runtime
 * vocabulary uses. Call only after {@link validateEntitlements} reports no
 * problems: every value is assumed coercible, and one that is not falls back
 * to itself unchanged rather than being dropped, so a bug here fails loud (a
 * stray string in the generated YAML) instead of silently narrowing an axis
 * to fewer values than the operator asked for.
 * @param catalog - the generated catalog, the only authority on value kinds.
 * @param draft - a draft already checked by {@link validateEntitlements}.
 * @returns the same draft with every `allow` value in its declared type.
 */
function normalizeEntitlementDraft(catalog: EntitlementCatalog, draft: EntitlementDraft): EntitlementDraft {
  const byKey = new Map(catalog.keys.map(entry => [entry.key, entry]))
  const allow: Record<string, readonly EntitlementValue[]> = {}
  for (const [key, values] of Object.entries(draft.allow)) {
    const entry = byKey.get(key)
    allow[key] = entry === undefined
      ? values
      : values.map(value => coerceEntitlementValue(value, entry.valueKind) ?? value)
  }
  return { ...draft, allow }
}

/**
 * Check a draft against the catalog before anything is written.
 *
 * Every problem is collected rather than thrown on the first one: an operator
 * editing several axes at once should see every rejection in a single pass.
 * @param catalog - the generated catalog, the only authority on legal values.
 * @param draft - the proposed configuration.
 * @returns every problem found; empty when the draft is safe to write.
 */
export function validateEntitlements(catalog: EntitlementCatalog, draft: EntitlementDraft): DraftProblem[] {
  const problems: DraftProblem[] = []
  const byKey = new Map(catalog.keys.map(entry => [entry.key, entry]))

  if (draft.resetTimezone !== undefined && !isValidTimeZone(draft.resetTimezone)) {
    problems.push({
      path: 'resetTimezone',
      message: `${JSON.stringify(draft.resetTimezone)} is not an IANA time zone this runtime knows`,
    })
  }

  for (const [key, values] of Object.entries(draft.allow)) {
    const entry = byKey.get(key)
    if (entry === undefined) {
      problems.push({ path: `allow.${key}`, message: `no consumer declares the entitlement key ${JSON.stringify(key)}` })
      continue
    }
    const vocabulary = new Set(entry.values.map(value => String(value)))
    for (const value of values) {
      // Membership is checked on the coerced value so a type mismatch (a
      // string where the vocabulary is numbers) is rejected the same as an
      // unknown value would be, rather than passing because `String(value)`
      // happens to match — that leniency is exactly what let a bad type reach
      // the generated overlay and fail at the runtime `===` check instead.
      const coerced = coerceEntitlementValue(value, entry.valueKind)
      if (coerced === undefined || !vocabulary.has(String(coerced))) {
        problems.push({
          path: `allow.${key}`,
          message: `${JSON.stringify(String(value))} is not one of ${entry.values.join(', ')}`,
        })
      }
    }
  }

  for (const [key, limits] of Object.entries(draft.dailyLimits)) {
    const entry = byKey.get(key)
    if (entry === undefined) {
      problems.push({ path: `dailyLimits.${key}`, message: `no consumer declares the entitlement key ${JSON.stringify(key)}` })
      continue
    }
    const vocabulary = new Set(entry.values.map(value => String(value)))
    for (const [value, count] of Object.entries(limits)) {
      if (!vocabulary.has(value)) {
        problems.push({
          path: `dailyLimits.${key}.${value}`,
          message: `${JSON.stringify(value)} is not one of ${entry.values.join(', ')}`,
        })
      }
      if (!Number.isInteger(count) || count < 0) {
        problems.push({
          path: `dailyLimits.${key}.${value}`,
          message: `a daily limit must be a whole number of units, not ${JSON.stringify(count)}`,
        })
      }
    }
  }
  return problems
}

/**
 * Render one role's generated overlay.
 *
 * The entitlement row is written only when the console holds a draft for the
 * role: a patch replaces the policy row's whole `config`, so an empty row
 * written for a role whose console edits are feature switches only would
 * lift every limit the lower layers set.
 * @param role - the role the overlay applies to.
 * @param draft - the entitlement configuration to write, or undefined for none.
 * @param featureRows - `disabled` rows from the role's feature switches.
 * @returns complete Cordis patch file content.
 */
export function renderRoleOverlay(
  role: string,
  draft: EntitlementDraft | undefined,
  featureRows: readonly FeatureRowPatch[] = [],
): string {
  const rows: Record<string, unknown>[] = []
  if (draft !== undefined) {
    const config: Record<string, unknown> = {}
    if (draft.resetTimezone !== undefined) config.resetTimezone = draft.resetTimezone
    config.allow = draft.allow
    config.dailyLimits = draft.dailyLimits
    rows.push({ id: POLICY_ROW_ID, name: POLICY_PLUGIN, config })
  }
  for (const row of featureRows) rows.push({ id: row.id, disabled: row.disabled })
  const body = yaml.dump(rows, { lineWidth: 120, noRefs: true })
  return [
    `# GENERATED by the DSH gateway admin console for role "${role}". Do not edit by hand.`,
    '#',
    '# This file is applied AFTER the hand-written overlay in gateway/roles/, so',
    '# every row here wins on the same row id. Edit it through /__gw/admin; a',
    '# hand edit is overwritten the next time that role is saved there.',
    '',
    body,
  ].join('\n')
}

/**
 * Read the console's state.
 * @param config - resolved deployment settings.
 * @returns the stored state, or an empty one when nothing has been written.
 */
export function loadConsoleState(config: GatewayConfig): ConsoleState {
  let content: string
  try {
    content = readFileSync(config.consoleStateFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_STATE
    throw error
  }
  const parsed: unknown = yaml.load(content)
  if (typeof parsed !== 'object' || parsed === null) return EMPTY_STATE
  const { roles } = parsed as { roles?: unknown }
  if (!Array.isArray(roles)) return EMPTY_STATE
  return { roles: roles as ConsoleRole[] }
}

/**
 * Persist the console's state. The file is machine-owned and gitignored, so it
 * is rewritten whole rather than patched — unlike `gateway.config.yaml` and the
 * hand-written role overlays, it carries no comments worth preserving.
 * @param config - resolved deployment settings.
 * @param state - the state to write.
 */
export function saveConsoleState(config: GatewayConfig, state: ConsoleState): void {
  const header = '# GENERATED by the DSH gateway admin console. Do not edit by hand.\n'
  writeFileSync(config.consoleStateFile, header + yaml.dump(state, { lineWidth: 120, noRefs: true }), { mode: 0o600 })
}

/**
 * Console-created roles mapped to the role each was copied from, in the shape
 * {@link resolveRolePatches} takes.
 * @param state - the console state.
 * @returns role name to base role name.
 */
export function consoleRoleBases(state: ConsoleState): Map<string, string> {
  const bases = new Map<string, string>()
  for (const role of state.roles) {
    if (role.base !== undefined) bases.set(role.name, role.base)
  }
  return bases
}

/**
 * Every role the console can show: the ones `harness.rolePatches` defines, plus
 * the ones the console has created.
 * @param config - resolved deployment settings.
 * @param state - the console state.
 * @returns the roles, sorted by name.
 */
export function listRoles(config: GatewayConfig, state: ConsoleState): ConsoleRole[] {
  const stored = new Map(state.roles.map(role => [role.name, role]))
  const roles = new Map<string, ConsoleRole>()
  for (const name of Object.keys(config.rolePatches)) {
    const entry = stored.get(name)
    roles.set(name, {
      name,
      isProtected: true,
      ...entry?.entitlements === undefined ? {} : { entitlements: entry.entitlements },
      ...entry?.features === undefined ? {} : { features: entry.features },
      ...entry?.reviewedCapabilities === undefined ? {} : { reviewedCapabilities: entry.reviewedCapabilities },
    })
  }
  for (const role of state.roles) {
    if (roles.has(role.name)) continue
    roles.set(role.name, { ...role, isProtected: false })
  }
  return [...roles.values()].sort((left, right) => left.name.localeCompare(right.name))
}

/** Which layer of the three-layer stack a value came from. */
export type EntitlementLayer =
  /** A `harness.patches` overlay shared by every tenant. */
  | 'shared'
  /** The hand-written overlay `harness.rolePatches` names for this role. */
  | 'role'
  /** The overlay this console generated. */
  | 'console'

/** Where one effective value was last set. */
export interface EntitlementSource {
  /** Which layer set it. */
  readonly layer: EntitlementLayer
  /** Absolute path of the file that set it, so the operator can go look. */
  readonly file: string
}

/** One overlay in a role's stack, and whether it configures entitlements at all. */
export interface OverlayLayer extends EntitlementSource {
  /**
   * Whether this file carries an `entitlement-policy` row. Most shared
   * overlays do not — they pin the sandbox or compose plugins — and an
   * operator needs to see that a file is part of the stack yet explains
   * nothing about the values on screen.
   */
  readonly contributes: boolean
}

/** The effective entitlements for one role, and where each part came from. */
export interface ResolvedEntitlements {
  /** Every overlay in the stack, in application order, contributing or not. */
  readonly layers: readonly OverlayLayer[]
  /** Merged effective configuration, last writer winning. */
  readonly effective: EntitlementDraft
  /** Which layer last set each `allow` key. */
  readonly allowSources: Readonly<Record<string, EntitlementSource>>
  /** Which layer last set each `dailyLimits` key. */
  readonly dailyLimitSources: Readonly<Record<string, EntitlementSource>>
  /** Which layer last set `resetTimezone`, when any did. */
  readonly resetTimezoneSource?: EntitlementSource
}

/** The `entitlement-policy` row's config from one overlay file, if it has one. */
function policyConfigOf(file: string): Record<string, unknown> | undefined {
  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  let rows: unknown
  try {
    rows = loadCordisYaml(content)
  } catch {
    // An overlay this gateway cannot parse is reported as contributing nothing
    // rather than failing the whole console: the supervisor is the authority on
    // whether a composition loads, and it fails loud on its own.
    return undefined
  }
  if (!Array.isArray(rows)) return undefined
  for (const row of rows as { id?: unknown; config?: unknown }[]) {
    if (row.id !== POLICY_ROW_ID) continue
    if (typeof row.config === 'object' && row.config !== null) return row.config as Record<string, unknown>
  }
  return undefined
}

/** Classify one overlay path into the layer it belongs to. */
function layerOf(config: GatewayConfig, file: string): EntitlementLayer {
  if (config.consoleOverlayDir !== '' && file.startsWith(config.consoleOverlayDir)) return 'console'
  return config.patches.includes(file) ? 'shared' : 'role'
}

/**
 * Walk a role's overlay stack and report what each layer contributed.
 *
 * This is what the console renders next to every value. Without it the three
 * layers are indistinguishable on screen and an operator has no way to know
 * whether changing a value means editing the console, the hand-written role
 * overlay, or the shared tenant overlay.
 * @param config - resolved deployment settings.
 * @param patches - the overlay paths, in application order, from `resolveRolePatches`.
 * @returns the effective configuration and the layer that last set each key.
 */
export function resolveEntitlementSources(config: GatewayConfig, patches: readonly string[]): ResolvedEntitlements {
  const layers: OverlayLayer[] = []
  let allow: Record<string, readonly EntitlementValue[]> = {}
  let dailyLimits: Record<string, Readonly<Record<string, number>>> = {}
  let allowSources: Record<string, EntitlementSource> = {}
  let dailyLimitSources: Record<string, EntitlementSource> = {}
  let resetTimezone: string | undefined
  let resetTimezoneSource: EntitlementSource | undefined

  for (const file of patches) {
    const policy = policyConfigOf(file)
    const source: EntitlementSource = { layer: layerOf(config, file), file }
    // Listed either way: a file that is part of the stack but configures no
    // entitlements is exactly the one an operator wastes time opening.
    layers.push({ ...source, contributes: policy !== undefined })
    if (policy === undefined) continue
    // A patch replaces the policy row's whole `config` (include's
    // `applyEntryPatches` assigns it, it never merges), so a key this layer
    // omits is unrestricted at runtime even when a lower layer set it. The
    // screen must say the same, or a cleared limit reads as still in force.
    allow = {}
    dailyLimits = {}
    allowSources = {}
    dailyLimitSources = {}
    resetTimezone = undefined
    resetTimezoneSource = undefined
    if (typeof policy.resetTimezone === 'string') {
      resetTimezone = policy.resetTimezone
      resetTimezoneSource = source
    }
    if (typeof policy.allow === 'object' && policy.allow !== null) {
      for (const [key, values] of Object.entries(policy.allow as Record<string, unknown>)) {
        if (!Array.isArray(values)) continue
        allow[key] = values as EntitlementValue[]
        allowSources[key] = source
      }
    }
    if (typeof policy.dailyLimits === 'object' && policy.dailyLimits !== null) {
      for (const [key, limits] of Object.entries(policy.dailyLimits as Record<string, unknown>)) {
        if (typeof limits !== 'object' || limits === null) continue
        dailyLimits[key] = limits as Record<string, number>
        dailyLimitSources[key] = source
      }
    }
  }

  return {
    layers,
    effective: { allow, dailyLimits, ...resetTimezone === undefined ? {} : { resetTimezone } },
    allowSources,
    dailyLimitSources,
    ...resetTimezoneSource === undefined ? {} : { resetTimezoneSource },
  }
}

/**
 * Refuse when the deployment has not opted into console writes.
 * @param config - resolved deployment settings.
 * @throws when `admin.overlayDir` is unset.
 */
function assertWritable(config: GatewayConfig): void {
  if (config.consoleOverlayDir !== '') return
  throw new Error(
    'gateway admin: this deployment has not set admin.overlayDir in gateway.config.yaml,'
    + ' so the console is read-only. Set it to the directory generated role overlays should live in'
    + ' (gateway/roles/generated is the convention) and restart the gateway.',
  )
}

/**
 * Write one role's entitlements through the generated overlay layer.
 *
 * Nothing restarts here. The composition is assembled once when a tenant
 * backend spawns, so this reaches somebody already signed in only after their
 * backend is stopped — the caller is responsible for saying so and offering
 * that restart.
 * @param config - resolved deployment settings.
 * @param actor - login name from the verified session cookie.
 * @param role - the role being configured.
 * @param draft - the configuration to write.
 * @returns the absolute path of the overlay that was written.
 * @throws when the actor is not an admin, the console is read-only, the role is
 *   unknown, the catalog is missing, or the draft fails validation.
 */
export function writeRoleEntitlements(
  config: GatewayConfig,
  actor: string,
  role: string,
  draft: EntitlementDraft,
): string {
  assertAdmin(config, actor)
  assertWritable(config)
  const state = loadConsoleState(config)
  const known = new Set(listRoles(config, state).map(entry => entry.name))
  if (!known.has(role)) throw new Error(`gateway admin: no role named ${JSON.stringify(role)}`)
  const catalog = loadEntitlementCatalog(config)
  if (catalog === undefined) {
    throw new Error(
      `gateway admin: ${config.entitlementCatalogFile} is missing, so legal values cannot be checked.`
      + ' Run `pnpm run gen-entitlement-catalog` in the repository the gateway serves.',
    )
  }
  const problems = validateEntitlements(catalog, draft)
  if (problems.length > 0) {
    throw new Error(`gateway admin: refusing the draft:\n${problems.map(problem => `  ${problem.path}: ${problem.message}`).join('\n')}`)
  }
  // Retype `allow` values to the vocabulary's own kind before either write: a
  // browser form hands back strings for a numeric axis (an HTML `dataset` has
  // no numeric type), and validation above only checked those values are
  // legal, not that they will still match at runtime. Writing the raw string
  // would round-trip into the generated overlay looking correct and then fail
  // `entitlementPolicy.declare()`'s `===` check on the next tenant spawn.
  const normalized = migrateImage2Entitlements(catalog, normalizeEntitlementDraft(catalog, draft))

  const roles = upsertRole(config, state, role, { entitlements: normalized })
  const file = writeGeneratedOverlay(config, roles.find(entry => entry.name === role) ?? { name: role, isProtected: false })
  saveConsoleState(config, { roles })

  const axes = Object.keys(draft.allow).length
  const limits = Object.keys(draft.dailyLimits).length
  appendAudit(config, {
    actor,
    action: 'role.entitlements',
    target: role,
    summary: `wrote ${String(axes)} allow axis/axes and ${String(limits)} daily-limit axis/axes to ${file}`,
  })
  return file
}

/** The state's role list with one role's console-owned fields replaced, adding the role when absent. */
function upsertRole(
  config: GatewayConfig,
  state: ConsoleState,
  role: string,
  fields: Pick<ConsoleRole, 'entitlements'> | Pick<ConsoleRole, 'features'>,
): ConsoleRole[] {
  return state.roles.some(entry => entry.name === role)
    ? state.roles.map(entry => (entry.name === role ? { ...entry, ...fields } : entry))
    : [...state.roles, { name: role, isProtected: Object.hasOwn(config.rolePatches, role), ...fields }]
}

/**
 * Write one role's generated overlay from what the console holds for it, or
 * remove the file when the console holds nothing.
 * @param config - resolved deployment settings.
 * @param entry - the role's console state.
 * @param catalog - the feature catalog; read from disk when omitted and the role has feature switches.
 * @returns the absolute path of the overlay.
 */
function writeGeneratedOverlay(config: GatewayConfig, entry: ConsoleRole, catalog?: FeatureCatalog): string {
  const file = join(config.consoleOverlayDir, `${entry.name}.cordis.patch.yml`)
  const featureRows = entry.features === undefined ? [] : featureRowPatches(catalog ?? loadFeatureCatalog(config), entry.features)
  if (entry.entitlements === undefined && featureRows.length === 0) {
    if (existsSync(file)) rmSync(file)
    return file
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, renderRoleOverlay(entry.name, entry.entitlements, featureRows))
  return file
}

/**
 * Rewrite every generated overlay from the console state and the current
 * feature catalog. Run at gateway start, so a catalog edit that adds a row to
 * a feature reaches roles that switched it off without anyone re-saving them.
 * @param config - resolved deployment settings.
 * @param catalog - the loaded feature catalog.
 */
export function syncGeneratedOverlays(config: GatewayConfig, catalog: FeatureCatalog): void {
  if (config.consoleOverlayDir === '') return
  const state = loadConsoleState(config)
  const vocabulary = loadEntitlementCatalog(config)
  const roles = state.roles.map(entry => {
    if (entry.entitlements === undefined || vocabulary === undefined) return entry
    const entitlements = migrateImage2Entitlements(vocabulary, entry.entitlements)
    return entitlements === entry.entitlements ? entry : { ...entry, entitlements }
  })
  for (const entry of roles) {
    if (entry.entitlements === undefined && entry.features === undefined) continue
    writeGeneratedOverlay(config, entry, catalog)
  }
  if (roles.some((entry, index) => entry !== state.roles[index])) saveConsoleState(config, { roles })
}

/**
 * Switch one role's business features on or off through the generated overlay.
 * @param config - resolved deployment settings.
 * @param actor - login name from the verified session cookie.
 * @param role - the role being configured.
 * @param features - feature id to enabled, for every feature the operator decided.
 * @returns the absolute path of the overlay that was written.
 * @throws when the actor is not an admin, the console is read-only, the role
 *   is unknown, or a feature id is not in the catalog.
 */
export function writeRoleFeatures(
  config: GatewayConfig,
  actor: string,
  role: string,
  features: Readonly<Record<string, boolean>>,
): string {
  assertAdmin(config, actor)
  assertWritable(config)
  const state = loadConsoleState(config)
  if (!listRoles(config, state).some(entry => entry.name === role)) {
    throw new Error(`gateway admin: no role named ${JSON.stringify(role)}`)
  }
  const catalog = loadFeatureCatalog(config)
  const unknown = Object.keys(features).filter(id => !catalog.features.some(feature => feature.id === id))
  if (unknown.length > 0) {
    throw new Error(`gateway admin: no feature named ${unknown.map(id => JSON.stringify(id)).join(', ')} in ${config.featureCatalogFile}`)
  }

  const roles = upsertRole(config, state, role, { features: { ...features } })
  const file = writeGeneratedOverlay(config, roles.find(entry => entry.name === role) ?? { name: role, isProtected: false }, catalog)
  saveConsoleState(config, { roles })
  const off = catalog.features.filter(feature => features[feature.id] === false).map(feature => feature.name)
  appendAudit(config, {
    actor,
    action: 'role.features',
    target: role,
    summary: off.length === 0 ? 'every listed feature switched on' : `switched off: ${off.join(', ')}`,
  })
  return file
}

/** Whether one feature is on for a role, and which layer decided it. */
export interface FeatureState {
  /** Whether every row of the feature is on. */
  readonly enabled: boolean
  /** Whether some rows are off and others on, which only a hand edit produces. */
  readonly partial: boolean
  /** The last layer that set `disabled` on one of its rows; absent when none did. */
  readonly source?: EntitlementSource
}

/**
 * Walk a role's overlay stack and report each feature's on/off state.
 * Only literal booleans count: a `!!js` `disabled` is decided at spawn and is
 * reported as on, which is how every feature row composes today.
 * @param config - resolved deployment settings.
 * @param patches - the overlay paths, in application order.
 * @param catalog - the loaded feature catalog.
 * @returns feature id to state.
 */
export function resolveFeatureStates(
  config: GatewayConfig,
  patches: readonly string[],
  catalog: FeatureCatalog,
): Record<string, FeatureState> {
  const wanted = new Set(catalog.features.flatMap(feature => feature.rows))
  const rowState = new Map<string, { disabled: boolean; source: EntitlementSource }>()
  const visit = (entries: unknown, source: EntitlementSource): void => {
    if (!Array.isArray(entries)) return
    for (const entry of entries as unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue
      const { id, disabled, insert } = entry as { id?: unknown; disabled?: unknown; insert?: unknown }
      visit(insert, source)
      if (typeof id === 'string' && wanted.has(id) && typeof disabled === 'boolean') {
        rowState.set(id, { disabled, source })
      }
    }
  }
  for (const file of patches) {
    let rows: unknown
    try {
      rows = loadCordisYaml(readFileSync(file, 'utf8'))
    } catch {
      // Same stance as policyConfigOf: the supervisor is the authority on
      // whether a composition loads; an unreadable layer reports nothing here.
      continue
    }
    visit(rows, { layer: layerOf(config, file), file })
  }
  const states: Record<string, FeatureState> = {}
  for (const feature of catalog.features) {
    const set = feature.rows.flatMap(row => rowState.get(row) ?? [])
    const off = set.filter(state => state.disabled).length
    const source = set.at(-1)?.source
    states[feature.id] = {
      enabled: off === 0 && (feature.id !== 'invoice-tracking' || set.length > 0),
      partial: off > 0 && off < feature.rows.length,
      ...source === undefined ? {} : { source },
    }
  }
  return states
}

/**
 * Create a role by copying an existing one.
 *
 * A copy rather than a blank role on purpose: `resolveRolePatches` treats an
 * unknown role as a hard startup failure, and a role with no inherited
 * overlays would also miss whatever the shared tenant hardening narrows, so a
 * blank new role is either unstartable or accidentally permissive.
 * @param config - resolved deployment settings.
 * @param actor - login name from the verified session cookie.
 * @param name - the new role name.
 * @param copyFrom - the existing role to inherit overlays from.
 * @throws when the actor is not an admin, the name is malformed or taken, or
 *   `copyFrom` does not exist.
 */
export function createRole(config: GatewayConfig, actor: string, name: string, copyFrom: string): void {
  assertAdmin(config, actor)
  assertWritable(config)
  if (!isValidRole(name)) throw new Error(`gateway admin: ${JSON.stringify(name)} is not a valid role name`)
  const state = loadConsoleState(config)
  const existing = listRoles(config, state)
  if (existing.some(role => role.name === name)) throw new Error(`gateway admin: role ${JSON.stringify(name)} already exists`)
  const base = existing.find(role => role.name === copyFrom)
  if (base === undefined) {
    throw new Error(`gateway admin: cannot copy from ${JSON.stringify(copyFrom)}, which is not a role; known roles are ${existing.map(role => role.name).join(', ')}`)
  }
  saveConsoleState(config, { roles: [...state.roles, { name, base: copyFrom, isProtected: false }] })
  appendAudit(config, { actor, action: 'role.create', target: name, summary: `created by copying ${copyFrom}` })
}

/**
 * Delete a console-created role.
 * @param config - resolved deployment settings.
 * @param actor - login name from the verified session cookie.
 * @param role - the role to delete.
 * @throws when the actor is not an admin, the role is built-in, or anything
 *   still refers to it.
 */
export function deleteRole(config: GatewayConfig, actor: string, role: string): void {
  assertAdmin(config, actor)
  assertWritable(config)
  const state = loadConsoleState(config)
  const entry = listRoles(config, state).find(item => item.name === role)
  if (entry === undefined) throw new Error(`gateway admin: no role named ${JSON.stringify(role)}`)
  if (entry.isProtected) {
    throw new Error(`gateway admin: ${JSON.stringify(role)} is defined by harness.rolePatches and cannot be deleted from the console; remove it from gateway.config.yaml instead`)
  }
  assertRoleDeletable(config, loadUsers(config.usersFile), role)
  const file = join(config.consoleOverlayDir, `${role}.cordis.patch.yml`)
  if (existsSync(file)) rmSync(file)
  saveConsoleState(config, { roles: state.roles.filter(item => item.name !== role) })
  appendAudit(config, { actor, action: 'role.delete', target: role, summary: `deleted; removed ${file}` })
}
