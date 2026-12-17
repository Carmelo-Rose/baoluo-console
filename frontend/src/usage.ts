// Range aggregation for the tenant usage page. The scanner reports per-day buckets
// (Asia/Shanghai dates); everything here is a pure function of that report.
import type { Member, UsageCounters, UsageReportData, UsageTenant } from './types';

const DAY_MS = 86_400_000;
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;

export interface FeatureInfo { label: string; biz?: boolean }
/** Chinese names for known tool ids; `biz` marks the business features the team ships. */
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
  read: { label: '读文件' }, write: { label: '写文件' }, edit: { label: '改文件' },
  glob: { label: '查找文件' }, grep: { label: '搜索内容' }, pwsh: { label: '执行命令' },
  read_image: { label: '看图' }, web_search: { label: '联网搜索' }, web_fetch: { label: '读网页' },
  ask_user_question: { label: '向用户提问' }, todo_write: { label: '待办清单' },
  job_output: { label: '后台任务·输出' }, job_list: { label: '后台任务·列表' }, job_kill: { label: '后台任务·停止' },
};
export const featureLabel = (id: string) => FEATURES[id]?.label ?? id;

export const COUNTER_KEYS: (keyof UsageCounters)[] = [
  'sessions', 'forks', 'subagentSessions', 'userMessages', 'turns', 'toolCalls', 'toolErrors',
  'image2Jobs', 'image2Images', 'image2Failed', 'productOk', 'productFailed', 'productOther', 'scriptCutTasks',
];

/** Asia/Shanghai calendar day of an epoch-ms instant. */
export function dayOf(ms: number) { return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10); }

/** The last `span` Shanghai days ending on the day the report was generated. */
export function rangeDays(generatedAt: number, span: number) {
  return Array.from({ length: span }, (_, i) => {
    const ms = generatedAt - (span - 1 - i) * DAY_MS;
    const date = dayOf(ms);
    const weekday = new Date(ms + SHANGHAI_OFFSET_MS).getUTCDay();
    return { date, label: Number(date.slice(5, 7)) + '/' + Number(date.slice(8, 10)), weekend: weekday === 0 || weekday === 6 };
  });
}

/** `1` is today, `-1` is yesterday only. Other values are the last N days ending today. */
export function presetDays(generatedAt: number, span: number) {
  if (span === -1) return rangeDays(generatedAt - DAY_MS, 1);
  return rangeDays(generatedAt, Math.max(1, span));
}

export function presetLabel(span: number) {
  if (span === 1) return '今日';
  if (span === -1) return '昨天';
  return span + '天';
}

/** Equal-length Shanghai window immediately before `days`. Today's previous window is yesterday. */
export function previousDays<D extends { date: string }>(days: D[]) {
  if (!days.length) return [];
  return rangeDays(Date.parse(days[0].date + 'T12:00:00+08:00') - DAY_MS, days.length);
}

/** Previous window fits in a scan of `windowDays` that ends on the same day. */
export function previousAvailable(span: number, windowDays: number) {
  return span >= 1 && windowDays >= span * 2;
}

/**
 * Card hint for the previous window.
 * Absolute change under 0.5% is flat. A zero previous window never becomes infinity.
 * `previous === null` means that window is outside the data we have.
 */
export function compareText(current: number, previous: number | null) {
  if (previous === null || !Number.isFinite(previous) || !Number.isFinite(current)) return null;
  if (previous === 0) return current === 0 ? '较前一段持平' : '前一段为 0';
  const pct = (current - previous) / Math.abs(previous) * 100;
  if (Math.abs(pct) < 0.5) return '较前一段持平';
  const rounded = pct < 0 ? -Math.round(-pct) : Math.round(pct);
  return `较前一段 ${rounded > 0 ? '+' : ''}${rounded}%`;
}

export interface FeatureTotal { count: number; errors: number }
export interface TenantRow extends UsageCounters {
  user: string; name: string; role: string; hasData: boolean;
  /** Older scans did not distinguish a missing output count from zero. */
  imageCountsVerified: boolean;
  activeDays: number; lastActive: number | null;
  /** Last activity inside the selected dates; null when that window has none. */
  rangeLastActive: number | null;
  /** Interface clicks in range. Separate from tool calls and created jobs. */
  uiClicks: number;
  /** `category\u0000feature` → totals in range. */
  features: Map<string, FeatureTotal>;
  top: string[];
  /** Top interface-click labels in range. */
  uiTop: string[];
}

