export type ActivityRange = 'today' | '7days' | '30days' | 'custom'

/** Inclusive dates in the reporting time zone. */
export function activityPresetDates(range: Exclude<ActivityRange, 'custom'>, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now)
  const value = (name: string) => parts.find((part) => part.type === name)?.value ?? ''
  const end = `${value('year')}-${value('month')}-${value('day')}`
  const startDate = new Date(`${end}T00:00:00Z`)
  startDate.setUTCDate(startDate.getUTCDate() - (range === 'today' ? 0 : range === '7days' ? 6 : 29))
  return { start: startDate.toISOString().slice(0, 10), end }
}

export function validActivityDates(start: string, end: string) {
  const valid = (date: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
    const parsed = new Date(`${date}T00:00:00Z`)
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
  }
  return valid(start) && valid(end) && start <= end &&
    (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000 < 366
}

export function activityRequestKey(tenant: string, query: string, nonce: number) {
  return JSON.stringify([tenant, query, nonce])
}

export function moduleOverrides(modules: Record<string, boolean> | undefined, module: string, value: boolean | undefined) {
  const next = { ...modules }
  if (value === undefined) delete next[module]
  else next[module] = value
  return next
}

const ACTION_LABELS: Record<string, string> = {
  submit: '提交', completed: '完成', use: '复用', retry: '重试', ingest: '导入',
  sidebar_click: '点击侧栏入口', open_request: '请求打开', entry: '进入', exit: '离开', browse: '浏览',
  select: '选择', insert: '插入', search: '搜索', filter: '筛选', upload: '上传', download: '发起下载',
  favorite: '常用设置', rename: '重命名', update: '更新', pin: '置顶设置', create_collection: '新建合集',
  import: '导入个人库', copy: '复制', save_template: '保存素材模板', draft_accepted: '草稿受理',
  parameter_change: '调整参数', split: '拆图', split_layers: '拆图层', submit_failed: '提交受阻',
  submit_request: '发起提交', reverse_generate: '反推后生成', open_more: '打开更多', toggle_secondary: '展开或收起次级工具',
  send_button_click: '点击发送', sidebar_menu_click: '侧栏导航', model_switch: '切换模型', stop: '请求停止',
  context_compression: '上下文压缩', prompt_reverse_copy: '复制反推结果', prompt_reverse_handoff: '带入反推结果',
  prompt_reverse_generate: '反推后生成', template_card: '模板卡片', manage_templates: '管理模板', history: '历史记录',
  query: '查询', save: '保存', remove: '移除', edit: '编辑', update_result: '更新结果',
  open: '打开', reveal: '定位文件', pause: '暂停', template_use: '使用模板', template_save: '保存模板',
  ui_view: '界面出现', ui_click: '点击', ui_change: '变更', ui_submit: '提交意图',
  ui_exit: '离开', ui_abandon: '编辑后未见提交即离开', ui_repeat: '连续点击',
  ui_error: '错误提示', ui_slow: '慢交互', ui_load: '加载耗时', ui_blocked: '操作被阻止',
  ui_stall: '主线程长任务', ui_cancel: '取消', ui_retry: '重试',
}

export function activityActions(actions: Record<string, number>) {
  return Object.entries(actions).map(([action, total]) => `${activityActionLabel(action)} ${total} 次`).join('、') || '暂无动作记录'
}

export function activityActionLabel(action: string) {
  return ACTION_LABELS[action] ?? `其他操作（${action}）`
}

export function averageActivityDuration(sum: number, count: number) {
  return count > 0 ? `${(sum / count / 1000).toFixed(1)} 秒（${count} 条）` : '暂无样本'
}
