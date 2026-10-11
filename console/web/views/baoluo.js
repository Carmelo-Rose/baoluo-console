// Baoluo management interactions, served by Console and backed by Gateway's management API.
export async function mount(root) {
  const controller = new AbortController()
  const sources = new Set()
  let revision = ''
  root.className = 'baoluo-admin'
  root.innerHTML = await (await fetch('/static/views/baoluo.html')).text()
  const serviceControls = document.createElement('div')
  serviceControls.className = 'toolbar'
  serviceControls.innerHTML = '<a href="#/projects">网关服务与日志 →</a><button class="btn" data-refresh-service>重新连接</button><span data-service-state class="muted"></span>'
  root.prepend(serviceControls)
  serviceControls.querySelector('[data-refresh-service]').onclick = () => location.reload()
  
const $ = (id) => root.querySelector('#' + id)
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const LAYER_LABEL = { shared: '共享租户配置', role: '角色手写配置', console: '管理台' }
const ACTION_LABEL = {
  'user.create': '新增成员', 'user.role': '修改角色', 'user.password': '设置密码', 'user.profile': '修改姓名',
  'user.link': '生成登录链接', 'user.delete': '删除成员', 'role.create': '新建角色', 'role.delete': '删除角色',
  'role.entitlements': '修改额度', 'role.features': '修改功能权限', 'settings.template': '新员工模板',
  'settings.luopan': '罗盘收件人', 'tenant.restart': '重启后端',
}
const KIND_LABEL = { chip: '对话框工具（输入框左侧的 chip）', tool: '后台工具（agent 可调用，无入口按钮）' }
const PAGES = ['users', 'roles', 'luopan', 'status', 'settings', 'audit']

let state = null

/* ---------- infrastructure ---------- */

async function api(path, options) {
  const headers = {...(options?.headers || {})}
  if (revision && options?.method && options.method !== 'GET') headers['if-match'] = revision
  const res = await fetch(path, { credentials: 'same-origin', ...options, headers, signal: controller.signal })
  if (res.headers.get('etag')) revision = res.headers.get('etag')
  if (res.status === 401) { location.hash = '#/login'; throw new Error('管理会话已失效') }
  const text = await res.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { body = { error: text } }
  if (!res.ok) throw new Error((body && (body.error || body.detail)) || ('HTTP ' + res.status))
  return body
}

function send(method, path, body) {
  return api(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

function toast(message, kind) {
  const el = document.createElement('div')
  el.className = 'toast ' + (kind || '')
  el.textContent = message
  $('toasts').appendChild(el)
  setTimeout(() => el.remove(), kind === 'err' ? 9000 : 4500)
}

function fail(error) { toast(String(error && error.message || error), 'err') }

/**
 * A modal built on <dialog>. onConfirm may throw to keep the dialog open with
 * the message shown inside it; whatever it returns resolves the promise.
 */
function dialog(o) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog')
    d.className = 'dlg' + (o.wide ? ' wide' : '')
    d.innerHTML = '<form><header><h3>' + esc(o.title) + '</h3>'
      + '<button type="button" class="icon-btn" data-x aria-label="关闭">×</button></header>'
      + '<div class="dlg-body">' + o.body + '</div><p class="dlg-err" hidden></p><footer>'
      + (o.cancel === null ? '' : '<button type="button" class="btn" data-x>' + esc(o.cancel || '取消') + '</button>')
      + (o.confirm === null ? '' : '<button type="submit" class="btn ' + (o.danger ? 'danger' : 'primary') + '">' + esc(o.confirm || '确定') + '</button>')
      + '</footer></form>'
    root.appendChild(d)
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      if (o.onClose) o.onClose()
      d.close()
      d.remove()
      resolve(value)
    }
    d.addEventListener('click', (event) => { if (event.target.closest('[data-x]')) done(null) })
    d.addEventListener('cancel', (event) => { event.preventDefault(); done(null) })
    d.querySelector('form').addEventListener('submit', async (event) => {
      event.preventDefault()
      const submit = d.querySelector('button[type=submit]')
      const err = d.querySelector('.dlg-err')
      if (submit) submit.disabled = true
      try {
        const value = o.onConfirm ? await o.onConfirm(d) : true
        done(value === undefined ? true : value)
      } catch (error) {
        err.hidden = false
        err.textContent = String(error.message || error)
        if (submit) submit.disabled = false
      }
    })
    d.showModal()
    if (o.onOpen) o.onOpen(d)
    const first = d.querySelector('.dlg-body input:not([type=checkbox]), .dlg-body textarea, .dlg-body select')
    if (first && !o.noFocus) first.focus()
  })
}

function confirmDialog(title, html, confirm, danger) {
  return dialog({ title, body: '<p style="margin:0">' + html + '</p>', confirm: confirm || '确定', danger })
}

function closeMenus() { for (const menu of root.querySelectorAll('.menu')) menu.remove() }

/**
 * A small popover menu under a trigger; items are [label, handler, danger?] or '-'.
 * Fixed to the viewport so a scrolling table never clips it.
 */
function openMenu(trigger, items) {
  const owner = trigger.dataset.userMenu
  const open = root.querySelector('.menu')
  closeMenus()
  if (open && open.dataset.owner === owner) return
  const menu = document.createElement('div')
  menu.className = 'menu'
  menu.dataset.owner = owner
  items.forEach((item) => {
    if (item === '-') { menu.appendChild(document.createElement('hr')); return }
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = item[0]
    if (item[2]) button.className = 'danger'
    button.addEventListener('click', () => { closeMenus(); item[1]() })
    menu.appendChild(button)
  })
  root.appendChild(menu)
  const rect = trigger.getBoundingClientRect()
  const top = rect.bottom + 4 + menu.offsetHeight > window.innerHeight ? rect.top - 4 - menu.offsetHeight : rect.bottom + 4
  menu.style.top = Math.max(8, top) + 'px'
  menu.style.left = Math.max(8, rect.right - menu.offsetWidth) + 'px'
}

root.addEventListener('click', (event) => {
  if (!event.target.closest('.menu-wrap') && !event.target.closest('.menu')) closeMenus()
})
window.addEventListener('scroll', closeMenus, {capture:true, signal: controller.signal})
window.addEventListener('resize', closeMenus, {signal: controller.signal})

function roleLabel(name) {
  return esc(name) + (state && state.adminRoles.includes(name) ? ' <span class="badge accent plain">管理员</span>' : '')
}

function userLabel(user) {
  return user.displayName
    ? '<span class="who"><b>' + esc(user.displayName) + '</b><span class="mono">' + esc(user.name) + '</span></span>'
    : '<span class="who"><b class="mono">' + esc(user.name) + '</b></span>'
}

