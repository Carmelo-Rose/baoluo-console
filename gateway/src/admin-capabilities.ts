/** Preserve role decisions across capability releases; new grants belong to administrators. */
import { appendAudit } from './admin-audit.ts'
import { assertAdmin } from './admin-authorization.ts'
import {
  activeEntitlementCatalog, consoleRoleBases, listRoles, loadConsoleState, loadEntitlementCatalog,
  migrateImage2Entitlements, resolveEntitlementSources, resolveFeatureStates, saveConsoleState, syncGeneratedOverlays,
  type ConsoleRole, type EntitlementCatalog, type EntitlementValue,
} from './admin-entitlements.ts'
import { loadFeatureCatalog, type FeatureCatalog } from './admin-features.ts'
import type { GatewayConfig } from './config.ts'
import { resolveRolePatches } from './supervisor.ts'

/** Capabilities an operator has considered for one role, including deliberately denied values. */
export interface ReviewedCapabilities {
  features: Record<string, readonly string[]>
  entitlements: Record<string, readonly EntitlementValue[]>
}

/** A capability requiring a role decision after a release. */
export interface CapabilityChange {
  kind: 'feature-added' | 'feature-removed' | 'feature-changed' | 'value-added' | 'value-removed'
  key: string
  label: string
  value?: EntitlementValue
}

/** Validate the new durable review fields before using them to decide default grants. */
export function parseReviewedCapabilities(value: unknown): ReviewedCapabilities | undefined {
  if (value === undefined) return undefined
  function mapping(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  }
  if (!mapping(value) || !mapping(value.features) || !mapping(value.entitlements)) throw new Error('invalid saved capability review')
  const features: Record<string, string[]> = {}, entitlements: Record<string, EntitlementValue[]> = {}
  for (const [key, rows] of Object.entries(value.features)) {
    if (!Array.isArray(rows)) throw new Error('invalid saved capability feature rows')
    features[key] = rows.map((row: unknown) => {
      if (typeof row !== 'string') throw new Error('invalid saved capability feature row')
      return row
    })
  }
  for (const [key, values] of Object.entries(value.entitlements)) {
    if (!Array.isArray(values)) throw new Error('invalid saved capability option values')
    entitlements[key] = values.map((entry: unknown) => {
      if (typeof entry !== 'string' && (typeof entry !== 'number' || !Number.isFinite(entry))) throw new Error('invalid saved capability option value')
      return entry
    })
  }
  return { features, entitlements }
}

/** Snapshot definitions rather than current grants, so a deliberate denial stays reviewed. */
export function capabilitySnapshot(features: FeatureCatalog, catalog: EntitlementCatalog): ReviewedCapabilities {
  return {
    features: Object.fromEntries(features.features.map(feature => [feature.id, [...feature.rows]])),
    entitlements: Object.fromEntries(catalog.keys.map(entry => [entry.key, [...entry.values]])),
  }
}

/** One unreviewed catalog change plus the release default for a new grant. */
export interface CapabilityReviewChange extends CapabilityChange {
  /** Whether a new feature or value defaults on for this role. Absent for removals and definition edits. */
  readonly defaultOn?: boolean
  /** A new value on an axis this role leaves unrestricted (全部可用), so it stays available. */
  readonly unrestricted?: boolean
}

/**
 * Unreviewed catalog changes for one role, annotated with the release default.
 *
 * A feature can declare a deployment default; otherwise new features and values
 * default on only for an exact `admin.roles` member.
 * A new value on an axis the role leaves unrestricted stays available. Removals
 * and definition edits are not switches. Confirmation still goes through
 * {@link reviewRoleCapabilities}, which records the snapshot and does not
 * change grants.
 */
export function capabilityReviewChanges(
  role: ConsoleRole,
  features: FeatureCatalog,
  catalog: EntitlementCatalog,
  isAdmin: boolean,
  effectiveAllow: Readonly<Record<string, readonly EntitlementValue[]>>,
): CapabilityReviewChange[] {
  const reviewed = role.reviewedCapabilities
  return capabilityChanges(role, features, catalog).map(change => {
    if (change.kind === 'feature-added') return { ...change, defaultOn: features.features.find(feature => feature.id === change.key)?.defaultOn ?? isAdmin }
    if (change.kind !== 'value-added') return change
    const seen = reviewed?.entitlements[change.key]
    if (seen !== undefined && !(change.key in effectiveAllow)) return { ...change, defaultOn: true, unrestricted: true }
    return { ...change, defaultOn: isAdmin }
  })
}

/** Compare an operator's reviewed definitions with this release, including deleted values. */
export function capabilityChanges(role: ConsoleRole, features: FeatureCatalog, catalog: EntitlementCatalog): CapabilityChange[] {
  const previous = role.reviewedCapabilities
  if (previous === undefined) return []
  const current = capabilitySnapshot(features, catalog), changes: CapabilityChange[] = []
  for (const feature of features.features) {
    const rows = previous.features[feature.id]
    if (rows === undefined) changes.push({ kind: 'feature-added', key: feature.id, label: feature.name })
    else if (JSON.stringify([...rows].sort()) !== JSON.stringify([...feature.rows].sort())) {
      changes.push({ kind: 'feature-changed', key: feature.id, label: feature.name })
    }
  }
  for (const id of Object.keys(previous.features)) {
    if (current.features[id] === undefined) changes.push({ kind: 'feature-removed', key: id, label: id })
  }
  const keys = new Set([...Object.keys(previous.entitlements), ...Object.keys(current.entitlements)])
  for (const key of keys) {
    const before = previous.entitlements[key] ?? [], after = current.entitlements[key] ?? []
    const entry = catalog.keys.find(entry => entry.key === key), label = entry ? `${entry.moduleNameZh} · ${entry.axisNameZh}` : key
    for (const value of after) if (!before.includes(value)) changes.push({ kind: 'value-added', key, label, value })
    for (const value of before) if (!after.includes(value)) changes.push({ kind: 'value-removed', key, label, value })
  }
  return changes
}

