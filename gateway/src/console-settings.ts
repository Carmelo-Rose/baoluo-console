/**
 * Deployment settings the admin console owns, layered over gateway.config.yaml.
 *
 * gateway.config.yaml stays the source of the defaults and is never rewritten
 * (its comments are load-bearing). The console writes its own machine-owned
 * file, `state/console-settings.yaml`, and every reader goes through the
 * `effective*` functions here, which apply a console value when one is set and
 * fall back to the config file otherwise. The file is re-read on every call, so
 * a saved change needs no gateway restart.
 *
 * It is a separate file from console-state.yaml on purpose: that file's writers
 * rewrite it whole as `{ roles }`, and a field added there would be dropped by
 * the next role edit.
 *
 * What lives here:
 *   - `tenantTemplate`: the directory new tenant homes are copied from.
 *   - `luopanRecipients`: per-lane recipient lists. The lanes themselves (their
 *     names and scope prefixes) and the shared token stay in the config file,
 *     because they are the contract with the collector.
 *   - `reasoningEffort`: the DeepSeek thinking effort every non-administrator
 *     tenant launches with (supervisor.ts publishes it as
 *     DEEPSEEK_REASONING_EFFORT). Absent means DeepSeek's default, `high`.
 *
 * Every writer reads the whole file and replaces only its own field, so a
 * field added here survives edits made through the others.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import yaml from 'js-yaml'
import type { GatewayConfig, LuopanConfig, LuopanLaneConfig, LuopanRecipientConfig } from './config.ts'

/** The console settings file contents. Absent fields fall back to gateway.config.yaml. */
export interface ConsoleSettings {
  /** Template directory for new tenant homes; '' disables provisioning. */
  readonly tenantTemplate?: string
  /** Lane name → recipients, replacing that lane's recipients from the config file. */
  readonly luopanRecipients?: Readonly<Record<string, readonly LuopanRecipientConfig[]>>
  /** Thinking effort for non-administrator tenants; absent means DeepSeek's default (`high`). */
  readonly reasoningEffort?: ReasoningEffort
}

/** DeepSeek's thinking efforts, in increasing order; the gateway accepts no other value. */
export const REASONING_EFFORTS = ['off', 'low', 'high', 'max'] as const

/** One DeepSeek thinking effort. */
export type ReasoningEffort = typeof REASONING_EFFORTS[number]

/** The effort DeepSeek applies when nothing is configured; storing it is the same as storing nothing. */
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'high'

/**
 * Whether a value is one of {@link REASONING_EFFORTS}.
 * @param value - candidate from a request body or the settings file.
 * @returns true for `off`, `low`, `high`, or `max`.
 */
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readRecipients(value: unknown): LuopanRecipientConfig[] | undefined {
  if (!Array.isArray(value)) return undefined
  const recipients: LuopanRecipientConfig[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.user !== 'string') continue
    recipients.push({ user: item.user, workspace: typeof item.workspace === 'string' ? item.workspace : '' })
  }
  return recipients
}

/**
 * Read the console settings. A missing or unreadable-as-mapping file is empty
 * settings, so every value falls back to gateway.config.yaml.
 * @param config - resolved deployment settings.
 * @returns the stored settings.
 */
