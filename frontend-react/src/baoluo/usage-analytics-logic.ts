/**
 * Product analytics helpers for the usage page.
 * Figures come from `/api/usage/analytics`. Cost columns stay independent.
 */
import { formatCount, formatYuan } from './usage-logic'

export const ANALYTICS_EMPTY_HINT = '埋点数据尚未产生'
export const SAMPLE_PERCENT_MIN = 5
export const ENTRY_ACTION_NOTE =
  '入口操作仅覆盖模板卡/管理模板/历史，不作为漏斗第一步分母'
export const FUNNEL_JOB_NOTE = '按可关联 job_id 的任务计算'
export const RESULT_ACTION_NOTE =
  '下载、重新编辑等结果使用动作。勾选与清除选择不计入「结果被使用」。'
export const NON_USAGE_RESULT_ACTIONS = [
  'toggle_select',
  'batch_clear_selection',
] as const
export const COST_COMPARE_FALLBACK_NOTE =
  '生图费用估算与 grsai 平台参考金额口径不同，两个字段独立展示，绝不相加。'
export const GRSAI_PAGE_PATH = '/baoluo/grsai'

export type RetentionStatus = 'new' | 'continuing' | 'returning' | 'silent'

export const RETENTION_STATUSES: RetentionStatus[] = [
  'new',
  'continuing',
  'returning',
  'silent',
]

export const RETENTION_LABELS: Record<RetentionStatus, string> = {
  new: '新活跃',
  continuing: '持续活跃',
  returning: '回流',
  silent: '沉默',
}

const ENTRY_ACTION_LABELS: Record<string, string> = {
  template_card: '模板卡',
  manage_templates: '管理模板',
  history: '历史',
}

const RESULT_ACTION_LABELS: Record<string, string> = {
  download: '下载',
  reedit: '重新编辑',
  edit: '编辑',
  open: '查看原图',
  regenerate: '重新生成',
  save_template: '保存模板',
  'save-template': '保存模板',
  toggle_select: '勾选',
  batch_clear_selection: '清除选择',
}

export interface AnalyticsRange {
  start: string
  end: string
  days: number
  timeZone: string
}

export interface AnalyticsSources {
  hasAnalyticsData: boolean
  lastSyncedAt?: number | null
  coveredTenants?: number
  tenantsWithAnalytics?: number
  tenantsMissingAnalytics?: number
  configured?: boolean
  error?: string
}

export interface RetentionSummary {
  new: number
  continuing: number
  returning: number
  silent: number
  labels?: Partial<Record<RetentionStatus, string>>
}

export interface RetentionCohortPeriod {
  weekIndex: number
  weekStart: string
  retained: number
  rate: number | null
}

export interface RetentionCohort {
  cohortWeek: string
  size: number
  periods: RetentionCohortPeriod[]
}

export interface RetentionMember {
  user: string
  status: RetentionStatus | string
  statusLabel: string
  firstActiveDay?: string | null
  lastActiveDay?: string | null
  activeDays?: number
}

export interface RetentionReport {
  window?: {
    start: string
    end: string
    previousStart: string
    previousEnd: string
  }
  summary: RetentionSummary
  cohorts: RetentionCohort[]
  members: RetentionMember[]
}

export interface AdoptionAction {
  action: string | null
  label: string
  users: number
  events: number
}

export interface AdoptionFeature {
  feature: string
  label: string
  registered: boolean
  funnel: boolean
  users: number
  events: number
  actions: AdoptionAction[]
}

export interface AdoptionReport {
  registry?: {
    feature: string
    label: string
    actions: string[]
    funnel: boolean
  }[]
  features: AdoptionFeature[]
}

export interface FunnelStep {
  id: string
  event: string
  label: string
  jobs: number
  events: number
  users: number
  linkedJobs?: number
  unlinkedEvents?: number
}

export interface FunnelActionRow {
  action: string
  count: number
  users: number
}

