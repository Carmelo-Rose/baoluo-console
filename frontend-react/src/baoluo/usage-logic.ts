/**
 * Tenant usage aggregation for the React console.
 * Ported from the Vue helper and kept free of Vue/UI coupling.
 * All figures come from `/api/usage` daily buckets (Asia/Shanghai).
 */
import type {
  Member,
  UsageCounters,
  UsageReportData,
  UsageTenant,
} from '../../../frontend/src/types'

const DAY_MS = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000

export interface FeatureInfo {
  label: string
  biz?: boolean
}

export const FEATURES: Record<string, FeatureInfo> = {
  image2: { label: 'Image2 生图', biz: true },
  product_set: { label: '商品套图', biz: true },
  generate_video: { label: '视频生成', biz: true },
  generate_image: { label: '对话生图', biz: true },
  script_cut: { label: '文案剪辑', biz: true },
  video_to_prompt: { label: '视频反推', biz: true },
  image_to_prompt: { label: '图片反推', biz: true },
  alibaba_catalog: { label: '1688 选品', biz: true },
  dewu_sourcing_run: { label: '得物比价', biz: true },
  dewu_image_search: { label: '得物以图搜款', biz: true },
  luopan_events: { label: '罗盘·事件', biz: true },
  luopan_product: { label: '罗盘·商品', biz: true },
  luopan_runs: { label: '罗盘·采集记录', biz: true },
  luopan_candidates: { label: '罗盘·候选', biz: true },
  luopan_board: { label: '罗盘·看板', biz: true },
  read: { label: '读文件' },
  write: { label: '写文件' },
  edit: { label: '改文件' },
  glob: { label: '查找文件' },
  grep: { label: '搜索内容' },
  pwsh: { label: '执行命令' },
  read_image: { label: '看图' },
  web_search: { label: '联网搜索' },
  web_fetch: { label: '读网页' },
  ask_user_question: { label: '向用户提问' },
  todo_write: { label: '待办清单' },
  job_output: { label: '后台任务·输出' },
  job_list: { label: '后台任务·列表' },
  job_kill: { label: '后台任务·停止' },
}

export const featureLabel = (id: string) => FEATURES[id]?.label ?? id

export const COUNTER_KEYS: (keyof UsageCounters)[] = [
  'sessions',
  'forks',
  'subagentSessions',
  'userMessages',
  'turns',
  'toolCalls',
  'toolErrors',
  'image2Jobs',
  'image2Images',
  'image2Failed',
  'productOk',
  'productFailed',
  'productOther',
  'scriptCutTasks',
]

const UI_ACTION_LABELS: Record<string, string> = {
  'image2/storyboard': '图片生成 · 分镜',
  'image2/retry': '图片生成 · 重试',
  'image2/edit': '图片生成 · 编辑',
  'image2/download': '图片生成 · 下载',
  'image2/reference': '图片生成 · 参考图',
  'image2/open': '图片生成 · 查看原图',
  'image2/regenerate': '图片生成 · 重新生成',
  'image2/save-template': '图片生成 · 保存模板',
  'image2/aspect-ratio': '图片生成 · 画面比例',
  'product-pipeline/retry': '商品套图 · 重试失败图',
  'product-pipeline/download': '商品套图 · 下载',
  'product-compliance/open': '商品合规 · 打开报告',
  'product-compliance/retry': '商品合规 · 重新读取',
  'dewu-sourcing/open': '得物选品 · 打开结果',
  'generate-video/edit': '视频生成 · 重新编辑',
  'generate-video/download': '视频生成 · 下载',
  'script-cut/open': '口播剪辑 · 打开审阅',
  'script-cut/retry': '口播剪辑 · 重试',
  'luopan/open': '罗盘 · 查看图片',
  'luopan-report/open': '罗盘日报 · 打开报告',
  'luopan-report/zoom': '罗盘日报 · 放大',
  'inventory-reconciliation/reconcile': '库存对账 · 开始核对',
  'inventory-reconciliation/download': '库存对账 · 下载结果',
}

