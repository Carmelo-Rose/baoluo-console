// grsai 消费统计页的纯函数：换算、趋势补零、token 横幅、绑定显示与 CSV。
// 日期工具复用 usage.ts 的北京时间口径，避免重复实现。
import type { GrsaiDayRow, GrsaiStats, GrsaiTokenStatus, Member } from './types';
import { dayOf, rangeDays } from './usage';

/** Same ceiling as console `grsai_routes._MAX_SPAN_DAYS`. A longer query is rejected. */
export const GRSAI_MAX_SPAN_DAYS = 366;

export const CATEGORY_LABELS: Record<string, string> = { image: '图片', video: '视频', text: '文本', other: '其他' };
export const categoryLabel = (id: string) => CATEGORY_LABELS[id] ?? CATEGORY_LABELS.other;

export function formatCredits(value: number) {
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

/** 人民币参考换算：credits / 汇率，保留两位。 */
export function formatYuanRef(credits: number, rate: number) {
  return '¥' + (credits / (rate || 20000)).toFixed(2);
}

export interface TrendDay { date: string; label: string; weekend: boolean }
/** 把 byDay 铺到所选日期上，缺失补零（与 usage.ts trend 一致）。 */
export function fillTrend(byDay: GrsaiDayRow[], days: TrendDay[], metric: 'consumedCredits' | 'yuan') {
  const map = new Map(byDay.map(row => [row.date, row[metric]]));
  return days.map(day => ({ ...day, value: map.get(day.date) ?? 0 }));
}

export interface TokenBanner { type: 'success' | 'warning' | 'error' | 'info'; title: string; showInput: boolean }
export function tokenBanner(token: GrsaiTokenStatus): TokenBanner {
  const who = token.email ? `（${token.email}）` : '';
  switch (token.state) {
    case 'valid': return { type: 'success', title: `token 有效，剩余 ${token.daysLeft ?? '—'} 天${who}`, showInput: false };
    case 'expiring': return { type: 'warning', title: `token 将在 ${token.daysLeft ?? '—'} 天后过期，建议尽快更新${who}`, showInput: false };
    case 'expired': return { type: 'error', title: 'token 已过期或登录态失效，请粘贴新 token 恢复采集', showInput: true };
    case 'missing': return { type: 'error', title: '还没有 token，请粘贴 grsai token（浏览器 localStorage 的 Token）', showInput: true };
    case 'unconfigured': return { type: 'info', title: '未配置 grsai.token_file，无法保存 token', showInput: false };
    default: return { type: 'warning', title: '无法读取 token 有效期，请确认 token 是否正确', showInput: false };
  }
}

/** 绑定显示名：租户 displayName > 标签 > 未绑定。 */
export function bindingLabel(row: { tenant: string | null; label: string }, members: Member[]) {
  if (row.tenant) return members.find(member => member.name === row.tenant)?.displayName || row.tenant;
  return row.label || '未绑定';
}

export type CsvView = 'day' | 'model' | 'key' | 'tenant';
/** 当前视图的 CSV；BOM 让 Excel 读 UTF-8，CRLF 行尾。 */
export function statsCsv(stats: GrsaiStats, view: CsvView, members: Member[]) {
  const rate = stats.creditsPerYuan;
  const cell = (value: unknown) => { const text = String(value); return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text; };
  let header: string[]; let lines: (string | number)[][];
  if (view === 'day') {
    header = ['日期', '消费积分', '人民币(参考)', '任务数'];
    lines = stats.byDay.map(row => [row.date, row.consumedCredits, formatYuanRef(row.consumedCredits, rate), row.tasks]);
  } else if (view === 'model') {
    header = ['模型', '分类', '消费积分', '人民币(参考)', '任务数', '占比%'];
    lines = stats.byModel.map(row => [row.model, categoryLabel(row.category), row.consumedCredits, formatYuanRef(row.consumedCredits, rate), row.tasks, row.sharePct]);
  } else if (view === 'key') {
    header = ['API Key', '租户/标签', '消费积分', '人民币(参考)', '本地视频次数'];
    lines = stats.byKey.map(row => [row.apikey, bindingLabel(row, members), row.consumedCredits, formatYuanRef(row.consumedCredits, rate), row.videoTasks ?? 0]);
  } else {
    header = ['租户/标签', '消费积分', '人民币(参考)', 'Key数'];
    lines = stats.byTenant.map(row => [row.group, row.consumedCredits, formatYuanRef(row.consumedCredits, rate), row.keys.length]);
  }
  return '\uFEFF' + [header, ...lines].map(line => line.map(cell).join(',')).join('\r\n') + '\r\n';
}

export interface DayTotals { consumedCredits: number; yuan: number; tasks: number }

export function sumDays(byDay: GrsaiDayRow[], days: { date: string }[]): DayTotals {
  const want = new Set(days.map(day => day.date));
  const totals: DayTotals = { consumedCredits: 0, yuan: 0, tasks: 0 };
  for (const row of byDay) {
    if (!want.has(row.date)) continue;
    totals.consumedCredits += row.consumedCredits;
    totals.yuan += row.yuan;
    totals.tasks += row.tasks;
  }
  return totals;
}

/** True when the stats query window already contains every date in `days`. */
export function rangeCovered(sinceTs: number, untilTs: number, days: { date: string }[]) {
  if (!days.length || !Number.isFinite(sinceTs) || !Number.isFinite(untilTs)) return false;
  const start = Date.parse(days[0].date + 'T00:00:00+08:00') / 1000;
  const end = Date.parse(days[days.length - 1].date + 'T23:59:59+08:00') / 1000;
  return sinceTs <= start + 2 && untilTs + 2 >= end;
}

/** Previous window starts before the oldest stored log, so a comparison would count missing days as zero. */
export function beforeDataFloor(date: string, oldestCreateTs: number | null | undefined) {
  if (oldestCreateTs == null || oldestCreateTs <= 0) return false;
  return date < dayOf(oldestCreateTs * 1000);
}

export { rangeDays };