/** Latest active day inside `dates`. Uses the scan-wide timestamp when it falls on that day. */
export function rangeLastActive(tenant: { totals: { lastActive: number | null }; days: { date: string; active: boolean }[] } | undefined, dates: Set<string>) {
  if (!tenant) return null;
  let latest: string | null = null;
  for (const day of tenant.days) {
    if (!dates.has(day.date) || !day.active) continue;
    if (latest === null || day.date > latest) latest = day.date;
  }
  if (!latest) return null;
  const exact = tenant.totals.lastActive;
  if (exact !== null && dayOf(exact) === latest) return exact;
  return Date.parse(latest + 'T12:00:00+08:00');
}

export function rangeLastActiveText(active: number | null, hasData: boolean, now: number) {
  if (!hasData) return '无数据';
  if (active === null) return '所选时间内无';
  return lastActiveText(active, now);
}

function emptyCounters(): UsageCounters {
  return Object.fromEntries(COUNTER_KEYS.map(key => [key, 0])) as unknown as UsageCounters;
}

/** One row per tenant in the report plus configured members with no data directory. */
export function tenantRows(report: UsageReportData, dates: Set<string>, members: Member[]): TenantRow[] {
  const people = new Map(members.map(member => [member.name, member]));
  const tenants = new Map<string, UsageTenant | undefined>(report.tenants.map(tenant => [tenant.user, tenant]));
  for (const member of members) if (!tenants.has(member.name)) tenants.set(member.name, undefined);
  return [...tenants].map(([user, tenant]) => {
    const row: TenantRow = {
      ...emptyCounters(), user, name: people.get(user)?.displayName || user, role: people.get(user)?.role || '—',
      hasData: tenant !== undefined, activeDays: 0, lastActive: tenant?.totals.lastActive ?? null,
      imageCountsVerified: Object.hasOwn(report.categories, 'image2ModelImagesMissing'),
      rangeLastActive: rangeLastActive(tenant, dates), uiClicks: 0, features: new Map(), top: [], uiTop: [],
    };
    for (const day of tenant?.days ?? []) {
      if (!dates.has(day.date)) continue;
      for (const key of COUNTER_KEYS) row[key] += day[key];
      if (day.active) row.activeDays++;
      for (const [category, feature, count, errors] of day.features) {
        const key = category + '\u0000' + feature;
        const total = row.features.get(key) ?? { count: 0, errors: 0 };
        total.count += count; total.errors += errors;
        row.features.set(key, total);
        if (category === 'ui') row.uiClicks += count;
      }
    }
    row.top = rankFeatures([row], 'all').slice(0, 3).map(item => item.label);
    row.uiTop = rankUiActions([row], 3).map(item => item.label);
    return row;
  });
}

export type RankTab = 'all' | 'biz' | 'tool' | 'skill';
export interface RankItem { id: string; label: string; category: string; count: number; errors: number; tenants: number; rate: number; pct: number }

/**
 * Feature ranking across rows. Image2 composer jobs are folded into one
 * `image2` business feature (a job without any succeeded image counts as an error).
 */
export function rankFeatures(rows: TenantRow[], tab: RankTab, limit = 10): RankItem[] {
  const items = new Map<string, RankItem>();
  for (const row of rows) {
    const seen = new Set<string>();
    for (const [key, total] of row.features) {
      const [category, feature] = key.split('\u0000') as [string, string];
      let id: string;
      if (category === 'tool' || category === 'skill') id = category === 'skill' ? 'skill:' + feature : feature;
      else if (category === 'image2Model') id = 'image2';
      else continue;
      const kind = category === 'skill' ? 'skill' : FEATURES[id]?.biz ? 'biz' : 'tool';
      if (tab !== 'all' && tab !== kind) continue;
      const item = items.get(id) ?? { id, label: category === 'skill' ? feature : featureLabel(id), category: kind, count: 0, errors: 0, tenants: 0, rate: 0, pct: 0 };
      item.count += total.count; item.errors += total.errors;
      if (total.count > 0 && !seen.has(id)) { item.tenants++; seen.add(id); }
      items.set(id, item);
    }
  }
  const list = [...items.values()].filter(item => item.count > 0).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  const sum = list.reduce((total, item) => total + item.count, 0) || 1;
  return list.slice(0, limit).map(item => ({ ...item, rate: item.errors / item.count, pct: item.count / sum * 100 }));
}