export function uiActionLabel(id: string) {
  const known = UI_ACTION_LABELS[id]
  if (known) return known
  const slash = id.indexOf('/')
  return slash > 0 ? id.slice(0, slash) + ' · ' + id.slice(slash + 1) : id
}

export function dayOf(ms: number) {
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
}

export function rangeDays(generatedAt: number, span: number) {
  return Array.from({ length: span }, (_, i) => {
    const ms = generatedAt - (span - 1 - i) * DAY_MS
    const date = dayOf(ms)
    const weekday = new Date(ms + SHANGHAI_OFFSET_MS).getUTCDay()
    return {
      date,
      label: Number(date.slice(5, 7)) + '/' + Number(date.slice(8, 10)),
      weekend: weekday === 0 || weekday === 6,
    }
  })
}

export function presetDays(generatedAt: number, span: number) {
  if (span === -1) return rangeDays(generatedAt - DAY_MS, 1)
  return rangeDays(generatedAt, Math.max(1, span))
}

export function presetLabel(span: number) {
  if (span === 1) return '今日'
  if (span === -1) return '昨天'
  return span + '天'
}

export function previousDays<D extends { date: string }>(days: D[]) {
  if (!days.length) return []
  return rangeDays(
    Date.parse(days[0].date + 'T12:00:00+08:00') - DAY_MS,
    days.length
  )
}

export function previousAvailable(span: number, windowDays: number) {
  return span >= 1 && windowDays >= span * 2
}

export function safeRate(part: number, total: number): number | null {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0)
    return null
  return part / total
}

export function formatRate(part: number, total: number) {
  const value = safeRate(part, total)
  if (value === null) return '—'
  return (value * 100).toFixed(1).replace(/\.0$/, '') + '%'
}

export function formatCount(value: number) {
  return Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—'
}

export interface CompareDelta {
  text: string
  tone: 'up' | 'down' | 'flat' | 'none'
  pct: number | null
}

/** Absolute change under 0.5% is flat. A zero previous window never becomes infinity. */
export function compareDelta(
  current: number,
  previous: number | null
): CompareDelta {
  if (
    previous === null ||
    !Number.isFinite(previous) ||
    !Number.isFinite(current)
  ) {
    return { text: '无环比', tone: 'none', pct: null }
  }
  if (previous === 0) {
    return current === 0
      ? { text: '较前一段持平', tone: 'flat', pct: 0 }
      : { text: '前一段为 0', tone: 'none', pct: null }
  }
  const pct = ((current - previous) / Math.abs(previous)) * 100
  if (Math.abs(pct) < 0.5) return { text: '较前一段持平', tone: 'flat', pct: 0 }
  const rounded = pct < 0 ? -Math.round(-pct) : Math.round(pct)
  return {
    text: `较前一段 ${rounded > 0 ? '+' : ''}${rounded}%`,
    tone: rounded > 0 ? 'up' : 'down',
    pct: rounded,
  }
}

export interface FeatureTotal {
  count: number
  errors: number
}

export interface TenantRow extends UsageCounters {
  user: string
  name: string
  role: string
  hasData: boolean
  imageCountsVerified: boolean
  activeDays: number
  firstActive: number | null
  lastActive: number | null
  rangeLastActive: number | null
  uiClicks: number
  features: Map<string, FeatureTotal>
  top: string[]
  uiTop: string[]
}

export function rangeLastActive(
  tenant:
    | {
        totals: { lastActive: number | null }
        days: { date: string; active: boolean }[]
      }
    | undefined,
  dates: Set<string>
) {
  if (!tenant) return null
  let latest: string | null = null
  for (const day of tenant.days) {
    if (!dates.has(day.date) || !day.active) continue
    if (latest === null || day.date > latest) latest = day.date
  }
  if (!latest) return null
  const exact = tenant.totals.lastActive
  if (exact !== null && dayOf(exact) === latest) return exact
  return Date.parse(latest + 'T12:00:00+08:00')
}