export interface ImageGenFunnel {
  steps: FunnelStep[]
  conversion: {
    submitToCompleted: number | null
    completedToResultUsed: number | null
    submitToResultUsed: number | null
  }
  entryActions: FunnelActionRow[]
  resultActions: FunnelActionRow[]
  jobLinked: {
    submitted: number
    completed: number
    resultUsed: number
  }
}

export interface CostSide {
  label: string
  caption?: string
  available?: boolean
  totalYuan: number | null
  unpricedModels?: number
  creditsPerYuan?: number | null
}

export interface CostDayRow {
  date: string
  imageEstimateYuan: number | null
  grsaiReferenceYuan: number | null
}

export interface CostModelRow {
  model: string
  imageEstimateYuan: number | null
  grsaiReferenceYuan: number | null
}

export interface CostCompare {
  note: string
  imageEstimate: CostSide
  grsaiReference: CostSide
  byDay: CostDayRow[]
  byModel: CostModelRow[]
  totals?: {
    imageEstimateYuan: number | null
    grsaiReferenceYuan: number | null
  }
}

export interface AnalyticsMember {
  user: string
  hasAnalyticsData: boolean
  retentionStatus: RetentionStatus | string
  retentionStatusLabel: string
  firstActiveDay?: string | null
  lastActiveDay?: string | null
  activeDays?: number
  adoption: AdoptionFeature[]
  funnel: ImageGenFunnel
}

export interface UsageAnalyticsReport {
  range: AnalyticsRange
  sources: AnalyticsSources
  retention: RetentionReport
  adoption: AdoptionReport
  funnel: { imageGen: ImageGenFunnel }
  costs: CostCompare
  members: AnalyticsMember[]
}

export function analyticsRangeQuery(days: { date: string }[]) {
  if (!days.length) return ''
  return `start=${days[0].date}&end=${days[days.length - 1].date}`
}

export function hasAnalyticsData(
  report: UsageAnalyticsReport | null | undefined
) {
  return report?.sources?.hasAnalyticsData === true
}

export function retentionStatusLabel(
  status: string | null | undefined,
  labels?: Partial<Record<string, string>>
) {
  if (!status) return '—'
  if (labels?.[status]) return labels[status] as string
  if (status in RETENTION_LABELS)
    return RETENTION_LABELS[status as RetentionStatus]
  return status
}

export function retentionSampleSize(summary: RetentionSummary | undefined) {
  if (!summary) return 0
  return (
    (summary.new || 0) +
    (summary.continuing || 0) +
    (summary.returning || 0) +
    (summary.silent || 0)
  )
}

export function showRetentionPercent(sample: number) {
  return Number.isFinite(sample) && sample >= SAMPLE_PERCENT_MIN
}

export function formatRetentionValue(count: number, sample: number) {
  const people = `${formatCount(count)} 人`
  if (!showRetentionPercent(sample) || sample <= 0) return people
  const pct = ((count / sample) * 100).toFixed(1).replace(/\.0$/, '')
  return `${people} · ${pct}%`
}

export function formatCohortCell(
  retained: number,
  size: number,
  rate: number | null
) {
  if (!showRetentionPercent(size)) return `${formatCount(retained)} 人`
  if (rate === null || !Number.isFinite(rate)) return '—'
  return `${formatCount(retained)} 人 · ${(rate * 100).toFixed(1).replace(/\.0$/, '')}%`
}

export function featureDisplayName(
  feature: Pick<AdoptionFeature, 'feature' | 'label' | 'registered'>
) {
  if (feature.registered && feature.label) return feature.label
  return feature.feature
}

export function formatConversion(rate: number | null | undefined) {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—'
  return (rate * 100).toFixed(1).replace(/\.0$/, '') + '%'
}

export function formatYuanValue(yuan: number | null | undefined) {
  if (yuan === null || yuan === undefined || !Number.isFinite(yuan)) return '—'
  return formatYuan(Math.round(yuan * 1000))
}

export function costNote(costs: CostCompare | null | undefined) {
  return costs?.note?.trim() || COST_COMPARE_FALLBACK_NOTE
}

