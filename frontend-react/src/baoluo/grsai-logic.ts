/** Platform consumption helpers for the React console. No Vue coupling. */
import type {
  GrsaiDayRow,
  GrsaiStats,
  GrsaiTokenStatus,
  Member,
} from '../../../frontend/src/types'
import { dayOf } from './usage-logic'

export const GRSAI_MAX_SPAN_DAYS = 366
export const BINDING_TENANT_MAX = 64
export const BINDING_LABEL_MAX = 32
export const BINDING_NOTE_MAX = 200

export const CATEGORY_LABELS: Record<string, string> = {
  image: '图片',
  video: '视频',
  text: '文本',
  other: '其他',
}
export const categoryLabel = (id: string) => CATEGORY_LABELS[id] ?? CATEGORY_LABELS.other

export function formatCredits(value: number) {
  return Number.isFinite(value)
    ? value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
    : '未知'
}

export function formatYuanRef(credits: number, rate: number) {
  if (!Number.isFinite(credits)) return '未知'
  return '¥' + (credits / (rate || 20000)).toFixed(2)
}

export interface TrendDay {
  date: string
  label: string
  weekend: boolean
}

export function fillTrend(
  byDay: GrsaiDayRow[],
  days: TrendDay[],
  metric: 'consumedCredits' | 'yuan'
) {
  const map = new Map(byDay.map((row) => [row.date, row[metric]]))
  return days.map((day) => ({ ...day, value: map.get(day.date) ?? 0 }))
}

export interface TokenBanner {
  type: 'success' | 'warning' | 'error' | 'info'
  title: string
  showInput: boolean
}

export function tokenBanner(token: GrsaiTokenStatus): TokenBanner {
  const who = token.email ? `（${token.email}）` : ''
  switch (token.state) {
    case 'valid':
      return {
        type: 'success',
        title: `Token 有效，剩余 ${token.daysLeft ?? '—'} 天${who}`,
        showInput: false,
      }
    case 'expiring':
      return {
        type: 'warning',
        title: `Token 将在 ${token.daysLeft ?? '—'} 天后过期，建议尽快更新${who}`,
        showInput: false,
      }
    case 'expired':
      return {
        type: 'error',
        title: 'Token 已过期或登录态失效，请粘贴新 Token 恢复采集',
        showInput: true,
      }
    case 'missing':
      return {
        type: 'error',
        title: '还没有 Token，请粘贴 grsai Token（浏览器 localStorage 的 Token）',
        showInput: true,
      }
    case 'unconfigured':
      return {
        type: 'info',
        title: '未配置 grsai.token_file，无法保存 Token',
        showInput: false,
      }
    default:
      return {
        type: 'warning',
        title: '无法读取 Token 有效期，请确认 Token 是否正确',
        showInput: false,
      }
  }
}

export function bindingLabel(
  row: { tenant: string | null; label: string },
  members: Member[]
) {
  if (row.tenant)
    return members.find((member) => member.name === row.tenant)?.displayName || row.tenant
  return row.label || '未绑定'
}

export type CsvView = 'day' | 'model' | 'key' | 'tenant'

function csvCell(value: unknown) {
  const text = String(value ?? '')
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text
}

export function statsCsv(stats: GrsaiStats, view: CsvView, members: Member[]) {
  const rate = stats.creditsPerYuan
  let header: string[]
  let lines: (string | number)[][]
  if (view === 'day') {
    header = ['日期', '消费积分', '人民币(参考)', '任务数']
    lines = stats.byDay.map((row) => [
      row.date,
      row.consumedCredits,
      formatYuanRef(row.consumedCredits, rate),
      row.tasks,
    ])
  } else if (view === 'model') {
    header = ['模型', '分类', '消费积分', '人民币(参考)', '任务数', '占比%']
    lines = stats.byModel.map((row) => [
      row.model,
      categoryLabel(row.category),
      row.consumedCredits,
      formatYuanRef(row.consumedCredits, rate),
      row.tasks,
      row.sharePct,
    ])
  } else if (view === 'key') {
    header = ['API Key', '租户/标签', '消费积分', '人民币(参考)', '本地视频次数']
    lines = stats.byKey.map((row) => [
      row.apikey,
      bindingLabel(row, members),
      row.consumedCredits,
      formatYuanRef(row.consumedCredits, rate),
      row.videoTasks ?? 0,
    ])
  } else {
    header = ['租户/标签', '消费积分', '人民币(参考)', 'Key数']
    lines = stats.byTenant.map((row) => [
      row.group,
      row.consumedCredits,
      formatYuanRef(row.consumedCredits, rate),
      row.keys.length,
    ])
  }
  return (
    '\uFEFF' +
    [header, ...lines].map((line) => line.map(csvCell).join(',')).join('\r\n') +
    '\r\n'
  )
}

export interface BindingForm {
  apikey: string
  tenant: string
  label: string
  note: string
}

export function bindingDraft(
  apikey: string,
  bindings: { apikey: string; tenant: string | null; label: string; note: string }[]
): BindingForm {
  const existing = bindings.find((item) => item.apikey === apikey)
  return {
    apikey,
    tenant: existing?.tenant ?? '',
    label: existing?.label ?? '',
    note: existing?.note ?? '',
  }
}

export function validateBinding(form: BindingForm): string | null {
  const apikey = form.apikey.trim()
  const tenant = form.tenant.trim()
  const label = form.label.trim()
  const note = form.note.trim()
  if (!apikey) return '请选择要绑定的 API Key'
  if (tenant.length > BINDING_TENANT_MAX) return `租户名过长（≤${BINDING_TENANT_MAX}）`
  if (label.length > BINDING_LABEL_MAX) return `标签过长（≤${BINDING_LABEL_MAX}）`
  if (note.length > BINDING_NOTE_MAX) return `备注过长（≤${BINDING_NOTE_MAX}）`
  if (!tenant && !label) return '租户和标签至少填一项'
  return null
}

export function tokenWriteError(status: number, message: string) {
  if (status === 409)
    return message || 'Token 文件内容冲突，无法覆盖。请先核对现有文件后再保存。'
  if (status === 400) return message || 'Token 格式无效，请粘贴完整的三段式 JWT。'
  return message || '保存 Token 失败'
}

export function tokenStatusText(token: GrsaiTokenStatus) {
  const banner = tokenBanner(token)
  const extra = token.error ? ` · ${token.error}` : ''
  return banner.title + extra
}

export function beforeDataFloor(date: string, oldestCreateTs: number | null | undefined) {
  if (oldestCreateTs == null || oldestCreateTs <= 0) return false
  return date < dayOf(oldestCreateTs * 1000)
}

export const GRSAI_RANGES = [1, -1, 7, 14, 30, 90] as const

export function readGrsaiRange(raw: string | null) {
  const value = Number(raw ?? 30)
  return (GRSAI_RANGES as readonly number[]).includes(value) ? value : 30
}