function displayOf(name) {
  const user = state && state.users.find(item => item.name === name)
  return user && user.displayName ? user.displayName : name
}

/* ---------- routing ---------- */

function currentPage() {
  const name = location.hash.split('/')[2] || 'users'
  return PAGES.includes(name) ? name : 'users'
}

let settingsReady = false

function show() {
  const page = currentPage()
  if (page === 'luopan' && settings && !settings.luopan.enabled) {
    location.hash = '#/baoluo/users'
    return
  }
  for (const link of root.querySelectorAll('.nav a[data-page]')) {
    if (link.dataset.page === page) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  for (const panel of root.querySelectorAll('[data-panel]')) panel.hidden = panel.dataset.panel !== page
  closeMenus()
  closePickers()
  if (page === 'status') loadStatus()
  if ((page === 'settings' || page === 'luopan') && !settingsReady) loadSettings()
  settingsReady = false
  if (page === 'audit') loadAudit()
}



/* ---------- shared state and the pending-restart banner ---------- */

async function load() {
  state = await api('/api/baoluo/roles')
  renderPending()
  renderUsers()
  renderRoles()
  if (settings) renderLanes()
}

function staleUsers() { return state.users.filter(user => user.stale) }

function renderPending() {
  const stale = staleUsers()
  const count = $('nav-stale')
  count.hidden = stale.length === 0
  count.textContent = String(stale.length)
  const banner = $('pending')
  if (stale.length === 0) { banner.hidden = true; return }
  banner.hidden = false
  banner.innerHTML = '<span class="grow"><b>' + stale.length + ' 位在线成员</b>的角色或权限已修改，重启他们的后端后生效：'
    + esc(stale.map(user => user.displayName || user.name).join('、'))
    + '。重启会打断他们正在进行的对话，下次操作时自动按新配置启动。</span>'
    + '<button class="btn warn sm" id="restart-stale">全部重启</button>'
}

async function restartMany(names, label) {
  if (names.length === 0) return
  const ok = await confirmDialog('重启后端', '将重启 <b>' + esc(label || names.map(displayOf).join('、')) + '</b> 的后端。'
    + '他们正在进行的对话会被打断，下次操作时自动按最新配置启动。', '重启', true)
  if (!ok) return
  try {
    const { stopped } = await send('POST', '/api/baoluo/restart', { names })
    toast(stopped.length ? '已重启 ' + stopped.length + ' 个后端。' : '这些后端已经不在运行了。', 'ok')
    await load()
    if (currentPage() === 'status') loadStatus()
  } catch (error) { fail(error) }
}

/* ---------- users ---------- */

const selected = new Set()

function visibleUsers() {
  const query = $('user-filter').value.trim().toLowerCase()
  const role = $('user-role-filter').value
  const status = $('user-status-filter').value
  return state.users.filter(user =>
    (!query || user.name.includes(query) || (user.displayName || '').toLowerCase().includes(query))
    && (!role || user.role === role)
    && (!status || (status === 'online' ? user.running : status === 'stale' ? user.stale : !user.running)))
    .sort((left, right) => left.name.localeCompare(right.name))
}

function statusBadge(user) {
  if (!user.running) return '<span class="badge">离线</span>'
  if (user.stale) return '<span class="badge warn" title="配置已修改，重启后生效">待重启</span>'
  return '<span class="badge ok">在线</span>'
}

function roleOptions(current) {
  return state.roles.map(role =>
    '<option value="' + esc(role.name) + '"' + (role.name === current ? ' selected' : '') + '>' + esc(role.name) + '</option>').join('')
}

function renderUsers() {
  for (const name of [...selected]) if (!state.users.some(user => user.name === name)) selected.delete(name)
  const roleFilter = $('user-role-filter')
  const keep = roleFilter.value
  roleFilter.innerHTML = '<option value="">全部角色</option>' + roleOptions(keep)
  roleFilter.value = keep

  const users = visibleUsers()
  $('user-count').textContent = state.users.length + ' 人'
  $('users').innerHTML = users.map(user =>
    '<tr><td class="num"><input type="checkbox" data-pick="' + esc(user.name) + '"' + (selected.has(user.name) ? ' checked' : '') + '></td>'
    + '<td>' + userLabel(user) + '</td>'
    + '<td><select data-role-of="' + esc(user.name) + '" aria-label="角色">' + roleOptions(user.role) + '</select>'
    + (user.explicit ? '' : ' <span class="muted small" title="users.yaml 里没写 role，取默认角色">默认</span>') + '</td>'
    + '<td>' + statusBadge(user) + '</td>'
    + '<td class="act"><button class="btn link sm" data-link="' + esc(user.name) + '">登录链接</button>'
    + '<span class="menu-wrap"><button class="icon-btn" data-user-menu="' + esc(user.name) + '" aria-label="更多">⋯</button></span></td></tr>'
  ).join('') || '<tr><td colspan="5" class="empty">'
    + (state.users.length ? '没有符合条件的成员。' : '还没有成员，点右上角「导入成员」开始。') + '</td></tr>'

  $('select-all').checked = users.length > 0 && users.every(user => selected.has(user.name))
  const bar = $('selbar')
  bar.hidden = selected.size === 0
  $('selected-count').textContent = String(selected.size)
  $('batch-role').innerHTML = '<option value="">批量改角色…</option>' + roleOptions('')
}

async function changeRole(name, role, select) {
  const user = state.users.find(item => item.name === name)
  try {
    await send('PUT', '/api/baoluo/users/' + encodeURIComponent(name), { role })
    toast(displayOf(name) + ' 的角色已改为 ' + role + (user && user.running ? '，重启后端后生效。' : '，下次登录生效。'), 'ok')
    await load()
  } catch (error) {
    if (select && user) select.value = user.role
    fail(error)
  }
}

async function batchRole(role) {
  const names = [...selected]
  if (!role || names.length === 0) return
  const ok = await confirmDialog('批量修改角色', '把选中的 <b>' + names.length + '</b> 人改为 <b>' + esc(role) + '</b>？', '修改')
  if (!ok) return
  const failed = []
  for (const name of names) {
    try { await send('PUT', '/api/baoluo/users/' + encodeURIComponent(name), { role }) } catch (error) { failed.push(displayOf(name) + '：' + error.message) }
  }
  await load()
  if (failed.length) toast('部分失败：\n' + failed.join('\n'), 'err')
  else toast('已把 ' + names.length + ' 人改为 ' + role + '。在线的人重启后端后生效。', 'ok')
}

/** One roster line: "登录名 姓名 [角色]", split on tabs, commas or spaces, so an Excel paste works. */
function parseRoster(text) {
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
    .map(line => {
      const [name = '', displayName = '', role = ''] = line.split(/[\t,，]+|\s+/).map(cell => cell.trim())
      return { name: name.toLowerCase(), displayName, ...(role ? { role } : {}) }
    })
}

async function importDialog() {
  await dialog({
    title: '导入成员',
    confirm: '导入',
    body: '<label class="field"><span>每行一人：登录名 姓名 [角色]</span>'
      + '<textarea id="import-rows" class="mono" rows="8" placeholder="zhangsan 张三&#10;lisi 李四 member"></textarea>'
      + '<span class="hint">空格、逗号或 Tab 分隔，可直接从 Excel 粘贴。登录名只能用小写字母、数字和 . - _，同时是个人目录名，建好后不能改。'
      + '角色不填取默认角色（' + esc(state.defaultRole) + '）；已存在的登录名会跳过。导入只建账号，要发给谁时再生成登录链接。</span></label>',
    onConfirm: async (d) => {
      const area = d.querySelector('#import-rows')
      const users = parseRoster(area.value)
      if (!users.length) throw new Error('还没填名单。')
      const { results } = await send('POST', '/api/baoluo/users', { users })
      const added = results.filter(result => result.ok)
      const failed = results.filter(result => !result.ok)
      await load()
      if (failed.length) {
        // Keep only the rows that failed, so fixing them and importing again is one step.
        area.value = failed.map(result => {
          const row = users.find(user => user.name === result.name)
          return row ? [row.name, row.displayName, row.role || ''].join(' ').trim() : ''
        }).filter(Boolean).join('\n')
        throw new Error('已导入 ' + added.length + ' 人；下面 ' + failed.length + ' 行没导入：\n'
          + failed.map(result => (result.name || '(空)') + '：' + result.error).join('\n'))
      }
      toast('已导入 ' + added.length + ' 人。', 'ok')
    },
  })
}

function linkMessage(link) {
  return (link.displayName || link.name) + '，你的 Baoluo 登录链接（' + new Date(link.expiresAt).toLocaleString()
    + ' 前有效，只能用一次，请在自己的电脑上打开）：' + link.url
}

// The LAN gateway is plain HTTP, which is not a secure context, so
// navigator.clipboard is usually absent or refused; execCommand still works.
function legacyCopy(text) {
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  root.appendChild(area)
  area.select()
  const ok = document.execCommand('copy')
  area.remove()
  return ok
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  return legacyCopy(text)
}

async function makeLinks(names) {
  if (!names.length) return
  if (names.length > 1) {
    const ok = await confirmDialog('生成登录链接', '为 <b>' + names.length + '</b> 人生成新的一次性登录链接？他们手上还没用过的旧链接会作废。', '生成')
    if (!ok) return
  }
  let links
  try { links = (await send('POST', '/api/baoluo/login-links', { names })).links } catch (error) { fail(error); return }
  const all = links.map(linkMessage).join('\n')
  const copied = await copyText(all)
  await dialog({
    title: '登录链接',
    wide: true,
    confirm: null,
    cancel: '完成',
    noFocus: true,
    body: '<p class="callout ' + (copied ? '' : 'warn') + '">' + (copied
      ? (links.length === 1 ? '已复制到剪贴板，直接粘贴到企微发给本人。' : '全部 ' + links.length + ' 条已复制到剪贴板。')
      : '浏览器不允许自动复制，请点每行的「复制」，或在下面的框里全选复制。')
      + ' 每条只能用一次，过期前没用会失效；让对方在<b>自己的电脑</b>上打开，之后一直保持登录。</p>'
      + '<table><tbody>' + links.map((link, index) =>
        '<tr><td>' + esc(link.displayName || link.name) + '</td><td class="mono" style="word-break:break-all">' + esc(link.url) + '</td>'
        + '<td class="act"><button type="button" class="btn sm" data-copy="' + index + '">复制</button></td></tr>').join('') + '</tbody></table>'
      + '<textarea class="mono" readonly rows="3" style="margin-top:12px">' + esc(all) + '</textarea>',
    onOpen: (d) => {
      d.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-copy]')
        if (!button) return
        const ok = await copyText(linkMessage(links[Number(button.dataset.copy)]))
        button.textContent = ok ? '已复制' : '复制失败'
      })
    },
  })
}

