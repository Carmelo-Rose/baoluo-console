/**
 * Every page the gateway itself serves, inlined. No bundler, no assets, no
 * build step — the gateway must be startable straight from source.
 */

const ESCAPES: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;',
}

/**
 * Escape a value for interpolation into inlined HTML. Exported so every page
 * the gateway serves shares one escaper rather than each growing its own.
 * @param value - untrusted text.
 * @returns the text with HTML-significant characters replaced.
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ESCAPES[character] ?? character)
}

const STYLE = `
  :root { color-scheme: light dark; --fg: #16181d; --muted: #6b7280; --bg: #f6f7f9; --card: #ffffff;
    --line: #e3e6ea; --accent: #3b6ef6; --danger: #b42318; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #e8eaed; --muted: #9aa1ab; --bg: #14161a; --card: #1c1f25; --line: #2b2f37;
      --accent: #6c8dff; --danger: #ff8a80; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg);
    font: 15px/1.5 ui-sans-serif, system-ui, "Segoe UI", "Microsoft YaHei", sans-serif; padding: 24px; }
  main { width: 100%; max-width: 360px; background: var(--card); border: 1px solid var(--line);
    border-radius: 12px; padding: 28px; }
  h1 { margin: 0 0 4px; font-size: 18px; }
  p.sub { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
  label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 6px; }
  input { width: 100%; padding: 9px 11px; margin-bottom: 14px; border: 1px solid var(--line); border-radius: 8px;
    background: transparent; color: inherit; font: inherit; }
  input:focus { outline: 2px solid var(--accent); outline-offset: -1px; border-color: transparent; }
  button { width: 100%; padding: 10px; border: 0; border-radius: 8px; background: var(--accent); color: #fff;
    font: inherit; font-weight: 600; cursor: pointer; }
  button.danger { background: var(--danger); }
  button:disabled { opacity: .6; cursor: default; }
  .error { margin: 0 0 14px; padding: 9px 11px; border-radius: 8px; font-size: 13px; color: var(--danger);
    border: 1px solid currentColor; }
  .foot { margin: 18px 0 0; font-size: 12px; color: var(--muted); }
`

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main></body>
</html>
`
}

/**
 * Render the login form.
 * @param returnTo - signed destination preserved in the form.
 * @param error - message to show above the form, when a previous attempt failed.
 * @returns a complete HTML document.
 */
export function renderLoginPage(error?: string, returnTo = ''): string {
  return page('Baoluo 登录', `
  ${error === undefined ? '' : `<p class="error">${escapeHtml(error)}</p>`}
  <form method="post" action="/__gw/login" onsubmit="this.querySelector('button').disabled=true;this.querySelector('button').textContent='登录中…'">
    <input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}">
    <label for="user">账户名或姓名</label>
    <input id="user" name="user" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required autofocus>
    <label for="password">密码</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
    <button type="submit">登录</button>
  </form>
  <p class="foot">可以用账户名或唯一姓名登录。忘记密码时，请联系管理员重置密码或获取新的一次性登录链接。</p>`)
}

/**
 * Render the one-time link confirm page. Consuming is a POST from here, so a
 * chat app prefetching the URL for a preview cannot burn the link.
 * @param label - who the link signs in as.
 * @param token - the link token, carried into the form.
 * @param current - who this browser is signed in as now, when anybody.
 * @returns a complete HTML document.
 */
export function renderLinkConfirmPage(label: string, token: string, current?: string): string {
  return page('Baoluo 登录', `
  <h1>登录 Baoluo</h1>
  <p class="sub">这条链接只能用一次。登录后请收藏首页，下次用同一个浏览器打开首页。</p>
  ${current === undefined ? '' : `<p class="error">这个浏览器当前登录的是 ${escapeHtml(current)}，继续将切换账号。</p>`}
  <form method="post" action="/__gw/link" onsubmit="this.querySelector('button').disabled=true;this.querySelector('button').textContent='登录中…'">
    <input type="hidden" name="t" value="${escapeHtml(token)}">
    <button type="submit">以 ${escapeHtml(label)} 的身份登录</button>
  </form>`)
}

/**
 * Render the "already signed in" page: who you are, and the way out.
 * @param returnTo - signed destination preserved through logout.
 * @param reportDenied - show the account-switch explanation.
 * @param user - the current session subject, as shown (display name and login name).
 * @returns a complete HTML document.
 */
