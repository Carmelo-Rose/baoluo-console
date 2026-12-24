/** Pure helpers for the React announcement workflow. */

export const ANNOUNCEMENT_BASE = '/api/announcements'
export const RELEASE_VIEWER_SRC = '/static/release-viewer/index.html'
export const RELEASE_READY_TYPE = 'dsh-release-ready'
export const RELEASE_PAINT_TYPE = 'bc-release'
export const VIDEO_MAX_BYTES = 100 * 1024 * 1024
export const IMAGE_MAX_BYTES = 12 * 1024 * 1024
export const FEATURE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const MEDIA_ACCEPT =
  'video/mp4,video/webm,image/gif,image/jpeg,image/png,image/webp'

export type Slot = 'video' | 'poster' | 'sample'
export type Verdict = 'approve' | 'rework' | 'skip'
export type AnnouncementTab =
  'studio' | 'review' | 'ready' | 'versions' | 'media'
export type PreviewSurface = 'card' | 'dialog' | 'history'

export interface Asset {
  hash: string
  name: string
  ext: string
  size: number
  actor: string
  at: string
}

export interface Feature {
  id: string
  title: string
  summary: string
  titleEn: string
  summaryEn: string
  selected: boolean
  mode: 'draft' | 'live' | 'reuse'
  reason: string
  access: string
  steps: string[]
  estimate: string
  source: string
  entry: string
  recipe: string
  action: 'none' | 'open' | 'template' | 'example'
  templateId: string
  parameters: Record<string, string>
  video: string | null
  poster: string | null
  sample: string | null
  digest?: string
  decision?: {
    actor: string
    at: string
    verdict: Verdict
    comment: string
    digest: string
    origin?: string
    reviewedOn?: string
  } | null
}

export interface Edition {
  date: string
  candidate: string
  base: string
  revision: number
  layout: 'card' | 'dialog'
  items: Feature[]
  updated?: string
  actor?: string
  archived?: boolean
}

export interface Receipt {
  date: string
  digests: Record<string, string>
}

export interface AnnouncementReport {
  versions: Edition[]
  media: Asset[]
  shipped?: Receipt[]
}

export interface Change {
  revision: number
  actor: string
  at: string
  feature: string
  action: string
  comment: string
}

export interface PresentationPage {
  id: string
  title: { zh: string; en: string }
  summary: { zh: string; en: string }
  video: string
  poster: string
  action?: {
    kind: Feature['action']
    templateId: string
    parameters: Record<string, string>
    imageUrl: string
  }
}

export interface Presentation {
  date: string
  layout: Edition['layout']
  pages: PresentationPage[]
}

export const modes: Record<Feature['mode'], string> = {
  draft: '操作录制',
  reuse: '复用真实结果',
  live: '实录 · 消耗模型额度',
}

export const labels: Record<Verdict, string> = {
  approve: '已采用',
  rework: '待返工',
  skip: '已跳过',
}

export const actions: Record<Feature['action'], string> = {
  none: '隐藏按钮',
  open: '打开商品套图',
  template: '选中套图模板',
  example: '新建独立示例会话',
}

export const TAB_LABELS: Record<AnnouncementTab, string> = {
  studio: '制作台',
  review: '演示审核',
  ready: '待发布',
  versions: '版本管理',
  media: '素材管理',
}

export const PREVIEW_SURFACES: [PreviewSurface, string][] = [
  ['card', '左下角卡片'],
  ['dialog', '居中弹窗'],
  ['history', '更新日志回看'],
]

const VIDEO_EXTS = new Set(['mp4', 'webm', 'gif'])
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp'])
const MIME_EXT: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'image/gif': 'gif',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
}

export function mediaUrl(hash: string | null | undefined) {
  return hash ? ANNOUNCEMENT_BASE + '/media/' + encodeURIComponent(hash) : ''
}

export function isStudio(doc: Pick<Edition, 'date'>) {
  return doc.date.startsWith('studio-')
}