async function renameDialog(name) {
  const user = state.users.find(item => item.name === name) || {}
  await dialog({
    title: '修改姓名',
    confirm: '保存',
    body: '<label class="field"><span>' + esc(name) + ' 的显示姓名</span><input id="rename" value="' + esc(user.displayName || '') + '"></label>',
    onConfirm: async (d) => {
      const displayName = d.querySelector('#rename').value.trim()
      if (!displayName) throw new Error('姓名不能为空。')
      await send('PUT', '/api/baoluo/users/' + encodeURIComponent(name), { displayName })
      await load()
      toast('姓名已更新。', 'ok')
    },
  })
}

async function passwordDialog(name) {
  await dialog({
    title: '设置密码',
    confirm: '保存',
    body: '<label class="field"><span>' + esc(displayOf(name)) + ' 的新密码（至少 8 位）</span>'
      + '<input id="password" type="password" autocomplete="new-password"></label>'
      + '<p class="callout warn">不会把 TA 已有的登录踢下线：网关没有服务端会话，已签发的登录 cookie 在有效期内一直有效。'
      + '要让所有人重新登录，只能轮换 <code>.secret</code> 并重启网关。</p>',
    onConfirm: async (d) => {
      await send('PUT', '/api/baoluo/users/' + encodeURIComponent(name), { password: d.querySelector('#password').value })
      await load()
      toast('密码已设置。', 'ok')
    },
  })
}

async function deleteUser(name) {
  await dialog({
    title: '删除成员',
    confirm: '永久删除',
    danger: true,
    body: '<p class="callout bad">会立刻停止 <b>' + esc(displayOf(name)) + '</b> 的后端，并<b>永久删除</b>整个个人目录：'
      + '工作区、脚本、会话记录、登录凭据全部清空，不可恢复。</p>'
      + '<label class="field"><span>输入登录名 <b class="mono">' + esc(name) + '</b> 确认</span><input id="confirm-name" autocomplete="off"></label>',
    onConfirm: async (d) => {
      if (d.querySelector('#confirm-name').value.trim() !== name) throw new Error('登录名不一致。')
      const result = await send('DELETE', '/api/baoluo/users/' + encodeURIComponent(name))
      selected.delete(name)
      await load()
      toast(name + ' 已删除：' + result.done.join('；') + (result.warnings.length ? '\n警告：' + result.warnings.join('；') : ''),
        result.warnings.length ? 'err' : 'ok')
    },
  })
}