export function lastActiveText(lastActive: number | null, now: number) {
  if (lastActive === null) return '无记录'
  const days = Math.round(
    (Date.parse(dayOf(now)) - Date.parse(dayOf(lastActive))) / DAY_MS
  )
  if (days <= 0)
    return (
      '今天 ' +
      new Date(lastActive + SHANGHAI_OFFSET_MS).toISOString().slice(11, 16)
    )
  return days === 1 ? '昨天' : days + ' 天前'
}

export function rangeLastActiveText(
  active: number | null,
  hasData: boolean,
  now: number
) {
  if (!hasData) return '无数据'
  if (active === null) return '所选时间内无'
  return lastActiveText(active, now)
}

export function formatMs(ms: number | null | undefined) {
  if (!ms) return '—'
  return new Date(ms + SHANGHAI_OFFSET_MS)
    .toISOString()
    .slice(5, 16)
    .replace('T', ' ')
}

function emptyCounters(): UsageCounters {
  return Object.fromEntries(
    COUNTER_KEYS.map((key) => [key, 0])
  ) as unknown as UsageCounters
}

export function tenantRows(
  report: UsageReportData,
  dates: Set<string>,
  members: Member[]
): TenantRow[] {
  const people = new Map(members.map((member) => [member.name, member]))
  const tenants = new Map<string, UsageTenant | undefined>(
    report.tenants.map((tenant) => [tenant.user, tenant])
  )
  for (const member of members)
    if (!tenants.has(member.name)) tenants.set(member.name, undefined)
  return [...tenants].map(([user, tenant]) => {
    const row: TenantRow = {
      ...emptyCounters(),
      user,
      name: people.get(user)?.displayName || user,
      role: people.get(user)?.role || '—',
      hasData: tenant !== undefined,
      activeDays: 0,
      firstActive: tenant?.totals.firstActive ?? null,
      lastActive: tenant?.totals.lastActive ?? null,
      imageCountsVerified: Object.hasOwn(
        report.categories,
        'image2ModelImagesMissing'
      ),
      rangeLastActive: rangeLastActive(tenant, dates),
      uiClicks: 0,
      features: new Map(),
      top: [],
      uiTop: [],
    }
    for (const day of tenant?.days ?? []) {
      if (!dates.has(day.date)) continue
      for (const key of COUNTER_KEYS) row[key] += day[key]
      if (day.active) row.activeDays++
      for (const [category, feature, count, errors] of day.features) {
        const key = category + '\u0000' + feature
        const total = row.features.get(key) ?? { count: 0, errors: 0 }
        total.count += count
        total.errors += errors
        row.features.set(key, total)
        if (category === 'ui') row.uiClicks += count
      }
    }
    row.top = rankByKind([row], 'tool', 3)
      .concat(rankByKind([row], 'skill', 3))
      .slice(0, 3)
      .map((item) => item.label)
    row.uiTop = rankByKind([row], 'ui', 3).map((item) => item.label)
    return row
  })
}

export type RankKind = 'tool' | 'skill' | 'ui' | 'model' | 'image2Model'

export interface RankItem {
  id: string
  label: string
  category: string
  count: number
  errors: number
  tenants: number
  rate: number | null
  pct: number
}

function rankLabel(kind: RankKind, id: string) {
  if (kind === 'ui') return uiActionLabel(id)
  if (kind === 'tool' || kind === 'skill')
    return kind === 'skill' ? id : featureLabel(id)
  return id || '未知'
}

/** Rank one scanner category. Image2 model jobs keep their own list. */
export function rankByKind(
  rows: TenantRow[],
  kind: RankKind,
  limit = 12
): RankItem[] {
  const items = new Map<string, RankItem>()
  for (const row of rows) {
    const seen = new Set<string>()
    for (const [key, total] of row.features) {
      const [category, feature] = key.split('\u0000') as [string, string]
      if (category !== kind || total.count <= 0) continue
      const id = feature || '?'
      const item = items.get(id) ?? {
        id,
        label: rankLabel(kind, id),
        category: kind,
        count: 0,
        errors: 0,
        tenants: 0,
        rate: null,
        pct: 0,
      }
      item.count += total.count
      item.errors += total.errors
      if (!seen.has(id)) {
        item.tenants++
        seen.add(id)
      }
      items.set(id, item)
    }
  }
  const list = [...items.values()].sort(
    (a, b) => b.count - a.count || a.id.localeCompare(b.id)
  )
  const sum = list.reduce((total, item) => total + item.count, 0) || 1
  return list.slice(0, limit).map((item) => ({
    ...item,
    rate: safeRate(item.errors, item.count),
    pct: (item.count / sum) * 100,
  }))
}

