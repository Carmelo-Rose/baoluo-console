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

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import yaml from 'js-yaml'
import type { GatewayConfig, LuopanConfig, LuopanLaneConfig, LuopanRecipientConfig } from './config.ts'

/** Per-layer hero effect settings pushed live to tenant backends via `hero-effects.cordis.patch.yml`. */
export interface HeroEffectsSettings {
  readonly enabled: boolean
  readonly showWordmark: boolean
  readonly showGlow: boolean
  readonly showGarland: boolean
  readonly showSnow: boolean
  readonly locked: boolean
  readonly logoMode: 'always3d' | 'hoverpop'
  readonly randomLogoMode: boolean
  readonly logoSkin: 'christmas3d' | 'pop3d'
  readonly randomLogoSkin: boolean
  readonly ambience: 'subtle' | 'festive' | 'winter'
  readonly renderEngine: 'auto' | 'force3d' | 'fallback'
}

/** Default hero effect settings (plugin unloaded until an operator enables it). */
export const DEFAULT_HERO_EFFECTS: HeroEffectsSettings = Object.freeze({
  enabled: false,
  showWordmark: true,
  showGlow: true,
  showGarland: false,
  showSnow: true,
  locked: true,
  logoMode: 'always3d',
  randomLogoMode: false,
  logoSkin: 'christmas3d',
  randomLogoSkin: false,
  ambience: 'subtle',
  renderEngine: 'auto',
})

/** The console settings file contents. Absent fields fall back to gateway.config.yaml. */
export interface ConsoleSettings {
  /** Template directory for new tenant homes; '' disables provisioning. */
  readonly tenantTemplate?: string
  /** Lane name → recipients, replacing that lane's recipients from the config file. */
  readonly luopanRecipients?: Readonly<Record<string, readonly LuopanRecipientConfig[]>>
  /** Thinking effort for non-administrator tenants; absent means DeepSeek's default (`high`). */
  readonly reasoningEffort?: ReasoningEffort
  /** Live hero-effect toggles materialized to `hero-effects.cordis.patch.yml`. */
  readonly heroEffects?: HeroEffectsSettings
}

const HERO_LOGO_MODES = ['always3d', 'hoverpop'] as const
const HERO_LOGO_SKINS = ['christmas3d', 'pop3d'] as const
const HERO_AMBIENCE_TIERS = ['subtle', 'festive', 'winter'] as const
const HERO_RENDER_ENGINES = ['auto', 'force3d', 'fallback'] as const

/**
 * Validate a candidate hero-effects object from JSON or YAML.
 * @param value - candidate settings object.
 * @returns validated settings, or undefined when any required field is missing or invalid.
 */
export function parseHeroEffects(value: unknown): HeroEffectsSettings | undefined {
  if (!isRecord(value)) return undefined
  const {
    enabled, showWordmark, showGlow, showGarland, showSnow, locked,
    logoMode, randomLogoMode, logoSkin, randomLogoSkin, ambience, renderEngine,
  } = value
  if (typeof enabled !== 'boolean'
    || typeof showWordmark !== 'boolean'
    || typeof showGlow !== 'boolean'
    || typeof showGarland !== 'boolean'
    || typeof showSnow !== 'boolean'
    || typeof locked !== 'boolean'
    || (randomLogoMode !== undefined && typeof randomLogoMode !== 'boolean')
    || (randomLogoSkin !== undefined && typeof randomLogoSkin !== 'boolean')
    || typeof logoMode !== 'string' || !(HERO_LOGO_MODES as readonly string[]).includes(logoMode)
    || typeof logoSkin !== 'string' || !(HERO_LOGO_SKINS as readonly string[]).includes(logoSkin)
    || typeof ambience !== 'string' || !(HERO_AMBIENCE_TIERS as readonly string[]).includes(ambience)
    || typeof renderEngine !== 'string' || !(HERO_RENDER_ENGINES as readonly string[]).includes(renderEngine)) {
    return undefined
  }
  return {
    enabled,
    showWordmark,
    showGlow,
    showGarland,
    showSnow,
    locked,
    logoMode: logoMode as HeroEffectsSettings['logoMode'],
    randomLogoMode: randomLogoMode ?? false,
    logoSkin: logoSkin as HeroEffectsSettings['logoSkin'],
    randomLogoSkin: randomLogoSkin ?? false,
    ambience: ambience as HeroEffectsSettings['ambience'],
    renderEngine: renderEngine as HeroEffectsSettings['renderEngine'],
  }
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
  const settings: {
    tenantTemplate?: string
    luopanRecipients?: Record<string, LuopanRecipientConfig[]>
    reasoningEffort?: ReasoningEffort
    heroEffects?: HeroEffectsSettings
  } = {}
  if (typeof parsed.tenantTemplate === 'string') settings.tenantTemplate = parsed.tenantTemplate
  if (isReasoningEffort(parsed.reasoningEffort)) settings.reasoningEffort = parsed.reasoningEffort
  const parsedHeroEffects = parseHeroEffects(parsed.heroEffects)
  if (parsedHeroEffects !== undefined) settings.heroEffects = parsedHeroEffects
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

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_RENAME_RETRY_DELAYS_MS = [10, 20, 40, 60, 80, 100, 120] as const

function sleepSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Atomically write a UTF-8 file with Windows file-lock retry and staging cleanup.
 * @param target - destination absolute path.
 * @param content - full file content.
 * @param options - optional file mode, retry delays, and rename override for tests.
 */
export function writeFileAtomicSync(
  target: string,
  content: string,
  options?: {
    readonly mode?: number
    readonly retryDelaysMs?: readonly number[]
    readonly rename?: typeof renameSync
  },
): void {
  mkdirSync(dirname(target), { recursive: true })
  const staging = `${target}.${randomBytes(4).toString('hex')}.tmp`
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS
  const doRename = options?.rename ?? renameSync
  try {
    writeFileSync(staging, content, { mode: options?.mode ?? 0o600 })
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      try {
        doRename(staging, target)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        const delayMs = retryDelaysMs[attempt]
        if (code === undefined || !RETRYABLE_RENAME_CODES.has(code) || delayMs === undefined) {
          throw error
        }
        sleepSync(delayMs)
      }
    }
  } catch (error) {
    try {
      unlinkSync(staging)
    } catch (cleanupError) {
      // Best-effort cleanup of the unpublished temp file; the original write/rename error is rethrown below.
      void cleanupError
    }
    throw error
  }
}