export function blankFeature(): Feature {
  return {
    id: '',
    title: '',
    summary: '',
    titleEn: '',
    summaryEn: '',
    selected: false,
    mode: 'draft',
    reason: '',
    access: '',
    steps: [],
    estimate: '',
    source: '',
    entry: '',
    recipe: 'manual',
    action: 'none',
    templateId: '',
    parameters: {},
    video: null,
    poster: null,
    sample: null,
  }
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function payload(doc: Edition) {
  return {
    revision: doc.revision,
    candidate: doc.candidate,
    base: doc.base,
    layout: doc.layout,
    items: doc.items.map(
      ({ digest: _digest, decision: _decision, ...row }) => row
    ),
  }
}

export function stateOf(item: Feature) {
  if (!item.selected) return '未选中'
  return item.decision
    ? labels[item.decision.verdict] || item.decision.verdict
    : item.video && item.poster
      ? '待审核'
      : '待制作'
}

export function statusTone(item: Feature) {
  const state = stateOf(item)
  if (state === '已采用') return 'success' as const
  if (state === '待返工' || state === '待审核') return 'warning' as const
  if (state === '待制作') return 'destructive' as const
  return 'muted' as const
}

export const approvedCount = (doc: Edition) =>
  doc.items.filter(
    (item) => item.selected && item.decision?.verdict === 'approve'
  ).length

export const selectedCount = (doc: Edition) =>
  doc.items.filter((item) => item.selected).length

export function presentation(
  doc: Edition,
  library: Pick<Asset, 'hash' | 'ext'>[] = [],
  today = new Date().toLocaleDateString('sv-SE')
): Presentation {
  const pages = doc.items
    .filter(
      (item) =>
        item.selected &&
        item.video &&
        item.poster &&
        item.decision?.verdict !== 'skip'
    )
    .map((item) => ({
      id: item.id,
      title: { zh: item.title, en: item.titleEn || item.title },
      summary: { zh: item.summary, en: item.summaryEn || item.summary },
      video:
        mediaUrl(item.video) +
        (library.some(
          (asset) => asset.hash === item.video && asset.ext === 'gif'
        )
          ? '?type=.gif'
          : ''),
      poster: mediaUrl(item.poster),
      action:
        item.action === 'none'
          ? undefined
          : {
              kind: item.action,
              templateId: item.templateId,
              parameters: item.parameters,
              imageUrl: mediaUrl(item.sample),
            },
    }))
  return {
    date: isStudio(doc) ? today : doc.date,
    layout: doc.layout,
    pages,
  }
}

export function readyClips(docs: Edition[], receipts: Receipt[]) {
  const seen = new Set<string>()
  return docs.flatMap((doc) =>
    doc.items.flatMap((item) => {
      const digest = item.digest
      if (
        !digest ||
        !item.selected ||
        item.decision?.verdict !== 'approve' ||
        item.decision.origin ||
        item.decision.digest !== digest ||
        seen.has(digest)
      )
        return []
      seen.add(digest)
      const dates = receipts
        .filter((receipt) => receipt.digests[item.id] === digest)
        .map((receipt) => receipt.date)
      return [{ doc, item, digest, dates }]
    })
  )
}

export function parseAnnouncementTab(
  value: string | null | undefined
): AnnouncementTab {
  if (value === 'review') return 'review'
  if (value === 'ready') return 'ready'
  if (value === 'versions') return 'versions'
  if (value === 'media') return 'media'
  return 'studio'
}

export function tabQueryValue(tab: AnnouncementTab) {
  return tab === 'studio' ? '' : tab
}

export function canExportEdition(
  doc: Pick<Edition, 'date'> | null | undefined
) {
  return !!doc && !isStudio(doc)
}

export function exportHref(day: string, revision: number) {
  return (
    ANNOUNCEMENT_BASE +
    '/' +
    encodeURIComponent(day) +
    '/export?revision=' +
    encodeURIComponent(String(revision))
  )
}

export function exportFilename(day: string, revision: number) {
  return `release-${day}-r${revision}.zip`
}

export function isVideoAsset(asset: Pick<Asset, 'ext'>) {
  return VIDEO_EXTS.has(asset.ext)
}

export function detectMediaKind(file: { name: string; type?: string }) {
  const mime = (file.type || '').toLowerCase()
  if (MIME_EXT[mime]) return MIME_EXT[mime]
  const ext = file.name.split('.').pop()?.toLowerCase() || ''
  if (ext === 'jpeg') return 'jpg'
  if (VIDEO_EXTS.has(ext) || IMAGE_EXTS.has(ext))
    return ext === 'jpeg' ? 'jpg' : ext
  return ''
}

export function validateMediaFile(file: {
  name: string
  type?: string
  size: number
}) {
  const kind = detectMediaKind(file)
  if (!kind) return '仅支持 MP4、WebM、GIF、JPEG、PNG 和 WebP'
  const video = VIDEO_EXTS.has(kind)
  if (video && file.size > VIDEO_MAX_BYTES) return '视频不能超过 100 MB'
  if (!video && file.size > IMAGE_MAX_BYTES) return '图片不能超过 12 MB'
  return ''
}

export function slotAccepts(slot: Slot, kind: string) {
  if (slot === 'video') return VIDEO_EXTS.has(kind)
  return IMAGE_EXTS.has(kind) || kind === 'jpg'
}

export function validateDecision(
  verdict: Verdict,
  comment: string,
  item: Pick<Feature, 'video' | 'poster' | 'summary'>
) {
  if (verdict === 'rework' && !comment.trim()) return '请先填写返工意见'
  if (
    verdict === 'approve' &&
    !(item.video && item.poster && item.summary.trim())
  )
    return '采用前需具备视频、封面和简介'
  return ''
}

export function canApprove(
  item: Pick<Feature, 'video' | 'poster' | 'summary'>
) {
  return !!(item.video && item.poster && item.summary.trim())
}

export function parseExampleParameters(raw: string) {
  try {
    const value = JSON.parse(raw) as unknown
    if (
      !value ||
      Array.isArray(value) ||
      typeof value !== 'object' ||
      Object.values(value).some((entry) => typeof entry !== 'string')
    )
      return { error: '示例参数应为键值均为字符串的 JSON 对象', value: null }
    return { error: '', value: value as Record<string, string> }
  } catch {
    return { error: '示例参数应为键值均为字符串的 JSON 对象', value: null }
  }
}

export function validateFeatureDraft(
  item: Feature,
  options: { originalId: string; existingIds: string[]; paramsText: string }
) {
  if (!item.title.trim() || !FEATURE_ID.test(item.id))
    return '请填写标题和有效的功能 ID'
  if (!options.originalId && options.existingIds.includes(item.id))
    return '功能 ID 已存在'
  if (item.action === 'example') {
    const parsed = parseExampleParameters(options.paramsText)
    if (parsed.error) return parsed.error
    if (!item.sample) return '请选取示例图'
  }
  if (
    ['template', 'example'].includes(item.action) &&
    !FEATURE_ID.test(item.templateId)
  )
    return '模板 ID 仅支持小写字母、数字和连字符'
  return ''
}

export function normalizeFeatureDraft(
  item: Feature,
  stepsText: string,
  paramsText: string
): Feature {
  const next = clone(item)
  if (next.action === 'example') {
    const parsed = parseExampleParameters(paramsText)
    next.parameters = parsed.value || {}
  }
  if (['open', 'none'].includes(next.action)) next.templateId = ''
  if (next.action !== 'example') {
    next.parameters = {}
    next.sample = null
  }
  next.steps = stepsText
    .split('\n')
    .map((step) => step.trim())
    .filter(Boolean)
  next.title = next.title.trim()
  next.summary = next.summary.trim()
  return next
}

export function studioDate(bytes: Uint8Array) {
  return (
    'studio-' +
    Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
  )
}

export function progressLabel(doc: Edition) {
  const list = doc.items.filter((item) => item.selected)
  if (!list.length) return '待选题'
  if (list.some((item) => item.decision?.verdict === 'rework')) return '待返工'
  if (list.every((item) => item.decision))
    return approvedCount(doc) ? '已审核' : '全部跳过'
  return list.some((item) => !item.decision && (!item.video || !item.poster))
    ? '待制作'
    : '审核中'
}

export function batchName(doc: Edition) {
  return isStudio(doc) ? '制作 · ' + doc.candidate.slice(0, 14) : doc.date
}

export function writeErrorMessage(status: number, detail: string) {
  if (status === 403)
    return detail
      ? `当前账号没有版本公告管理权限 · ${detail}`
      : '当前账号没有版本公告管理权限'
  if (status === 409) {
    const text = detail || '版本已由其他人更新，请刷新后重新操作'
    return text.includes('刷新') ? text : text + '。请刷新后重新操作。'
  }
  return detail || '操作失败，请重试'
}

export function isConflictStatus(status: number) {
  return status === 409
}

export function isForbiddenStatus(status: number) {
  return status === 403
}

export function isReleaseReadyMessage(
  origin: string,
  data: unknown,
  expectedOrigin: string
) {
  return (
    origin === expectedOrigin &&
    !!data &&
    typeof data === 'object' &&
    (data as { type?: unknown }).type === RELEASE_READY_TYPE
  )
}

export function releasePaintMessage(
  surface: string,
  edition: Presentation,
  dark: boolean
) {
  return {
    type: RELEASE_PAINT_TYPE,
    surface,
    edition: clone(edition),
    dark,
  }
}

export function sameOriginTarget(origin: string, expectedOrigin: string) {
  return origin === expectedOrigin ? expectedOrigin : ''
}

export function featureDirty(
  current: Feature,
  original: Feature,
  extras: {
    steps: string
    originalSteps: string
    params: string
    originalParams: string
  }
) {
  return (
    JSON.stringify(current) !== JSON.stringify(original) ||
    extras.steps !== extras.originalSteps ||
    extras.params !== extras.originalParams
  )
}

export function uniquePickIds(ids: string[]) {
  return new Set(ids).size === ids.length
}
