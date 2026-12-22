import type { FeedbackItem, FeedbackStatus } from './types';

/** Category ids are the DSH feedback vocabulary; labels follow the web feedback dialog. */
export const FEEDBACK_CATEGORIES: Record<string, string> = {
  'task-result': '任务结果', 'instruction-following': '指令理解与遵循', 'product-interaction': '产品功能与交互',
  'service-stability': '稳定性和速度', 'resource-cost': '资源使用与费用', 'security-privacy-permission': '安全隐私与权限',
  other: '其他', bug: '故障反馈', suggestion: '改进建议',
};
export const FEEDBACK_STATUSES: { value: FeedbackStatus; label: string; color: string }[] = [
  { value: 'new', label: '待处理', color: 'orangered' },
  { value: 'confirmed', label: '已确认', color: 'arcoblue' },
  { value: 'planned', label: '已排期', color: 'purple' },
  { value: 'resolved', label: '已解决', color: 'green' },
  { value: 'ignored', label: '忽略', color: 'gray' },
];
export const statusOf = (status: FeedbackStatus) => FEEDBACK_STATUSES.find(item => item.value === status)!;
export const categoryLabel = (category?: string) => category ? FEEDBACK_CATEGORIES[category] ?? category : '未分类';
export function verdictLabel(item: Pick<FeedbackItem, 'kind' | 'rating'>): string {
  return item.kind === 'product' ? '产品反馈' : item.kind === 'session' ? '会话反馈' : item.rating === 'positive' ? '好评' : '差评';
}
/** Only render inline raster images returned by the feedback detail API. */
export const feedbackImageSource = (value?: string) => value && /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(value) ? value : undefined;

const iso = (value?: number) => value === undefined ? '' : new Date(value).toISOString();

/** One JSON object per line; the shape is the Gateway export item. */
export function toJsonl(items: readonly FeedbackItem[]): string {
  return items.map(item => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '');
}

const CSV_COLUMNS: [string, (item: FeedbackItem) => string | number | undefined][] = [
  ['key', item => item.key], ['租户', item => item.tenant], ['姓名', item => item.tenantName],
  ['类型', item => verdictLabel(item)], ['分类', item => categoryLabel(item.category)], ['用户备注', item => item.note],
  ['提交时间', item => iso(item.createdAt)], ['更新时间', item => iso(item.updatedAt)],
  ['会话', item => item.sessionId], ['会话标题', item => item.sessionTitle], ['消息', item => item.messageId],
  ['模型', item => item.model], ['工具', item => item.tools?.join(';')], ['提问', item => item.prompt], ['回答', item => item.response],
  ['处理状态', item => statusOf(item.triage.status).label], ['标签', item => item.triage.tags.join(';')],
  ['处理说明', item => item.triage.remark], ['处理人', item => item.triage.updatedBy],
];
const cell = (value: string | number | undefined) => {
  const text = value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

/** UTF-8 CSV with a BOM so spreadsheet tools read Chinese text correctly. */
export function toCsv(items: readonly FeedbackItem[]): string {
  const rows = [CSV_COLUMNS.map(([name]) => cell(name)).join(',')];
  for (const item of items) rows.push(CSV_COLUMNS.map(([, read]) => cell(read(item))).join(','));
  return '﻿' + rows.join('\r\n') + '\r\n';
}

export function download(name: string, content: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