export interface PeriodTotals { active: number; opened: number; messages: number; images: number; productOk: number; productFailed: number }
/** Active and opened counts ignore members with no data directory. Images are Image2 output only. */
export function periodTotals(rows: TenantRow[]): PeriodTotals {
  const opened = rows.filter(row => row.hasData);
  const add = (key: 'userMessages' | 'image2Images' | 'productOk' | 'productFailed') => rows.reduce((total, row) => total + row[key], 0);
  return {
    active: opened.filter(row => row.activeDays > 0).length, opened: opened.length,
    messages: add('userMessages'), images: add('image2Images'), productOk: add('productOk'), productFailed: add('productFailed'),
  };
}

/** Chinese names from DSH `ui-action-catalog.json` version 1. An unknown id stays readable. */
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
};

export function uiActionLabel(id: string) {
  const known = UI_ACTION_LABELS[id];
  if (known) return known;
  const slash = id.indexOf('/');
  return slash > 0 ? id.slice(0, slash) + ' · ' + id.slice(slash + 1) : id;
}

/** Interface-click ranking. These stay out of {@link rankFeatures}. */
export function rankUiActions(rows: TenantRow[], limit = 30): RankItem[] {
  const items = new Map<string, RankItem>();
  for (const row of rows) {
    const seen = new Set<string>();
    for (const [key, total] of row.features) {
      const [category, feature] = key.split('\u0000') as [string, string];
      if (category !== 'ui' || total.count <= 0) continue;
      const item = items.get(feature) ?? { id: feature, label: uiActionLabel(feature), category: 'ui', count: 0, errors: 0, tenants: 0, rate: 0, pct: 0 };
      item.count += total.count;
      if (!seen.has(feature)) { item.tenants++; seen.add(feature); }
      items.set(feature, item);
    }
  }
  const list = [...items.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)).slice(0, limit);
  const max = Math.max(1, ...list.map(item => item.count));
  return list.map(item => ({ ...item, pct: item.count / max * 100 }));
}

export interface ShareItem { id: string; count: number; pct: number }
/** Turn share per `provider/model`. */
export function modelShare(rows: TenantRow[]): ShareItem[] {
  const counts = new Map<string, number>();
  for (const row of rows) for (const [key, total] of row.features) {
    const [category, model] = key.split('\u0000') as [string, string];
    if (category === 'model') counts.set(model, (counts.get(model) ?? 0) + total.count);
  }
  const sum = [...counts.values()].reduce((a, b) => a + b, 0) || 1;
  return [...counts].sort((a, b) => b[1] - a[1]).map(([id, count]) => ({ id, count, pct: count / sum * 100 }));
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
};

export interface ImageModelUsage { model: string; jobs: number; images: number | null; amount: number | null }

/** At least two decimal places, and a third only when the milli-yuan remainder needs it. */
export function formatYuan(milli: number) {
  return '¥' + (milli / 1000).toFixed(3).replace(/(\.\d\d)0$/, '$1');
}

/** Image2 jobs and their current output, grouped by the original selected model. */
export function imageModelUsage(row: TenantRow): ImageModelUsage[] {
  const models = new Map<string, { model: string; jobs: number; images: number; hasImages: boolean; missing: boolean }>();
  for (const [key, total] of row.features) {
    const [category, feature] = key.split('\u0000') as [string, string];
    if (category !== 'image2Model' && category !== 'image2ModelImages' && category !== 'image2ModelImagesMissing') continue;
    const model = feature === '?' || !feature ? '未知模型' : feature;
    const item = models.get(model) ?? { model, jobs: 0, images: 0, hasImages: false, missing: false };
    if (category === 'image2Model') item.jobs += total.count;
    else if (category === 'image2ModelImages') { item.images += total.count; item.hasImages = true; }
    else if (total.count > 0) item.missing = true;
    models.set(model, item);
  }
  return [...models.values()].filter(item => item.jobs > 0)
    .map(item => {
      const unit = IMAGE_CALL_PRICE_MILLI[item.model];
      const images = row.imageCountsVerified && item.hasImages && !item.missing ? item.images : null;
      // Layer splitting is recorded as an operation and is priced per task.
      const perJob = item.model.startsWith('nano-banana-3 图层拆分 · ');
      const quantity = perJob ? item.jobs : images;
      return { model: item.model, jobs: item.jobs, images, amount: unit === undefined || quantity === null ? null : quantity * unit };
    })
    .sort((a, b) => b.jobs - a.jobs || a.model.localeCompare(b.model, 'en'));
}

