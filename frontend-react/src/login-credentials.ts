/** Login information returned by the gateway's administrator-only link API. */
export interface LoginCredentials {
  name: string
  displayName: string
  url: string
  expiresAt: number
  initialPassword?: string | null
}

/** Default member password. Existing accounts keep their password; the shared text still shows this value. */
export const DEFAULT_LOGIN_PASSWORD = '111111'

/** Password line for the message an administrator pastes to a member. */
export function displayedLoginPassword(
  link: Pick<LoginCredentials, 'initialPassword'>
): string {
  return link.initialPassword || DEFAULT_LOGIN_PASSWORD
}

/** Format the information an administrator shares with one member. */
export function loginCredentialsMessage(link: LoginCredentials): string {
  const password = displayedLoginPassword(link)
  return [
    `快捷登录链接：${link.url}`,
    '',
    '备用：',
    `账户名：${link.name}`,
    `姓名：${link.displayName || link.name}（可以用账户名登录）`,
    `密码：${password}`,
    `登录首页：${new URL('/', link.url).href}`,
  ].join('\n')
}

/** Join several members' login messages for 复制全部. */
export function loginCredentialsBatchMessage(
  links: LoginCredentials[]
): string {
  return links.map(loginCredentialsMessage).join('\n\n')
}