export function renderAccountPage(user: string, returnTo = '', reportDenied = false): string {
  return page('Baoluo 账户', `
  ${reportDenied ? '<p class="error">此账号无法查看该报告，请切换账号。</p>' : ''}
  <p>当前登录：<strong>${escapeHtml(user)}</strong></p>
  <form method="post" action="/__gw/logout?returnTo=${encodeURIComponent(returnTo)}">
    <button type="submit" class="danger">退出登录</button>
  </form>
  <p class="foot"><a href="/">← 返回工作区</a></p>`)
}

/**
 * Spinner colors and motion. SpinKit three-bounce (MIT) is the only effect;
 * the license notice is in the document, next to the keyframes.
 *
 * Light: background #FFFFFF, word and dots #1F2937.
 * Dark (`prefers-color-scheme: dark`, or the app setting `data-theme="dark"`
 * which the inline script sets from `localStorage` key `baoluo-theme`):
 * background #111827, word and dots #E5E7EB.
 * An explicit `data-theme="light"` keeps the light colors even when the OS is dark.
 *
 * `color-scheme` is `light` until a dark rule actually applies. Declaring
 * `light dark` up front lets the browser paint a dark canvas while the
 * authored `#1F2937` text and dots stay dark. Word, status, and each dot set
 * their own color, so a dark background cannot leave `currentColor` behind.
 * The bounce runs unless the user prefers reduced motion or a terminal status
 * adds `.is-stopped`. Nothing pauses it by default.
 */
const WAITING_STYLE = `
  :root { color-scheme: light; }
  html, body { background: #FFFFFF; color: #1F2937; }
  .mark, .status, .detail, .actions, .actions a { color: #1F2937; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    font-family: system-ui, sans-serif; }
  .boot { display: flex; flex-direction: column; align-items: center; }
  .mark { margin: 0; font-size: 24px; font-weight: 600; line-height: 1; }
  .dots { display: flex; gap: 6px; margin-top: 16px; height: 10px; align-items: center; }
  .dots span { width: 10px; height: 10px; border-radius: 50%; background-color: #1F2937; display: block;
    animation: baoluo-three-bounce 1.4s ease-in-out infinite both;
    animation-play-state: running; }
  .dots span:nth-child(1) { animation-delay: -0.32s; }
  .dots span:nth-child(2) { animation-delay: -0.16s; }
  .dots span:nth-child(3) { animation-delay: 0s; }
  .dots.is-stopped span { animation: none; opacity: 0.6; }
  .status, .detail { margin: 12px 0 0; font-size: 14px; line-height: 1.4; opacity: 0.75; text-align: center; }
  .detail { max-width: 360px; }
  .actions { margin-top: 12px; font-size: 14px; text-align: center; }
  .actions a { margin: 0 8px; }
  @media (prefers-color-scheme: dark) {
    html:not([data-theme="light"]) { color-scheme: dark; background: #111827; color: #E5E7EB; }
    html:not([data-theme="light"]) body { background: #111827; color: #E5E7EB; }
    html:not([data-theme="light"]) .mark,
    html:not([data-theme="light"]) .status,
    html:not([data-theme="light"]) .detail,
    html:not([data-theme="light"]) .actions,
    html:not([data-theme="light"]) .actions a { color: #E5E7EB; }
    html:not([data-theme="light"]) .dots span { background-color: #E5E7EB; }
  }
  html[data-theme="dark"] { color-scheme: dark; background: #111827; color: #E5E7EB; }
  html[data-theme="dark"] body { background: #111827; color: #E5E7EB; }
  html[data-theme="dark"] .mark,
  html[data-theme="dark"] .status,
  html[data-theme="dark"] .detail,
  html[data-theme="dark"] .actions,
  html[data-theme="dark"] .actions a { color: #E5E7EB; }
  html[data-theme="dark"] .dots span { background-color: #E5E7EB; }
  html[data-theme="light"] { color-scheme: light; background: #FFFFFF; color: #1F2937; }
  html[data-theme="light"] body { background: #FFFFFF; color: #1F2937; }
  html[data-theme="light"] .mark,
  html[data-theme="light"] .status,
  html[data-theme="light"] .detail,
  html[data-theme="light"] .actions,
  html[data-theme="light"] .actions a { color: #1F2937; }
  html[data-theme="light"] .dots span { background-color: #1F2937; }
  @media (prefers-reduced-motion: reduce) {
    .dots span { animation: none; opacity: 0.6; }
  }
  /* SpinKit three-bounce: 0%/80%/100% scale(0), 40% scale(1). */
  @keyframes baoluo-three-bounce {
    0%, 80%, 100% { transform: scale(0); }
    40% { transform: scale(1); }
  }
`