export type TrendMetric = 'userMessages' | 'tenants' | 'toolCalls';
/** Per-day totals across tenants (or the active-tenant count). */
export function trend<D extends { date: string }>(report: UsageReportData, days: D[], metric: TrendMetric, user?: string): (D & { value: number })[] {
  const byDate = new Map<string, number>(days.map(day => [day.date, 0]));
  for (const tenant of report.tenants) {
    if (user && tenant.user !== user) continue;
    for (const day of tenant.days) {
      if (!byDate.has(day.date)) continue;
      byDate.set(day.date, byDate.get(day.date)! + (metric === 'tenants' ? Number(day.active) : day[metric]));
    }
  }
  return days.map(day => ({ ...day, value: byDate.get(day.date) ?? 0 }));
}

export type AttentionKind = 'errors' | 'productFailed' | 'idle';
export interface AttentionItem { kind: AttentionKind; title: string; text: string; users: string[] }

function nameLine(rows: TenantRow[], label: (row: TenantRow) => string) {
  const shown = rows.slice(0, 6).map(label);
  return shown.join('、') + (rows.length > shown.length ? ` 等 ${rows.length} 个` : '');
}

/** Idle uses the scan-wide lastActive, not the selected preset, so "today" does not mark everyone idle. */
export function attention(rows: TenantRow[], generatedAt: number): AttentionItem[] {
  const items: AttentionItem[] = [];
  const erred = rows.filter(row => row.hasData && row.toolErrors > 0)
    .sort((a, b) => b.toolErrors - a.toolErrors || a.user.localeCompare(b.user));
  if (erred.length) items.push({ kind: 'errors', title: `${erred.length} 人出错`, text: nameLine(erred, row => row.name), users: erred.map(row => row.user) });
  const failedRows = rows.filter(row => row.productFailed > 0).sort((a, b) => b.productFailed - a.productFailed || a.user.localeCompare(b.user));
  const failed = failedRows.reduce((sum, row) => sum + row.productFailed, 0);
  if (failed) items.push({
    kind: 'productFailed', title: `商品套图失败 ${failed} 次`,
    text: nameLine(failedRows, row => `${row.name} ${row.productFailed} 次`), users: failedRows.map(row => row.user),
  });
  const idle = rows
    .filter(row => row.hasData && (row.lastActive === null || generatedAt - row.lastActive >= 7 * DAY_MS))
    .sort((a, b) => (a.lastActive ?? 0) - (b.lastActive ?? 0));
  if (idle.length) items.push({
    kind: 'idle', title: `${idle.length} 个租户 7 天以上未使用`,
    text: nameLine(idle, row => `${row.name}（${lastActiveText(row.lastActive, generatedAt)}）`), users: idle.map(row => row.user),
  });
  return items;
}

/** "今天 14:05" / "昨天" / "N 天前" relative to the report time. */
export function lastActiveText(lastActive: number | null, now: number) {
  if (lastActive === null) return '无记录';
  const days = Math.round((Date.parse(dayOf(now)) - Date.parse(dayOf(lastActive))) / DAY_MS);
  if (days <= 0) return '今天 ' + new Date(lastActive + SHANGHAI_OFFSET_MS).toISOString().slice(11, 16);
  return days === 1 ? '昨天' : days + ' 天前';
}

export function formatMs(ms: number | null | undefined) {
  if (!ms) return '—';
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(5, 16).replace('T', ' ');
}

/** CSV of the visible tenant rows; BOM so Excel reads UTF-8. */
export function rowsCsv(rows: TenantRow[], generatedAt: number) {
  const header = ['登录名', '成员', '角色', '用户消息', '会话', '对话轮次', '活跃天数', '最后活跃', '工具调用', '工具出错', 'Image2任务', 'Image2出图', '商品套图成功', '商品套图失败', '剪辑任务', '常用功能', '界面操作次数', '界面操作'];
  const lines = rows.map(row => [row.user, row.name, row.role, row.userMessages, row.sessions, row.turns, row.activeDays, lastActiveText(row.lastActive, generatedAt),
    row.toolCalls, row.toolErrors, row.image2Jobs, row.image2Images, row.productOk, row.productFailed, row.scriptCutTasks, row.top.join(' '), row.uiClicks, row.uiTop.join(' ')]);
  const cell = (value: unknown) => { const text = String(value); return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text; };
  return '﻿' + [header, ...lines].map(line => line.map(cell).join(',')).join('\r\n') + '\r\n';
}
