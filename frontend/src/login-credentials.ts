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
  return [
    `${link.displayName || link.name}，你的 Baoluo 登录信息：`,
    `登录首页：${new URL('/', link.url).href}`,
    `账户名：${link.name}`,
    ...(link.displayName ? [`姓名：${link.displayName}（不重名时也可作为用户名）`] : []),
    link.initialPassword === undefined ? '密码：未提供，请联系管理员设置。' : link.initialPassword === null ? '密码：保留原密码，请使用已有密码。' : `初始密码：${link.initialPassword}`,
    `一次性登录链接：${link.url}`,
    `链接有效至 ${new Date(link.expiresAt).toLocaleString('zh-CN')}，请在自己的电脑上打开并完成登录。`,
    '下次在同一浏览器打开登录首页即可；需要重新登录时可使用账户名和密码。',
  ].join('\n');
}