function userMenu(trigger, name) {
  const user = state.users.find(item => item.name === name)
  const items = [
    ['修改姓名', () => renameDialog(name)],
    [user && user.hasPassword ? '重置密码' : '设置密码', () => passwordDialog(name)],
  ]
  if (user && user.running) items.push(['重启后端', () => restartMany([name])])
  items.push('-', ['删除成员', () => deleteUser(name), true])
  openMenu(trigger, items)
}

/* ---------- roles and permissions ---------- */

/** Unsaved matrix edits: role → feature id → enabled. */
const featureDraft = new Map()

function savedFeature(role, feature) {
  const entry = state.roles.find(item => item.name === role)
  const current = entry && entry.featureStates[feature]
  return current ? current.enabled : true
}

function draftFeature(role, feature) {
  const edits = featureDraft.get(role)
  return edits && feature in edits ? edits[feature] : savedFeature(role, feature)
}

function dirtyCells() {
  let count = 0
  for (const [role, edits] of featureDraft) {
    for (const [feature, enabled] of Object.entries(edits)) if (enabled !== savedFeature(role, feature)) count += 1
  }
  return count
}

function renderRoles() {
  const readOnly = !state.writable
  $('roles-readonly').hidden = !readOnly
  $('new-role').disabled = readOnly

  const features = state.features
  const roles = state.roles
  if (features.length === 0) {
    $('matrix').innerHTML = '<tbody><tr><td class="empty">没有可管理的功能：gateway/features.yaml 不存在或为空。</td></tr></tbody>'
  } else {
    let html = '<thead><tr><th>功能</th>' + roles.map(role =>
      '<th class="role"><b>' + esc(role.name) + '</b>' + role.holders + ' 人' + (role.isAdmin ? ' · 管理员' : '') + '</th>').join('') + '</tr></thead><tbody>'
    for (const kind of ['chip', 'tool']) {
      const group = features.filter(feature => feature.kind === kind)
      if (!group.length) continue
      html += '<tr class="group"><td colspan="' + (roles.length + 1) + '">' + KIND_LABEL[kind] + '</td></tr>'
      for (const feature of group) {
        html += '<tr><td class="feat"><b>' + esc(feature.name) + '</b><p>' + esc(feature.description) + '</p></td>'
        for (const role of roles) {
          const saved = role.featureStates[feature.id] || { enabled: true, partial: false }
          const on = draftFeature(role.name, feature.id)
          const changed = on !== saved.enabled
          const title = (saved.partial ? '部分组件被手动关闭；' : '')
            + (saved.source ? '当前由「' + LAYER_LABEL[saved.source.layer] + '」决定' : '默认开启')
          html += '<td class="cell' + (changed ? ' changed' : '') + '" title="' + esc(title) + '">'
            + '<label class="switch"><input type="checkbox" data-feat="' + esc(feature.id) + '" data-feat-role="' + esc(role.name) + '"'
            + (on ? ' checked' : '') + (readOnly ? ' disabled' : '') + ' aria-label="' + esc(role.name + ' · ' + feature.name) + '"><span></span></label>'
            + (saved.partial ? ' <span class="badge warn plain">部分</span>' : '') + '</td>'
        }
        html += '</tr>'
      }
    }
    $('matrix').innerHTML = html + '</tbody>'
  }
  const dirty = dirtyCells()
  $('savebar').hidden = dirty === 0
  $('dirty-count').textContent = String(dirty)

  $('roles').innerHTML = roles.map(role =>
    '<tr><td>' + roleLabel(role.name) + (role.name === state.defaultRole ? ' <span class="badge plain">默认角色</span>' : '') + '</td>'
    + '<td class="muted">' + (role.isProtected ? '内置' : '复制自 ' + esc(role.base || '—')) + '</td>'
    + '<td class="num">' + role.holders + ' 人</td>'
    + '<td>' + quotaSummary(role) + '</td>'
    + '<td class="act"><button class="btn link sm" data-quota="' + esc(role.name) + '">配额</button>'
    + (role.isProtected ? '' : '<button class="btn link sm" data-del-role="' + esc(role.name) + '" style="color:var(--danger)">删除</button>')
    + '</td></tr>').join('')
}

function quotaSummary(role) {
  const effective = role.entitlementSources.effective
  const parts = []
  for (const entry of state.catalog.keys) {
    const allowed = effective.allow[entry.key]
    const limits = effective.dailyLimits[entry.key] || {}
    let text = entry.axisNameZh + '：'
    if (allowed === undefined) text += '不限'
    else if (allowed.length === 0) text += '无'
    else text += allowed.join(' / ')
    const capped = Object.entries(limits).map(([value, count]) => (entry.values.length > 1 ? value + ' ' : '') + count + '/天')
    if (capped.length) text += '（' + capped.join('，') + '）'
    parts.push('<span class="tag">' + esc(text) + '</span>')
  }
  return parts.length ? '<div class="tags">' + parts.join('') + '</div>' : '<span class="muted">—</span>'
}

async function saveMatrix() {
  const changed = []
  for (const [role, edits] of featureDraft) {
    if (!Object.entries(edits).some(([feature, enabled]) => enabled !== savedFeature(role, feature))) continue
    const features = {}
    for (const feature of state.features) features[feature.id] = draftFeature(role, feature.id)
    changed.push([role, features])
  }
  try {
    for (const [role, features] of changed) {
      await send('PUT', '/api/baoluo/roles/' + encodeURIComponent(role) + '/features', { features })
    }
    featureDraft.clear()
    await load()
    const stale = staleUsers().length
    toast('已保存 ' + changed.map(item => item[0]).join('、') + ' 的功能权限。'
      + (stale ? '有 ' + stale + ' 位在线成员需要重启后端才生效（见页面顶部）。' : '在线的人不受影响，新启动的后端立即生效。'), 'ok')
  } catch (error) { fail(error); await load() }
}

async function newRoleDialog() {
  await dialog({
    title: '新建角色',
    confirm: '创建',
    body: '<label class="field"><span>角色名</span><input id="role-name" placeholder="例如 designer" autocomplete="off">'
      + '<span class="hint">小写字母、数字和 . - _。</span></label>'
      + '<label class="field"><span>复制自</span><select id="role-base">' + roleOptions(state.defaultRole) + '</select>'
      + '<span class="hint">新角色继承被复制角色的全部配置（沙箱、功能、配额），之后在本页单独调整。</span></label>',
    onConfirm: async (d) => {
      const name = d.querySelector('#role-name').value.trim()
      if (!name) throw new Error('先填角色名。')
      await send('POST', '/api/baoluo/roles', { name, copyFrom: d.querySelector('#role-base').value })
      await load()
      toast('角色 ' + name + ' 已创建。', 'ok')
    },
  })
}