export function loadConsoleSettings(config: GatewayConfig): ConsoleSettings {
  let content: string
  try {
    content = readFileSync(config.consoleSettingsFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const parsed: unknown = yaml.load(content)
  if (!isRecord(parsed)) return {}
  const settings: { tenantTemplate?: string; luopanRecipients?: Record<string, LuopanRecipientConfig[]>; reasoningEffort?: ReasoningEffort } = {}
  if (typeof parsed.tenantTemplate === 'string') settings.tenantTemplate = parsed.tenantTemplate
  if (isReasoningEffort(parsed.reasoningEffort)) settings.reasoningEffort = parsed.reasoningEffort
  if (isRecord(parsed.luopanRecipients)) {
    const lanes: Record<string, LuopanRecipientConfig[]> = {}
    for (const [lane, value] of Object.entries(parsed.luopanRecipients)) {
      const recipients = readRecipients(value)
      if (recipients !== undefined) lanes[lane] = recipients
    }
    settings.luopanRecipients = lanes
  }
  return settings
}

/**
 * Persist the console settings, whole, through a rename so a reader never sees
 * a half-written file.
 * @param config - resolved deployment settings.
 * @param settings - the complete settings to store.
 */
export function saveConsoleSettings(config: GatewayConfig, settings: ConsoleSettings): void {
  const header = '# GENERATED by the DSH gateway admin console. Do not edit by hand.\n'
  const staging = `${config.consoleSettingsFile}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(staging, header + yaml.dump(settings, { lineWidth: 160, noRefs: true }), { mode: 0o600 })
  renameSync(staging, config.consoleSettingsFile)
}

/**
 * Set or clear the console's tenant template.
 * @param config - resolved deployment settings.
 * @param template - the directory, '' to disable provisioning, or undefined to fall back to the config file.
 */
export function setTenantTemplate(config: GatewayConfig, template: string | undefined): void {
  const { tenantTemplate: _previous, ...rest } = loadConsoleSettings(config)
  saveConsoleSettings(config, {
    ...rest,
    ...template === undefined ? {} : { tenantTemplate: template },
  })
}

/**
 * Set or clear one lane's console recipients.
 * @param config - resolved deployment settings.
 * @param lane - lane name from gateway.config.yaml.
 * @param recipients - the list (may be empty: deliveries are then dropped), or undefined to fall back to the config file.
 */
export function setLuopanRecipients(config: GatewayConfig, lane: string, recipients: readonly LuopanRecipientConfig[] | undefined): void {
  const { luopanRecipients = {}, ...rest } = loadConsoleSettings(config)
  const lanes = Object.fromEntries(Object.entries(luopanRecipients).filter(([name]) => name !== lane))
  if (recipients !== undefined) lanes[lane] = recipients
  saveConsoleSettings(config, { ...rest, luopanRecipients: lanes })
}

/**
 * Remove one user from every lane's console-owned recipient list, e.g.
 * because their account was just deleted.
 *
 * A lane still falling back to gateway.config.yaml is left untouched — that
 * file is never rewritten — so a deleted user can remain listed there;
 * `luopan-deliveries.ts` already skips a recipient who is not in users.yaml,
 * so a stale reference there is harmless, not a dangling pointer.
 * @param config - resolved deployment settings.
 * @param user - login name being removed.
 * @returns console-owned lane names whose recipient list changed.
 */
export function removeLuopanRecipientEverywhere(config: GatewayConfig, user: string): string[] {
  const { luopanRecipients, ...rest } = loadConsoleSettings(config)
  if (luopanRecipients === undefined) return []
  const changed: string[] = []
  const lanes: Record<string, LuopanRecipientConfig[]> = {}
  for (const [lane, recipients] of Object.entries(luopanRecipients)) {
    const next = recipients.filter(recipient => recipient.user !== user)
    lanes[lane] = next
    if (next.length !== recipients.length) changed.push(lane)
  }
  if (changed.length === 0) return []
  saveConsoleSettings(config, { ...rest, luopanRecipients: lanes })
  return changed
}

/**
 * Set or clear the thinking effort for every non-administrator tenant.
 * `high` is DeepSeek's own default, so choosing it clears the setting: the
 * launch then omits the variable, and tenants already on the default are not
 * flagged for a restart that would change nothing.
 * @param config - resolved deployment settings.
 * @param effort - one of {@link REASONING_EFFORTS}, or undefined for the default.
 */
export function setReasoningEffort(config: GatewayConfig, effort: ReasoningEffort | undefined): void {
  const { reasoningEffort: _previous, ...rest } = loadConsoleSettings(config)
  saveConsoleSettings(config, {
    ...rest,
    ...effort === undefined || effort === DEFAULT_REASONING_EFFORT ? {} : { reasoningEffort: effort },
  })
}

/**
 * The thinking effort non-administrator tenants are launched with.
 * @param config - resolved deployment settings.
 * @returns the console value, or undefined when tenants keep DeepSeek's default (`high`).
 */
export function effectiveReasoningEffort(config: GatewayConfig): ReasoningEffort | undefined {
  const { reasoningEffort } = loadConsoleSettings(config)
  // A hand-written `high` means the same as no entry; normalizing it keeps the launch identical.
  return reasoningEffort === DEFAULT_REASONING_EFFORT ? undefined : reasoningEffort
}

/**
 * The tenant template directory in force now.
 * @param config - resolved deployment settings.
 * @returns the console value when set, else `tenants.template`; '' means no provisioning.
 */
export function effectiveTenantTemplate(config: GatewayConfig): string {
  return loadConsoleSettings(config).tenantTemplate ?? config.tenantTemplate
}

/**
 * The luopan settings in force now: the config file's token and lanes, with
 * each lane's recipients replaced by the console's list when it has one.
 * @param config - resolved deployment settings.
 * @returns the effective settings, or undefined when luopan is not configured.
 */
export function effectiveLuopan(config: GatewayConfig): LuopanConfig | undefined {
  const luopan = config.luopan
  if (luopan === undefined) return undefined
  const overrides = loadConsoleSettings(config).luopanRecipients ?? {}
  const lanes: Record<string, LuopanLaneConfig> = {}
  for (const [name, lane] of Object.entries(luopan.lanes)) {
    const recipients = overrides[name]
    lanes[name] = recipients === undefined ? lane : { ...lane, recipients }
  }
  return { ...luopan, lanes }
}
