/** Login information returned by the gateway's administrator-only link API. */
export interface LoginCredentials {
  name: string;
  displayName: string;
  url: string;
  expiresAt: number;
  initialPassword?: string | null;
}

/** Format the information an administrator shares with one member. */
export function loginCredentialsMessage(link: LoginCredentials): string {
  const password = link.initialPassword === undefined ? '未提供，请联系管理员设置。' : link.initialPassword === null ? '保留原密码，请使用已有密码。' : link.initialPassword;
  return [
    `【快捷登录链接：${link.url}`,
    '',
    '备用：',
    `账户名：${link.name}`,
    `姓名：${link.displayName || link.name}（可以用账户名登录）`,
    `密码：${password}`,
    `登录首页：${new URL('/', link.url).href}】`,
  ].join('\n');
}