async function deleteRole(name) {
  const ok = await confirmDialog('删除角色', '删除角色 <b>' + esc(name) + '</b>？仍有人在用、或它是默认/管理员角色时会被拒绝。', '删除', true)
  if (!ok) return
  try {
    await send('DELETE', '/api/baoluo/roles/' + encodeURIComponent(name))
    featureDraft.delete(name)
    await load()
    toast('角色 ' + name + ' 已删除。', 'ok')
  } catch (error) { fail(error) }
}

function sourceText(source) {
  return source ? '当前值来自「' + LAYER_LABEL[source.layer] + '」' : '未配置，不限制'
}

async function quotaDialog(roleName) {
  const role = state.roles.find(item => item.name === roleName)
  const sources = role.entitlementSources
  const writable = state.writable && state.catalogReady
  const modules = new Map()
  for (const entry of state.catalog.keys) {
    if (!modules.has(entry.module)) modules.set(entry.module, { label: entry.moduleNameZh, entries: [] })
    modules.get(entry.module).entries.push(entry)
  }
  let body = ''
  if (!state.catalogReady) {
    body += '<p class="callout bad">权益目录 docs/entitlement-catalog.json 缺失，请在仓库里跑 <code>pnpm run gen-entitlement-catalog</code>。</p>'
  } else if (!state.writable) {
    body += '<p class="callout warn">只读：gateway.config.yaml 没有配置 <code>admin.overlayDir</code>。</p>'
  }
  for (const [, group] of modules) {
    body += '<div class="module-title">' + esc(group.label) + '</div>'
    for (const entry of group.entries) {
      const allowed = sources.effective.allow[entry.key]
      const unrestricted = allowed === undefined
      const limits = sources.effective.dailyLimits[entry.key] || {}
      body += '<div class="axis" data-key="' + esc(entry.key) + '"><div class="axis-head"><div class="grow"><b>' + esc(entry.axisNameZh) + '</b> '
        + '<code class="muted">' + esc(entry.key) + '</code><div class="src">' + sourceText(sources.allowSources[entry.key] || sources.dailyLimitSources[entry.key]) + '</div></div>'
        + '<label class="check small"><input type="checkbox" data-unrestricted' + (unrestricted ? ' checked' : '') + '> 全部可用</label></div><table><tbody>'
      for (const value of entry.values) {
        const on = unrestricted || allowed.map(String).includes(String(value))
        const limit = limits[String(value)]
        body += '<tr><td><label class="check"><input type="checkbox" data-allow="' + esc(String(value)) + '"' + (on ? ' checked' : '')
          + (unrestricted ? ' disabled' : '') + '> ' + esc(String(value)) + '</label></td>'
          + '<td class="act"><span class="muted small">每日上限</span> <input type="number" min="0" step="1" data-limit="' + esc(String(value)) + '" placeholder="不限"'
          + (limit === undefined ? '' : ' value="' + limit + '"') + '></td></tr>'
      }
      body += '</tbody></table></div>'
    }
  }
  body += '<details><summary class="muted small" style="cursor:pointer">高级：配额重置时区</summary><label class="field" style="margin-top:8px">'
    + '<input id="reset-tz" value="' + esc(sources.effective.resetTimezone || '') + '" placeholder="Asia/Shanghai">'
    + '<span class="hint">每日上限在这个时区的零点清零。' + (sources.resetTimezoneSource ? sourceText(sources.resetTimezoneSource) + '。' : '') + '</span></label></details>'

  await dialog({
    title: '配额 · ' + roleName,
    wide: true,
    confirm: writable ? '保存' : null,
    cancel: writable ? '取消' : '关闭',
    body,
    noFocus: true,
    onOpen: (d) => {
      for (const box of d.querySelectorAll('input[data-unrestricted]')) {
        box.addEventListener('change', () => {
          for (const value of box.closest('.axis').querySelectorAll('input[data-allow]')) {
            value.disabled = box.checked
            if (box.checked) value.checked = true
          }
        })
      }
      if (!writable) for (const input of d.querySelectorAll('.dlg-body input')) input.disabled = true
    },
    onConfirm: async (d) => {
      const allow = {}
      const dailyLimits = {}
      for (const axis of d.querySelectorAll('.axis[data-key]')) {
        const key = axis.dataset.key
        if (!axis.querySelector('input[data-unrestricted]').checked) {
          allow[key] = [...axis.querySelectorAll('input[data-allow]:checked')].map(box => box.dataset.allow)
        }
        const limits = {}
        for (const field of axis.querySelectorAll('input[data-limit]')) {
          if (field.value.trim() !== '') limits[field.dataset.limit] = Number(field.value)
        }
        if (Object.keys(limits).length) dailyLimits[key] = limits
      }
      const draft = { allow, dailyLimits }
      const zone = d.querySelector('#reset-tz').value.trim()
      if (zone) draft.resetTimezone = zone
      await send('PUT', '/api/baoluo/roles/' + encodeURIComponent(roleName), draft)
      await load()
      const stale = staleUsers().length
      toast(roleName + ' 的配额已保存。' + (stale ? '有 ' + stale + ' 位在线成员需要重启后端才生效。' : ''), 'ok')
    },
  })
}

/* ---------- status ---------- */

async function loadStatus() {
  try {
    const status = await api('/api/baoluo/status')
    const stale = status.tenants.filter(tenant => tenant.stale).length
    $('stats').innerHTML = [
      ['在线后端', status.tenants.length + ' / ' + status.gateway.maxActive],
      ['待重启', String(stale)],
      ['网关已运行', status.gateway.uptime],
      ['空闲回收', status.gateway.idleTimeout],
    ].map(([label, value]) => '<div class="stat"><span>' + label + '</span><b>' + esc(value) + '</b></div>').join('')
    $('gw-info').textContent = '监听 ' + status.gateway.listen + ' · 租户目录 ' + status.gateway.tenantRoot
    $('tenants').innerHTML = status.tenants.map(tenant =>
      '<tr><td>' + userLabel({ name: tenant.user, displayName: tenant.displayName }) + '</td><td>' + roleLabel(tenant.role) + '</td>'
      + '<td>' + (tenant.ready ? (tenant.stale ? '<span class="badge warn">待重启</span>' : '<span class="badge ok">就绪</span>') : '<span class="badge accent">启动中</span>') + '</td>'
      + '<td class="num">' + tenant.activeSockets + '</td><td>' + esc(tenant.idleFor) + '</td>'
      + '<td class="mono muted">:' + tenant.port + (tenant.pid ? ' · ' + tenant.pid : '') + '</td>'
      + '<td class="act"><button class="btn link sm" data-log="' + esc(tenant.user) + '">日志</button>'
      + '<button class="btn link sm" data-restart="' + esc(tenant.user) + '">重启</button></td></tr>'
    ).join('') || '<tr><td colspan="7" class="empty">当前没有运行中的后端。成员登录后会自动启动，空闲超时后自动回收。</td></tr>'
  } catch (error) { fail(error) }
}