/**
 * Persist the console settings, whole, through a rename so a reader never sees
 * a half-written file.
 * @param config - resolved deployment settings.
 * @param settings - the complete settings to store.
 */
export function saveConsoleSettings(config: GatewayConfig, settings: ConsoleSettings): void {
  const header = '# GENERATED by the DSH gateway admin console. Do not edit by hand.\n'
  writeFileAtomicSync(config.consoleSettingsFile, header + yaml.dump(settings, { lineWidth: 160, noRefs: true }), { mode: 0o600 })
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

/** Path of the generated live-reloading Cordis patch file for homepage effects. */
export function heroEffectsPatchFile(config: GatewayConfig): string {
  return join(dirname(config.consoleSettingsFile), 'hero-effects.cordis.patch.yml')
}

/** Effective hero-effect settings, defaulting to unloaded (`enabled: false`). */
export function effectiveHeroEffects(config: GatewayConfig): HeroEffectsSettings {
  return loadConsoleSettings(config).heroEffects ?? DEFAULT_HERO_EFFECTS
}

/** Render the Cordis patch YAML watched by `dsh-hmr` on running tenant backends. */
export function renderHeroEffectsPatch(settings: HeroEffectsSettings): string {
  const header = '# GENERATED by the DSH gateway admin console. Do not edit by hand.\n'
  if (!settings.enabled) return `${header}[]\n`
  const entries = [
    {
      insert: [
        {
          id: 'ui-hero-baoluo-3d',
          name: '@deepseek-ai/dsh-client-ui-hero-baoluo-3d',
          config: {
            showWordmark: settings.showWordmark,
            showGlow: settings.showGlow,
            showGarland: settings.showGarland,
            showSnow: settings.showSnow,
            locked: settings.locked,
            logoMode: settings.logoMode,
            randomLogoMode: settings.randomLogoMode,
            logoSkin: settings.logoSkin,
            randomLogoSkin: settings.randomLogoSkin,
            ambience: settings.ambience,
            renderEngine: settings.renderEngine,
          },
        },
      ],
    },
  ]
  return header + yaml.dump(entries, { lineWidth: 160, noRefs: true })
}

/** Atomically write `hero-effects.cordis.patch.yml` so running `dsh-hmr` tenants hot-reload safely. */
export function writeHeroEffectsPatchFile(config: GatewayConfig, settings: HeroEffectsSettings): void {
  writeFileAtomicSync(heroEffectsPatchFile(config), renderHeroEffectsPatch(settings), { mode: 0o600 })
}

/** Ensure `hero-effects.cordis.patch.yml` exists on disk and return its absolute path. */
export function ensureHeroEffectsPatchFile(config: GatewayConfig): string {
  const file = heroEffectsPatchFile(config)
  try {
    readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    writeHeroEffectsPatchFile(config, effectiveHeroEffects(config))
  }
  return file
}

/** Persist hero-effect settings in `console-settings.yaml` and update the live-watched patch file. */
export function setHeroEffects(config: GatewayConfig, next: HeroEffectsSettings | undefined): HeroEffectsSettings {
  const { heroEffects: _previous, ...rest } = loadConsoleSettings(config)
  saveConsoleSettings(config, {
    ...rest,
    ...next === undefined ? {} : { heroEffects: next },
  })
  const effective = next ?? DEFAULT_HERO_EFFECTS
  writeHeroEffectsPatchFile(config, effective)
  return effective
}