export interface ShareItem {
  id: string
  label: string
  count: number
  errors: number
  pct: number
}

export function categoryShare(
  rows: TenantRow[],
  category: string,
  labelOf: (id: string) => string = (id) => id || '未知'
): ShareItem[] {
  const counts = new Map<string, { count: number; errors: number }>()
  for (const row of rows) {
    for (const [key, total] of row.features) {
      const [kind, feature] = key.split('\u0000') as [string, string]
      if (kind !== category) continue
      const id = feature || '?'
      const item = counts.get(id) ?? { count: 0, errors: 0 }
      item.count += total.count
      item.errors += total.errors
      counts.set(id, item)
    }
  }
  const sum = [...counts.values()].reduce(
    (total, item) => total + item.count,
    0
  )
  return [...counts]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .map(([id, item]) => ({
      id,
      label: labelOf(id),
      count: item.count,
      errors: item.errors,
      pct: sum > 0 ? (item.count / sum) * 100 : 0,
    }))
}

export function modelShare(rows: TenantRow[]): ShareItem[] {
  return categoryShare(rows, 'model')
}

export function topShareText(items: ShareItem[], limit = 2) {
  if (!items.length) return '—'
  return items
    .slice(0, limit)
    .map((item) => `${item.label} ${Math.round(item.pct)}%`)
    .join(' · ')
}

/** Yuan per successful image, in milli-yuan (0.022 yuan = 22). */
export const IMAGE_CALL_PRICE_MILLI: Record<string, number> = {
  'gpt-image-2': 30,
  'gpt-image-2.5': 30,
  'gpt-image-2.6': 30,
  'gpt-image-2.5-flare': 100,
  'gpt-image-2.6-flare': 100,
  'gpt-image-2-vip': 100,
  'gpt-image-2.5-sunburst': 120,
  'gpt-image-2.6-sunburst': 120,
  'nano-banana-2': 60,
  'nano-banana-2.1': 60,
  'nano-banana-3': 70,
  'nano-banana-2-lite': 22,
  'nano-banana-fast': 22,
  'nano-banana-pro': 90,
  'nano-banana-2-cl': 300,
  'nano-banana-2-2k-cl': 450,
  'nano-banana-pro-cl': 500,
  'nano-banana-2-4k-cl': 650,
  'nano-banana-pro-4k-vip': 900,
}

export interface ImageModelUsage {
  model: string
  jobs: number
  images: number | null
  amount: number | null
}

/** At least two decimal places, and a third only when the milli-yuan remainder needs it. */
export function formatYuan(milli: number) {
  return '¥' + (milli / 1000).toFixed(3).replace(/(\.\d\d)0$/, '$1')
}

export const IMAGE_COST_CAPTION =
  '生图费用估算（按出图单价估算，与平台消费参考金额口径不同）'

export interface ImageCostSummary {
  total: number | null
  unpriced: number
}

export function imageCostSummary(models: ImageModelUsage[]): ImageCostSummary {
  const priced = models.filter((item) => item.amount !== null)
  return {
    total: priced.length
      ? priced.reduce((sum, item) => sum + (item.amount ?? 0), 0)
      : models.length
        ? null
        : 0,
    unpriced: models.filter((item) => item.amount === null).length,
  }
}