/** Independent cost columns. Never add or subtract the two amounts. */
export function costCompareColumns(costs: CostCompare | null | undefined) {
  return [
    {
      id: 'imageEstimate' as const,
      label: costs?.imageEstimate?.label || '生图费用估算',
      caption:
        costs?.imageEstimate?.caption ||
        '按出图单价估算，与平台消费参考金额口径不同',
      totalYuan: costs?.imageEstimate?.totalYuan ?? null,
      available: costs?.imageEstimate?.available !== false,
    },
    {
      id: 'grsaiReference' as const,
      label: costs?.grsaiReference?.label || 'grsai 平台参考金额',
      caption:
        costs?.grsaiReference?.caption ||
        '来自现有平台消费日汇总，按积分折算人民币',
      totalYuan: costs?.grsaiReference?.totalYuan ?? null,
      available: costs?.grsaiReference?.available !== false,
    },
  ]
}

export function actionDisplayName(action: string, kind: 'entry' | 'result') {
  const table = kind === 'entry' ? ENTRY_ACTION_LABELS : RESULT_ACTION_LABELS
  return table[action] || action || '未知'
}

export function isNonUsageResultAction(action: string | null | undefined) {
  return (
    action === 'toggle_select' || action === 'batch_clear_selection'
  )
}

export function resultUsageActions(rows: FunnelActionRow[] | undefined) {
  return (rows ?? []).filter((item) => !isNonUsageResultAction(item.action))
}

export function actionShareItems(
  rows: FunnelActionRow[] | undefined,
  kind: 'entry' | 'result'
) {
  const list = kind === 'result' ? resultUsageActions(rows) : (rows ?? [])
  const sum = list.reduce((total, item) => total + item.count, 0)
  return list.map((item) => ({
    id: item.action,
    label: actionDisplayName(item.action, kind),
    count: item.count,
    users: item.users,
    pct: sum > 0 ? (item.count / sum) * 100 : 0,
  }))
}

export function adoptionActionLabel(action: {
  action: string | null
  label: string
}) {
  if (isNonUsageResultAction(action.action)) {
    return actionDisplayName(action.action || '', 'result')
  }
  return action.label || action.action || '未知'
}

export function funnelSampleSize(funnel: ImageGenFunnel | undefined) {
  const submit = funnel?.steps?.find((step) => step.id === 'submit')
  return submit?.jobs ?? submit?.events ?? 0
}

export function showFunnelConversion(funnel: ImageGenFunnel | undefined) {
  return funnelSampleSize(funnel) >= SAMPLE_PERCENT_MIN
}

export function memberAnalytics(
  report: UsageAnalyticsReport | null | undefined,
  user: string
) {
  return report?.members?.find((item) => item.user === user) ?? null
}

export function adoptionRows(features: AdoptionFeature[] | undefined) {
  return [...(features ?? [])].sort((a, b) => {
    if (a.registered !== b.registered) return a.registered ? -1 : 1
    return (
      b.users - a.users ||
      b.events - a.events ||
      a.feature.localeCompare(b.feature)
    )
  })
}

export function emptyImageGenFunnel(): ImageGenFunnel {
  return {
    steps: [
      {
        id: 'submit',
        event: 'image_gen.submit',
        label: '提交',
        jobs: 0,
        events: 0,
        users: 0,
      },
      {
        id: 'completed',
        event: 'image_gen.completed',
        label: '完成',
        jobs: 0,
        events: 0,
        users: 0,
      },
      {
        id: 'resultUsed',
        event: 'image_gen.result_action',
        label: '结果被使用',
        jobs: 0,
        events: 0,
        users: 0,
      },
    ],
    conversion: {
      submitToCompleted: null,
      completedToResultUsed: null,
      submitToResultUsed: null,
    },
    entryActions: [],
    resultActions: [],
    jobLinked: { submitted: 0, completed: 0, resultUsed: 0 },
  }
}
