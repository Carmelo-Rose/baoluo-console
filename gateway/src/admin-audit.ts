/**
 * The admin console's append-only change log.
 *
 * Every role, entitlement and user change, and every issued login link, lands here. The reason it is a
 * separate file rather than a column on something is that the things it
 * records live in three different places — `users.yaml`, the generated role
 * overlays, and the console's own state — and the question an operator asks
 * afterwards ("who widened this, and when") spans all three.
 *
 * JSONL, appended, never rewritten: a log that can be edited in place is not
 * evidence of anything. A malformed line is skipped on read rather than
 * failing the whole read, so one bad append cannot hide the rest of the
 * history from the page that displays it.
 */

import { appendFileSync, closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import type { GatewayConfig } from './config.ts'

/** What kind of change one audit line records. */
export type AuditAction =
  | 'models.credential'
  | 'models.route'
  | 'models.selection'
  | 'models.credit-rates'
  | 'models.publish'
  | 'template.creator'
  /** A person's entitlement role changed. */
  | 'user.role'
  /** A person's password was reset. */
  | 'user.password'
  /** A person was added to users.yaml. */
  | 'user.create'
  /** A person's display name changed. */
  | 'user.profile'
  /** A one-time login link was issued for a person. */
  | 'user.link'
  /** A person and their tenant directory were deleted. */
  | 'user.delete'
  /** A role was created by copying another. */
  | 'role.create'
  /** A role's entitlements were rewritten. */
  | 'role.entitlements'
  /** A role's business features were switched on or off. */
  | 'role.features'
  /** Capability definitions were reconciled onto existing role grants. */
  | 'capabilities.reconcile'
  /** An operator confirmed a role's current capability grants and denials. */
  | 'role.capabilities-review'
  /** A role was deleted. */
  | 'role.delete'
  /** The tenant template directory was changed in the console. */
  | 'settings.template'
  /** A luopan lane's recipients were changed in the console. */
  | 'settings.luopan'
  /** Historical frozen reports were replayed for one recipient. */
  | 'luopan.backfill'
  | 'luopan.recovery'
  /** The non-administrator thinking effort was changed in the console. */
  | 'settings.reasoning'
  /** Homepage hero effects were changed in the console. */
  | 'settings.hero-effects'
  | 'settings.model-provider'
  /** A tenant backend was stopped so a change would take effect. */
  | 'tenant.restart'
  /** A feedback entry's triage status, tags, or remark changed in the console. */
  | 'feedback.triage'
  /** A product template's display name was set or restored. */
  | 'content.template-name'
  /** A product template shelf's heading was set or restored. */
  | 'content.shelf-name'
  | 'storage.action'

/** One recorded change. */
export interface AuditEntry {
  /** ISO 8601 timestamp of the change. */
  readonly ts: string
  /** Login name that made it. */
  readonly actor: string
  /** What kind of change it was. */
  readonly action: AuditAction
  /** The user or role it applied to. */
  readonly target: string
  /** One human sentence describing the change, shown verbatim in the console. */
  readonly summary: string
}

/**
 * Append one change to the audit log. Failures are swallowed on purpose: an
 * unwritable log must not turn an otherwise-successful permission change into
 * an error the operator cannot act on, and the write that mattered has already
 * happened by the time this is called.
 * @param config - resolved deployment settings.
 * @param entry - the change, without its timestamp.
 */
export function appendAudit(config: GatewayConfig, entry: Omit<AuditEntry, 'ts'>): void {
  const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`
  try {
    appendFileSync(config.auditFile, line, { mode: 0o600 })
  } catch (error) {
    console.error(`gateway admin: could not append to the audit log: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Record recovery evidence before releasing an unknown delivery. */
export function appendRecoveryAudit(config: GatewayConfig, entry: Omit<AuditEntry, 'ts'>): void {
  const fd = openSync(config.auditFile, 'a', 0o600)
  try {
    writeFileSync(fd, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`)
    fsyncSync(fd)
  } finally { closeSync(fd) }
}

/**
 * Read the most recent changes, newest first.
 * @param config - resolved deployment settings.
 * @param limit - how many entries to return at most.
 * @returns the entries, newest first; empty when the log does not exist yet.
 */
export function readAudit(config: GatewayConfig, limit = 200): AuditEntry[] {
  let content: string
  try {
    content = readFileSync(config.auditFile, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const entries: AuditEntry[] = []
  for (const line of content.split('\n').reverse()) {
    if (entries.length >= limit) break
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      // One truncated append must not hide every entry written before it.
      continue
    }
    if (typeof parsed !== 'object' || parsed === null) continue
    const { ts, actor, action, target, summary } = parsed as Partial<AuditEntry>
    if (typeof ts !== 'string' || typeof actor !== 'string' || typeof action !== 'string') continue
    entries.push({ ts, actor, action, target: target ?? '', summary: summary ?? '' })
  }
  return entries
}