export function imageModelUsage(row: TenantRow): ImageModelUsage[] {
  const models = new Map<
    string,
    {
      model: string
      jobs: number
      images: number
      hasImages: boolean
      missing: boolean
    }
  >()
  for (const [key, total] of row.features) {
    const [category, feature] = key.split('\u0000') as [string, string]
    if (
      category !== 'image2Model' &&
      category !== 'image2ModelImages' &&
      category !== 'image2ModelImagesMissing'
    )
      continue
    const model = feature === '?' || !feature ? '未知模型' : feature
    const item = models.get(model) ?? {
      model,
      jobs: 0,
      images: 0,
      hasImages: false,
      missing: false,
    }
    if (category === 'image2Model') item.jobs += total.count
    else if (category === 'image2ModelImages') {
      item.images += total.count
      item.hasImages = true
    } else if (total.count > 0) item.missing = true
    models.set(model, item)
  }
  return [...models.values()]
    .filter((item) => item.jobs > 0)
    .map((item) => {
      const unit = IMAGE_CALL_PRICE_MILLI[item.model]
      const images =
        row.imageCountsVerified && item.hasImages && !item.missing
          ? item.images
          : null
      // Layer splitting is recorded as an operation and is priced per task.
      const perJob = item.model.startsWith('nano-banana-3 图层拆分 · ')
      const quantity = perJob ? item.jobs : images
      return {
        model: item.model,
        jobs: item.jobs,
        images,
        amount:
          unit === undefined || quantity === null ? null : quantity * unit,
      }
    })
    .sort((a, b) => b.jobs - a.jobs || a.model.localeCompare(b.model, 'en'))
}

export interface SiteTotals {
  active: number
  opened: number
  sessions: number
  turns: number
  toolCalls: number
  toolErrors: number
  image2Jobs: number
  image2Images: number
  image2Failed: number
  productOk: number
  productFailed: number
  productOther: number
  scriptCutTasks: number
}

export function siteTotals(rows: TenantRow[]): SiteTotals {
  const opened = rows.filter((row) => row.hasData)
  const add = (key: keyof UsageCounters) =>
    rows.reduce((total, row) => total + row[key], 0)
  return {
    active: opened.filter((row) => row.activeDays > 0).length,
    opened: opened.length,
    sessions: add('sessions'),
    turns: add('turns'),
    toolCalls: add('toolCalls'),
    toolErrors: add('toolErrors'),
    image2Jobs: add('image2Jobs'),
    image2Images: add('image2Images'),
    image2Failed: add('image2Failed'),
    productOk: add('productOk'),
    productFailed: add('productFailed'),
    productOther: add('productOther'),
    scriptCutTasks: add('scriptCutTasks'),
  }
}

export type TrendMetric =
  | 'active'
  | 'turns'
  | 'image2Images'
  | 'image2Failed'
  | 'toolCalls'
  | 'toolErrors'

export interface TrendPoint {
  date: string
  label: string
  weekend: boolean
  active: number
  turns: number
  image2Images: number
  image2Failed: number
  toolCalls: number
  toolErrors: number
}

export function dailyTrend(
  report: UsageReportData,
  days: { date: string; label: string; weekend: boolean }[],
  user?: string
): TrendPoint[] {
  const points = days.map((day) => ({
    ...day,
    active: 0,
    turns: 0,
    image2Images: 0,
    image2Failed: 0,
    toolCalls: 0,
    toolErrors: 0,
  }))
  const byDate = new Map(points.map((point) => [point.date, point]))
  for (const tenant of report.tenants) {
    if (user && tenant.user !== user) continue
    for (const day of tenant.days) {
      const point = byDate.get(day.date)
      if (!point) continue
      if (day.active) point.active += 1
      point.turns += day.turns
      point.image2Images += day.image2Images
      point.image2Failed += day.image2Failed
      point.toolCalls += day.toolCalls
      point.toolErrors += day.toolErrors
    }
  }
  return points
}

export type MemberFocus = 'all' | 'silent' | 'errors'

/** Silent: has a data directory but no active day in the selected range. */
export function isSilentMember(row: TenantRow) {
  return row.hasData && row.activeDays === 0
}

/** High error: tool error rate ≥ 10% with at least one call, or image fail rate ≥ 20%. */
export function isHighErrorMember(row: TenantRow) {
  const toolRate = safeRate(row.toolErrors, row.toolCalls)
  const imageRate = safeRate(row.image2Failed, row.image2Jobs)
  return (
    (toolRate !== null && toolRate >= 0.1) ||
    (imageRate !== null && imageRate >= 0.2)
  )
}