/** Keep a role's daily limits for the values the catalog still offers. */
function retainLimits(
  target: Record<string, Record<string, number>>,
  entry: EntitlementCatalog['keys'][number],
  limits: Readonly<Record<string, number>>,
): void {
  const retained = Object.fromEntries(Object.entries(limits).filter(([value]) => entry.values.some(candidate => String(candidate) === value)))
  if (Object.keys(retained).length) target[entry.key] = retained
}

/**
 * Materialize existing grants, remove retired values, and apply new-capability defaults.
 * The first run records existing behavior without expanding it. Later releases grant additions
 * only to exact admin.roles members; role inheritance does not confer this default.
 * An axis a role leaves unrestricted (全部可用, no `allow` key) stays unrestricted: it is the
 * runtime's "every declared value", so it neither freezes nor needs a grant for new values.
 * @param config - Writable deployment state and catalogs.
 */
export function reconcileCapabilities(config: GatewayConfig): void {
  if (config.consoleOverlayDir === '') throw new Error('capability reconciliation requires admin.overlayDir')
  const vocabulary = loadEntitlementCatalog(config)
  if (vocabulary === undefined) throw new Error('capability reconciliation requires an entitlement catalog')
  const catalog = activeEntitlementCatalog(vocabulary)
  const features = loadFeatureCatalog(config), state = loadConsoleState(config), bases = consoleRoleBases(state)
  const snapshot = capabilitySnapshot(features, catalog)
  const roles = listRoles(config, state).map(role => {
    const patches = [...config.patches, ...resolveRolePatches(config, `role:${role.name}`, role.name, bases)]
    const effective = migrateImage2Entitlements(vocabulary, resolveEntitlementSources(config, patches).effective)
    const featureStates = resolveFeatureStates(config, patches, features)
    const previous = role.reviewedCapabilities ?? snapshot, admin = config.adminRoles.includes(role.name)
    const allow: Record<string, EntitlementValue[]> = {}, dailyLimits: Record<string, Record<string, number>> = {}
    for (const entry of catalog.keys) {
      const seen = previous.entitlements[entry.key]
      // 全部可用 is an omitted key, and the harness reads an omitted key as every
      // value the runtime declares. Freezing it into a list would stop later
      // catalog values reaching the role, and a catalog running ahead of the
      // live runtime would write values the runtime refuses to load. Only an
      // axis no review has seen is decided here, below.
      if (seen !== undefined && effective.allow[entry.key] === undefined) {
        const limits = effective.dailyLimits[entry.key]
        if (limits !== undefined) retainLimits(dailyLimits, entry, limits)
        continue
      }
      const reviewed = seen ?? []
      const granted = effective.allow[entry.key] ?? reviewed
      allow[entry.key] = entry.values.filter(value => granted.includes(value) || admin && !reviewed.includes(value))
      const limits = effective.dailyLimits[entry.key]
      if (limits !== undefined) retainLimits(dailyLimits, entry, limits)
    }
    return {
      ...role,
      entitlements: { ...effective, allow, dailyLimits },
      features: Object.fromEntries(features.features.map(feature => [feature.id,
        previous.features[feature.id] === undefined ? (feature.defaultOn ?? admin) : featureStates[feature.id].enabled])),
      reviewedCapabilities: role.reviewedCapabilities === undefined || admin ? snapshot : previous,
    }
  })
  if (JSON.stringify(state.roles) !== JSON.stringify(roles)) {
    saveConsoleState(config, { roles })
    appendAudit(config, { actor: 'gateway', action: 'capabilities.reconcile', target: 'roles', summary: 'preserved existing grants; new capabilities granted only to admin roles; retired definitions removed' })
  }
  syncGeneratedOverlays(config, features)
}

/** Confirm the role's current grants and denials after reviewing the displayed release changes. */
export function reviewRoleCapabilities(config: GatewayConfig, actor: string, name: string): void {
  assertAdmin(config, actor)
  if (config.consoleOverlayDir === '') throw new Error('gateway admin: console is read-only')
  const state = loadConsoleState(config), role = listRoles(config, state).find(role => role.name === name)
  if (role === undefined) throw new Error(`gateway admin: no role named ${name}`)
  const catalog = loadEntitlementCatalog(config)
  if (catalog === undefined) throw new Error('gateway admin: entitlement catalog is missing')
  const reviewedCapabilities = capabilitySnapshot(loadFeatureCatalog(config), activeEntitlementCatalog(catalog))
  const roles = state.roles.some(role => role.name === name)
    ? state.roles.map(role => role.name === name ? { ...role, reviewedCapabilities } : role)
    : [...state.roles, { ...role, reviewedCapabilities }]
  saveConsoleState(config, { roles })
  appendAudit(config, { actor, action: 'role.capabilities-review', target: name, summary: 'confirmed current capability grants and denials' })
}
