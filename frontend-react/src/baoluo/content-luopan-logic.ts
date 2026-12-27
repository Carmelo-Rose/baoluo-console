import type { Recipient } from '../../../shared/baoluo/types'

export const PICKS_LANE = 'picks'
export const DEFAULT_WORKSPACE = '罗盘报告'
export const UNSAVED_BACKFILL_HINT = '请先保存或撤销收件人修改，再补发报告。'
export const BACKFILL_LOST_HINT =
  '任务已失效，可能是网关重启。请核对用户报告后再次补发；已有报告不会重复添加。'
export const FINGERPRINT_STALE_HINT = '预览已失效，请重新预览后再补发。'

const WORKSPACE_FORBIDDEN = /[\\/:*?"<>|]/u

export function cloneRecipients(rows: readonly Recipient[]): Recipient[] {
  return rows.map((row) => ({
    user: row.user,
    workspaceName: row.workspaceName,
  }))
}

export function recipientsSignature(rows: readonly Recipient[]): string {
  return JSON.stringify(
    rows.map((row) => ({
      user: row.user,
      workspaceName: row.workspaceName,
    }))
  )
}

export function laneDirty(
  draft: readonly Recipient[] | undefined,
  base: string | undefined
): boolean {
  return recipientsSignature(draft || []) !== (base || '[]')
}

export function anyLaneDirty(
  drafts: Record<string, Recipient[]>,
  bases: Record<string, string>
): boolean {
  return Object.keys(drafts).some((name) => laneDirty(drafts[name], bases[name]))
}

export function workspaceNameError(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return ''
  if (trimmed === '.' || trimmed === '..')
    return '工作区名不能是 . 或 ..。'
  if (WORKSPACE_FORBIDDEN.test(trimmed))
    return '工作区名不能含 \\ / : * ? " < > |。'
  return ''
}

export function validateRecipients(rows: readonly Recipient[]): string {
  const seen = new Set<string>()
  for (const [index, row] of rows.entries()) {
    if (!row.user.trim()) return `请选择第 ${index + 1} 位收件人。`
    if (seen.has(row.user)) return `${row.user} 在同一线路中重复了。`
    seen.add(row.user)
    const workspaceError = workspaceNameError(row.workspaceName)
    if (workspaceError) return `第 ${index + 1} 位收件人：${workspaceError}`
  }
  return ''
}

export function isPicksLane(name: string): boolean {
  return name === PICKS_LANE
}

export function eligibleSavedRecipients(
  saved: readonly Recipient[],
  registered: ReadonlySet<string>
): Recipient[] {
  return saved.filter((row) => registered.has(row.user))
}

export function backfillBlockReason(options: {
  lane: string
  dirty: boolean
  eligibleCount: number
}): string {
  if (isPicksLane(options.lane)) return 'AI 选品线路不支持补发历史报告。'
  if (options.dirty) return UNSAVED_BACKFILL_HINT
  if (options.eligibleCount === 0) return '请先添加并保存已注册的收件人。'
  return ''
}

export function fingerprintError(message: string): string {
  return /预览已失效|fingerprint/i.test(message)
    ? FINGERPRINT_STALE_HINT
    : message
}

export function restartNotice(users: readonly string[]): string {
  if (!users.length) return ''
  return `${users.join('、')} 的报告范围需要重启后端后更新`
}

export type BackfillPreview = {
  user: string
  lane: string
  startDate: string
  endDate: string
  total: number
  fingerprint: string
}

export type BackfillResultItem = {
  batchId: string
  beijingTime: string
  status: 'delivered' | 'duplicate' | 'failed'
  error?: string
}

export type BackfillJob = {
  id: string
  user: string
  lane: string
  startDate: string
  endDate: string
  status: 'running' | 'completed'
  counts: { delivered: number; duplicate: number; failed: number }
  results: BackfillResultItem[]
}

export type BatchPreviewRow = {
  user: string
  preview?: BackfillPreview
  error?: string
}

export function summarizeBatchPreview(rows: readonly BatchPreviewRow[]): {
  ready: number
  empty: number
  failed: number
} {
  return {
    ready: rows.filter((row) => row.preview && row.preview.total > 0).length,
    empty: rows.filter((row) => row.preview && row.preview.total === 0).length,
    failed: rows.filter((row) => row.error).length,
  }
}