function logDialog(name) {
  let source = null
  dialog({
    title: displayOf(name) + ' 的后端日志',
    wide: true,
    confirm: null,
    cancel: '关闭',
    noFocus: true,
    body: '<pre class="log" id="log"></pre>',
    onOpen: (d) => {
      const pre = d.querySelector('#log')
      source = new EventSource('/api/baoluo/logs/' + encodeURIComponent(name)); sources.add(source)
      source.onmessage = (event) => {
        const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8
        pre.textContent += event.data + '\n'
        if (stick) pre.scrollTop = pre.scrollHeight
      }
      source.onerror = () => { pre.textContent += '\n[日志流中断]\n'; source.close() }
    },
    onClose: () => { if (source) source.close() },
  })
}

/* ---------- settings ---------- */

let settings = null
const laneDrafts = new Map()

async function loadSettings() {
  try {
    settings = await api('/api/baoluo/settings')
    laneDrafts.clear()
    for (const lane of settings.luopan.lanes) {
      laneDrafts.set(lane.name, lane.recipients.map(recipient => ({ user: recipient.user, workspaceName: recipient.workspaceName })))
    }
    syncLuopanNav()
    renderTemplate()
    renderLanes()
    renderRuntime()
    if (currentPage() === 'luopan' && !settings.luopan.enabled) location.hash = 'users'
    return true
  } catch (error) {
    fail(error)
    return false
  }
}

function syncLuopanNav() {
  const link = $('nav-luopan')
  const enabled = Boolean(settings && settings.luopan.enabled)
  link.hidden = !enabled
  if (!enabled) link.removeAttribute('aria-current')
}

function sourceLabel(source, hasConfigValue) {
  return source === 'console' ? '管理台设置' : hasConfigValue ? 'gateway.config.yaml' : '未设置'
}

function renderTemplate() {
  const template = settings.template
  $('template-path').value = template.path
  let html = '<p style="margin-top:0">当前：' + (template.path ? '<code>' + esc(template.path) + '</code>' : '<b>不使用模板</b>（新成员从空目录开始）')
    + ' <span class="badge plain">' + sourceLabel(template.source, template.configPath !== '') + '</span></p>'
  const summary = template.summary
  if (summary && !summary.exists) {
    html += '<p class="callout bad">目录不存在：新成员第一次登录时后端会起不来。请改成存在的目录，或选择不使用模板。</p>'
  } else if (summary) {
    html += '<p class="muted small">会复制：' + (summary.copied.map(name => '<code>' + esc(name) + '</code>').join('、') || '（空）')
    if (summary.skipped.length) html += '；跳过运行时数据：' + summary.skipped.map(name => '<code>' + esc(name) + '</code>').join('、')
    html += '。' + (summary.dropsRecords ? ' <code>.credentials.yaml</code> 的 records（各后端自己的密钥）复制时去掉，共享 API key 保留。' : '') + '</p>'
  }
  $('template-info').innerHTML = html
  $('template-reset').hidden = template.source !== 'console'
}

async function saveTemplate(path) {
  try {
    await send('PUT', '/api/baoluo/settings/template', { path })
    toast('已保存。只影响之后新建的个人目录。', 'ok')
    await loadSettings()
  } catch (error) { fail(error) }
}

function roleOf(name) {
  const user = state && state.users.find(item => item.name === name)
  return user ? user.role : ''
}

function recipientLabel(name) {
  const user = settings.users.find(item => item.name === name)
  if (!user) return name
  return user.displayName ? user.displayName + '（' + user.name + '）' : user.name
}

function matchesMember(user, query) {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const name = user.name.toLowerCase()
  const display = (user.displayName || '').toLowerCase()
  const role = roleOf(user.name).toLowerCase()
  return name.includes(q) || display.includes(q) || role.includes(q) || (display + '（' + name + '）').includes(q)
}

function laneCandidates(lane, index) {
  const taken = new Set(laneDrafts.get(lane).map((row, i) => i === index ? '' : row.user))
  return settings.users.filter(user => !taken.has(user.name))
}

function pickerField(lane, index, row) {
  const known = !row.user || settings.users.some(user => user.name === row.user)
  return '<div class="recipient"><div class="picker"><input type="text" role="combobox" aria-autocomplete="list" aria-expanded="false" autocomplete="off" spellcheck="false"'
    + ' data-lane-query="' + esc(lane) + '" data-index="' + index + '" placeholder="搜索姓名或登录名" value="' + esc(row.user ? recipientLabel(row.user) : '') + '">'
    + '<div class="picker-pop" hidden></div></div>'
    + (known ? '' : '<span class="badge warn plain">投递时跳过</span>') + '</div>'
}

function renderLanes() {
  const luopan = settings.luopan
  if (!luopan.enabled) {
    $('lanes').innerHTML = ''
    return
  }
  if (luopan.lanes.length === 0) {
    $('lanes').innerHTML = '<p class="muted" style="margin:0">gateway.config.yaml 里还没有线路。</p>'
    return
  }
  $('lanes').innerHTML = luopan.lanes.map(lane => {
    const rows = laneDrafts.get(lane.name).map((row, index) =>
      '<tr><td>' + pickerField(lane.name, index, row) + '</td>'
      + '<td><input data-lane-ws="' + esc(lane.name) + '" data-index="' + index + '" value="' + esc(row.workspaceName) + '" placeholder="留空由插件决定"></td>'
      + '<td class="act"><button class="btn link sm" data-lane-remove="' + esc(lane.name) + '" data-index="' + index + '">移除</button></td></tr>'
    ).join('')
    return '<div class="axis"><div class="axis-head"><div class="grow"><b>线路 ' + esc(lane.name) + '</b> '
      + '<code class="muted">' + esc(lane.scopePrefixes.join(', ') || '—') + '</code>'
      + '<div class="src">来源：' + sourceLabel(lane.source, true) + '</div></div>'
      + '<button class="btn sm" data-lane-add="' + esc(lane.name) + '"' + (settings.users.length ? '' : ' disabled') + '>添加收件人</button>'
      + (lane.source === 'console' ? '<button class="btn sm" data-lane-reset="' + esc(lane.name) + '">恢复为配置文件</button>' : '')
      + '<button class="btn primary sm" data-lane-save="' + esc(lane.name) + '">保存</button></div>'
      + '<table><thead><tr><th>收件人</th><th>工作区名</th><th></th></tr></thead><tbody>'
      + (rows || '<tr><td colspan="3" class="muted">没有收件人：这条线路的报告会被直接丢弃。</td></tr>') + '</tbody></table></div>'
  }).join('')
}