/**
 * Render the cold-start waiting page.
 *
 * Returned in place of the original document while that account's backend is
 * not ready, so the address bar already holds the target. The page asks
 * `POST /__gw/prepare` once. On success it reloads that same address — path,
 * query, and fragment included. `location.replace` of the current URL does not
 * start a new request, so the reload is what enters the real page. Failure, a full backend
 * pool, and an expired login stop the animation and offer a recovery action.
 * Nothing on this page resubmits the login form, shows a percentage, or loads
 * a network font, image, or stylesheet.
 * @returns a complete HTML document.
 */
export function renderWaitingPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Baoluo</title>
<script>try{var theme=localStorage.getItem('baoluo-theme');if(theme==='dark'||theme==='light')document.documentElement.setAttribute('data-theme',theme);}catch(e){}</script>
<!--
  Spinner: SpinKit "three-bounce" by Tobias Ahlin, https://github.com/tobiasahlin/SpinKit
  Copyright (c) 2015 Tobias Ahlin. Released under the MIT License.
  Permission is hereby granted, free of charge, to any person obtaining a copy of this
  software and associated documentation files (the "Software"), to deal in the Software
  without restriction, including without limitation the rights to use, copy, modify,
  merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
  permit persons to whom the Software is furnished to do so, subject to the following
  conditions: The above copyright notice and this permission notice shall be included
  in all copies or substantial portions of the Software.
-->
<style>${WAITING_STYLE}</style></head>
<body><main class="boot">
  <p class="mark">Baoluo</p>
  <div class="dots" aria-hidden="true"><span></span><span></span><span></span></div>
  <p class="status" id="status" role="status">正在准备</p>
  <p class="detail" id="detail" hidden></p>
  <p class="actions" id="actions" hidden><a id="retry" href="">重试</a><a id="sign-in" href="/__gw/login">重新登录</a></p>
</main>
<script>
(function () {
  var statusEl = document.getElementById('status')
  var dots = document.querySelector('.dots')
  var detail = document.getElementById('detail')
  var actions = document.getElementById('actions')
  var retry = document.getElementById('retry')
  var target = location.pathname + location.search + location.hash
  retry.setAttribute('href', target)
  function stop(label, message, allowRetry) {
    statusEl.textContent = label
    dots.classList.add('is-stopped')
    detail.hidden = false
    detail.textContent = message
    actions.hidden = false
    retry.hidden = !allowRetry
    document.getElementById('sign-in').hidden = allowRetry
  }
  function messageOf(body, fallback) {
    return body && typeof body.message === 'string' && body.message !== '' ? body.message : fallback
  }
  fetch('/__gw/prepare', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: '{}'
  }).then(function (response) {
    if (response.ok) {
      location.reload()
      return
    }
    if (response.status === 401) {
      stop('登录过期', '登录已过期，请重新登录。', false)
      return
    }
    if (response.status === 503) {
      response.json().then(function (body) {
        stop('繁忙', messageOf(body, '当前同时在线的会话已达上限，请稍后重试，或让暂时不用的同事关掉页面。'), true)
      }, function () {
        stop('繁忙', '当前同时在线的会话已达上限，请稍后重试，或让暂时不用的同事关掉页面。', true)
      })
      return
    }
    response.json().then(function (body) {
      stop('失败', messageOf(body, '后端启动失败，请重试。'), true)
    }, function () {
      stop('失败', '后端启动失败，请重试。', true)
    })
  }, function () {
    stop('失败', '无法连接网关，请重试。', true)
  })
})()
</script>
</body>
</html>
`
}

/**
 * Render a plain status page for a gateway-level failure.
 * @param title - short heading.
 * @param detail - one explanatory sentence.
 * @returns a complete HTML document.
 */
export function renderStatusPage(title: string, detail: string): string {
  return page(title, `
  <h1>${escapeHtml(title)}</h1>
  <p class="sub">${escapeHtml(detail)}</p>
  <p class="foot"><a href="/">重试</a> · <a href="/__gw/login">重新登录</a></p>`)
}
