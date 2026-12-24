import { describe, expect, it } from 'vitest'
import {
  displayedLoginPassword,
  loginCredentialsBatchMessage,
  loginCredentialsMessage,
  type LoginCredentials,
} from './login-credentials'

const link: LoginCredentials = {
  name: 'linchenggou',
  displayName: '林成钩',
  url: 'http://lan.example:9090/__gw/link?t=token',
  expiresAt: 1_800_000_000_000,
  initialPassword: '11111111',
}

describe('shared login information', () => {
  it('includes both names, initial password, one-time link and reusable home address', () => {
    const message = loginCredentialsMessage(link)
    expect(message).toBe(
      [
        '快捷登录链接：http://lan.example:9090/__gw/link?t=token',
        '',
        '备用：',
        '账户名：linchenggou',
        '姓名：林成钩（可以用账户名登录）',
        '密码：11111111',
        '登录首页：http://lan.example:9090/',
      ].join('\n')
    )
  })
  it('shows the default password when an existing password is kept', () => {
    const message = loginCredentialsMessage({ ...link, initialPassword: null })
    expect(message).toContain('密码：111111')
    expect(message).not.toContain('保留原密码')
  })
  it('shows the default password when the link response omits one', () => {
    const message = loginCredentialsMessage({
      ...link,
      initialPassword: undefined,
    })
    expect(message).toContain('密码：111111')
    expect(message).not.toContain('未提供')
  })
  it('falls back to the account name when display name is empty', () => {
    const message = loginCredentialsMessage({ ...link, displayName: '' })
    expect(message).toContain('姓名：linchenggou（可以用账户名登录）')
  })
  it('joins several members with a blank line for 复制全部', () => {
    const other: LoginCredentials = {
      ...link,
      name: 'zhangsan',
      displayName: '张三',
      url: 'http://lan.example:9090/__gw/link?t=other',
      initialPassword: null,
    }
    expect(loginCredentialsBatchMessage([link, other])).toBe(
      [loginCredentialsMessage(link), loginCredentialsMessage(other)].join(
        '\n\n'
      )
    )
    expect(displayedLoginPassword(other)).toBe('111111')
  })
})