function pickerPop(input) {
  return input.parentElement.querySelector('.picker-pop')
}

function placePicker(input) {
  const pop = pickerPop(input)
  const rect = input.getBoundingClientRect()
  const width = Math.max(rect.width, 280)
  const height = Math.min(pop.scrollHeight, 240)
  const below = window.innerHeight - rect.bottom
  const top = below < height + 12 && rect.top > height + 12 ? rect.top - height - 4 : rect.bottom + 4
  pop.style.top = Math.max(8, top) + 'px'
  pop.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) + 'px'
  pop.style.width = width + 'px'
}

function showPicker(input, query) {
  const pop = pickerPop(input)
  const lane = input.dataset.laneQuery
  const index = Number(input.dataset.index)
  const available = laneCandidates(lane, index)
  const matches = available.filter(user => matchesMember(user, query))
  input.setAttribute('aria-expanded', 'true')
  if (matches.length === 0) {
    pop.innerHTML = '<div class="picker-empty">' + (available.length === 0 ? '没有其他可选成员' : '没有匹配的成员') + '</div>'
  } else {
    pop.innerHTML = matches.map((user, i) => {
      const role = roleOf(user.name)
      const meta = [user.displayName ? user.name : '', role].filter(Boolean).join(' · ')
      return '<button type="button" class="picker-opt' + (i === 0 ? ' active' : '') + '" data-pick-user="' + esc(user.name)
        + '" data-pick-lane="' + esc(lane) + '" data-pick-index="' + index + '"><b>' + esc(user.displayName || user.name) + '</b>'
        + (meta ? '<span class="meta">' + esc(meta) + '</span>' : '') + '</button>'
    }).join('')
  }
  pop.hidden = false
  placePicker(input)
}

function closePickerInput(input) {
  const pop = pickerPop(input)
  if (pop) pop.hidden = true
  input.setAttribute('aria-expanded', 'false')
  const row = laneDrafts.get(input.dataset.laneQuery)[Number(input.dataset.index)]
  input.value = row && row.user ? recipientLabel(row.user) : ''
  input.placeholder = '搜索姓名或登录名'
}

function closePickers() {
  for (const input of root.querySelectorAll('[data-lane-query]')) {
    if (document.activeElement === input) input.blur()
    else closePickerInput(input)
  }
}

function chooseRecipient(lane, index, name) {
  laneDrafts.get(lane)[index].user = name
  renderLanes()
}

function moveActive(pop, delta) {
  const buttons = [...pop.querySelectorAll('.picker-opt')]
  if (buttons.length === 0) return
  let index = buttons.findIndex(button => button.classList.contains('active'))
  index = index < 0 ? (delta > 0 ? 0 : buttons.length - 1) : (index + delta + buttons.length) % buttons.length
  buttons.forEach((button, i) => button.classList.toggle('active', i === index))
  buttons[index].scrollIntoView({ block: 'nearest' })
}

function repositionPicker() {
  const input = document.activeElement
  if (!(input instanceof HTMLInputElement) || !input.dataset.laneQuery) return
  const pop = pickerPop(input)
  if (pop && !pop.hidden) placePicker(input)
}

async function saveLane(name, recipients) {
  try {
    const result = await send('PUT', '/api/baoluo/settings/luopan/' + encodeURIComponent(name), { recipients })
    toast('线路 ' + name + ' 已保存，下一次投递起生效。'
      + (result.restart.length ? result.restart.map(displayOf).join('、') + ' 的报告侧栏范围要重启后端才更新。' : ''), 'ok')
    await loadSettings()
    await load()
  } catch (error) { fail(error) }
}

function renderRuntime() {
  const runtime = settings.runtime
  const roleLayers = Object.entries(runtime.rolePatches).map(([role, files]) => role + '：' + files.join('、')).join('\n') || '—'
  const rows = [
    ['监听地址', runtime.listen],
    ['管理员角色', runtime.adminRoles.join('、')],
    ['默认角色', runtime.defaultRole],
    ['同时在线后端上限', String(runtime.maxActive)],
    ['空闲回收', runtime.idleTimeout],
    ['后端启动超时', runtime.startupTimeout],
    ['登录有效期', runtime.sessionMaxAge],
    ['登录链接有效期', runtime.loginLinkTtl],
    ['租户目录', runtime.tenantRoot],
    ['代码目录', runtime.repoRoot],
    ['共享配置层', runtime.patches.join('\n') || '—'],
    ['角色手写配置层', roleLayers],
    ['管理台生成目录', runtime.overlayDir || '未设置（管理台只读）'],
    ['功能目录', runtime.featureCatalogFile],
  ]
  $('runtime').innerHTML = rows.map(([label, value]) => '<dt>' + label + '</dt><dd class="mono" style="white-space:pre-wrap">' + esc(value) + '</dd>').join('')
}

root.addEventListener('input', (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  if (target.dataset.laneWs) laneDrafts.get(target.dataset.laneWs)[Number(target.dataset.index)].workspaceName = target.value
  else if (target.dataset.laneQuery) showPicker(target, target.value)
})

root.addEventListener('focusin', (event) => {
  const target = event.target
  if (!(target instanceof HTMLInputElement) || !target.dataset.laneQuery) return
  const row = laneDrafts.get(target.dataset.laneQuery)[Number(target.dataset.index)]
  target.value = ''
  target.placeholder = row && row.user ? recipientLabel(row.user) : '搜索姓名或登录名'
  showPicker(target, '')
})

root.addEventListener('focusout', (event) => {
  const target = event.target
  if (!(target instanceof HTMLInputElement) || !target.dataset.laneQuery) return
  if (!target.isConnected) return
  closePickerInput(target)
})

root.addEventListener('keydown', (event) => {
  const target = event.target
  if (!(target instanceof HTMLInputElement) || !target.dataset.laneQuery) return
  if (event.isComposing || event.keyCode === 229) return
  const pop = pickerPop(target)
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    if (pop.hidden) showPicker(target, target.value)
    else moveActive(pop, event.key === 'ArrowDown' ? 1 : -1)
  } else if (event.key === 'Enter') {
    const active = pop.querySelector('.picker-opt.active') || pop.querySelector('.picker-opt')
    if (!active || pop.hidden) return
    event.preventDefault()
    chooseRecipient(active.dataset.pickLane, Number(active.dataset.pickIndex), active.dataset.pickUser)
  } else if (event.key === 'Escape' && !pop.hidden) {
    event.preventDefault()
    target.blur()
  }
})