export function filterMembers(
  rows: TenantRow[],
  search: string,
  focus: MemberFocus
) {
  const term = search.trim().toLocaleLowerCase()
  return rows.filter((row) => {
    if (focus === 'silent' && !isSilentMember(row)) return false
    if (focus === 'errors' && !isHighErrorMember(row)) return false
    if (!term) return true
    return [row.name, row.user, row.role].some((value) =>
      value.toLocaleLowerCase().includes(term)
    )
  })
}

export type MemberSort =
  | 'name'
  | 'activeDays'
  | 'last'
  | 'sessions'
  | 'turns'
  | 'toolCalls'
  | 'toolRate'
  | 'image2Jobs'
  | 'image2Images'
  | 'imageRate'
  | 'product'
  | 'cuts'

export function memberSortValue(
  row: TenantRow,
  key: MemberSort
): string | number | null {
  switch (key) {
    case 'name':
      return row.name
    case 'activeDays':
      return row.activeDays
    case 'last':
      return row.rangeLastActive
    case 'sessions':
      return row.sessions
    case 'turns':
      return row.turns
    case 'toolCalls':
      return row.toolCalls
    case 'toolRate':
      return safeRate(row.toolErrors, row.toolCalls)
    case 'image2Jobs':
      return row.image2Jobs
    case 'image2Images':
      return row.image2Images
    case 'imageRate':
      return safeRate(row.image2Failed, row.image2Jobs)
    case 'product':
      return row.productOk + row.productFailed + row.productOther
    case 'cuts':
      return row.scriptCutTasks
  }
}

export function sortMembers(
  rows: TenantRow[],
  key: MemberSort,
  direction: 'asc' | 'desc'
) {
  return [...rows].sort((a, b) => {
    const x = memberSortValue(a, key)
    const y = memberSortValue(b, key)
    if (x === null || y === null)
      return x === y ? a.user.localeCompare(b.user) : x === null ? 1 : -1
    const diff =
      typeof x === 'number' && typeof y === 'number'
        ? x - y
        : String(x).localeCompare(String(y), 'zh-CN')
    return (direction === 'asc' ? diff : -diff) || a.user.localeCompare(b.user)
  })
}

function csvCell(value: unknown) {
  const text = String(value ?? '')
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text
}

export function rowsCsv(rows: TenantRow[], generatedAt: number) {
  const header = [
    '登录名',
    '成员',
    '角色',
    '活跃天数',
    '最近活跃',
    '会话数',
    '对话轮次',
    '对话模型占比',
    '工具调用',
    '工具出错',
    '工具出错率',
    '生图任务',
    '出图张数',
    '生图失败',
    '生图失败率',
    '套图成功',
    '套图失败',
    '套图其他',
    '视频剪辑',
    '界面操作次数',
  ]
  const lines = rows.map((row) => [
    row.user,
    row.name,
    row.role,
    row.activeDays,
    rangeLastActiveText(row.rangeLastActive, row.hasData, generatedAt),
    row.sessions,
    row.turns,
    topShareText(modelShare([row]), 3),
    row.toolCalls,
    row.toolErrors,
    formatRate(row.toolErrors, row.toolCalls),
    row.image2Jobs,
    row.image2Images,
    row.image2Failed,
    formatRate(row.image2Failed, row.image2Jobs),
    row.productOk,
    row.productFailed,
    row.productOther,
    row.scriptCutTasks,
    row.uiClicks,
  ])
  return (
    '\uFEFF' +
    [header, ...lines].map((line) => line.map(csvCell).join(',')).join('\r\n') +
    '\r\n'
  )
}

export function downloadCsv(filename: string, csv: string) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = filename
  link.click()
  URL.revokeObjectURL(link.href)
}

export const USAGE_RANGES = [1, -1, 7, 14, 30, 90] as const

export function readUsageRange(raw: string | null) {
  const value = Number(raw ?? 30)
  return (USAGE_RANGES as readonly number[]).includes(value) ? value : 30
}
