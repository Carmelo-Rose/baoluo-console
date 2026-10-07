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
 * @param returnTo - signed report destination preserved in the form.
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
  <p class="foot">账户名和唯一姓名均可登录。没有密码？请向管理员索取登录链接及初始密码。</p>`)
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
  <p class="sub">这条链接只能用一次。登录后这台电脑会一直保持登录，直到你主动退出。</p>
  ${current === undefined ? '' : `<p class="error">这个浏览器当前登录的是 ${escapeHtml(current)}，继续将切换账号。</p>`}
  <form method="post" action="/__gw/link" onsubmit="this.querySelector('button').disabled=true;this.querySelector('button').textContent='登录中…'">
    <input type="hidden" name="t" value="${escapeHtml(token)}">
    <button type="submit">以 ${escapeHtml(label)} 的身份登录</button>
  </form>`)
}

/**
 * Render the "already signed in" page: who you are, and the way out.
 * @param returnTo - signed report destination preserved through logout.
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