root.addEventListener('mousedown', (event) => {
  const opt = event.target instanceof Element ? event.target.closest('[data-pick-user]') : null
  if (opt) {
    event.preventDefault()
    chooseRecipient(opt.dataset.pickLane, Number(opt.dataset.pickIndex), opt.dataset.pickUser)
    return
  }
  const input = document.activeElement
  if (!(input instanceof HTMLInputElement) || !input.dataset.laneQuery) return
  if (event.target instanceof Element && event.target.closest('.picker')) return
  input.blur()
})

root.addEventListener('mouseover', (event) => {
  const opt = event.target instanceof Element ? event.target.closest('.picker-opt') : null
  if (!opt) return
  for (const button of opt.parentElement.querySelectorAll('.picker-opt')) button.classList.toggle('active', button === opt)
})

window.addEventListener('scroll', repositionPicker, true)
window.addEventListener('resize', repositionPicker)

/* ---------- audit ---------- */

let auditEntries = []

async function loadAudit() {
  try {
    auditEntries = await api('/api/baoluo/audit')
    renderAudit()
  } catch (error) { fail(error) }
}

function renderAudit() {
  const query = $('audit-filter').value.trim().toLowerCase()
  const rows = auditEntries.filter(entry => !query
    || [entry.actor, entry.target, entry.summary, ACTION_LABEL[entry.action] || entry.action].join(' ').toLowerCase().includes(query))
  $('audit').innerHTML = rows.map(entry =>
    '<tr><td class="muted" style="white-space:nowrap">' + esc(new Date(entry.ts).toLocaleString()) + '</td>'
    + '<td>' + esc(displayOf(entry.actor)) + '</td>'
    + '<td><span class="badge plain">' + esc(ACTION_LABEL[entry.action] || entry.action) + '</span></td>'
    + '<td class="mono">' + esc(entry.target) + '</td><td class="small">' + esc(entry.summary) + '</td></tr>'
  ).join('') || '<tr><td colspan="5" class="empty">' + (auditEntries.length ? '没有匹配的记录。' : '还没有记录。') + '</td></tr>'
}

/* ---------- events ---------- */

root.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  const hit = (selector) => target.closest(selector)
  let el
  if (hit('#restart-stale')) restartMany(staleUsers().map(user => user.name), staleUsers().length + ' 位待重启成员')
  else if (hit('#import-users')) importDialog()
  else if (hit('#links-selected')) makeLinks([...selected])
  else if (hit('#clear-selection')) { selected.clear(); renderUsers() }
  else if ((el = hit('[data-link]'))) makeLinks([el.dataset.link])
  else if ((el = hit('[data-user-menu]'))) userMenu(el, el.dataset.userMenu)
  else if (hit('#new-role')) newRoleDialog()
  else if ((el = hit('[data-quota]'))) quotaDialog(el.dataset.quota)
  else if ((el = hit('[data-del-role]'))) deleteRole(el.dataset.delRole)
  else if (hit('#matrix-save')) saveMatrix()
  else if (hit('#matrix-discard')) { featureDraft.clear(); renderRoles() }
  else if (hit('#refresh-status')) { loadStatus(); load().catch(fail) }
  else if ((el = hit('[data-log]'))) logDialog(el.dataset.log)
  else if ((el = hit('[data-restart]'))) restartMany([el.dataset.restart])
  else if (hit('#template-save')) saveTemplate($('template-path').value)
  else if (hit('#template-none')) saveTemplate('')
  else if (hit('#template-reset')) saveTemplate(null)
  else if ((el = hit('[data-lane-add]'))) {
    const lane = el.dataset.laneAdd
    const rows = laneDrafts.get(lane)
    rows.push({ user: '', workspaceName: '罗盘报告' })
    renderLanes()
    const input = root.querySelector('[data-lane-query="' + CSS.escape(lane) + '"][data-index="' + (rows.length - 1) + '"]')
    if (input) input.focus()
  }
  else if ((el = hit('[data-lane-remove]'))) {
    laneDrafts.get(el.dataset.laneRemove).splice(Number(el.dataset.index), 1)
    renderLanes()
  }
  else if ((el = hit('[data-lane-save]'))) {
    const lane = el.dataset.laneSave
    const rows = laneDrafts.get(lane)
    const blank = rows.findIndex(row => !row.user)
    if (blank >= 0) {
      toast('还有没选收件人的空行。先选一个人，或把空行移除。', 'err')
      const input = root.querySelector('[data-lane-query="' + CSS.escape(lane) + '"][data-index="' + blank + '"]')
      if (input) input.focus()
    } else saveLane(lane, rows)
  }
  else if ((el = hit('[data-lane-reset]'))) {
    const lane = el.dataset.laneReset
    confirmDialog('恢复收件人', '把线路 <b>' + esc(lane) + '</b> 的收件人恢复为 gateway.config.yaml 里的配置？', '恢复').then(ok => { if (ok) saveLane(lane, null) })
  }
})

root.addEventListener('change', (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  if (target.dataset.pick !== undefined) {
    if (target.checked) selected.add(target.dataset.pick)
    else selected.delete(target.dataset.pick)
    renderUsers()
  } else if (target.id === 'select-all') {
    for (const user of visibleUsers()) {
      if (target.checked) selected.add(user.name)
      else selected.delete(user.name)
    }
    renderUsers()
  } else if (target.dataset.roleOf) {
    changeRole(target.dataset.roleOf, target.value, target)
  } else if (target.id === 'batch-role') {
    const role = target.value
    target.value = ''
    batchRole(role)
  } else if (target.dataset.feat) {
    const role = target.dataset.featRole
    if (!featureDraft.has(role)) featureDraft.set(role, {})
    featureDraft.get(role)[target.dataset.feat] = target.checked
    renderRoles()
  } else if (target.id === 'user-role-filter' || target.id === 'user-status-filter') {
    renderUsers()
  }
})

$('user-filter').addEventListener('input', renderUsers)
$('audit-filter').addEventListener('input', renderAudit)

window.addEventListener('beforeunload', (event) => {
  if (dirtyCells() > 0) event.preventDefault()
}, {signal: controller.signal})

await Promise.all([load(), loadSettings()]).then(([, ready]) => {
  settingsReady = ready === true
  show()
}).catch(error => {
  $('pending').hidden = false
  $('pending').className = 'banner bad'
  $('pending').textContent = error.message
  for (const control of root.querySelectorAll('button:not([data-refresh-service]),input,select')) control.disabled = true
})

  return () => { controller.abort(); for (const source of sources) source.close() }
}
