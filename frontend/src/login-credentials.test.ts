import { describe, expect, it } from 'vitest';
import { loginCredentialsMessage, type LoginCredentials } from './login-credentials';

const link: LoginCredentials = { name: 'linchenggou', displayName: '林成钩', url: 'http://lan.example:9090/__gw/link?t=token', expiresAt: 1_800_000_000_000, initialPassword: '11111111' };

describe('shared login information', () => {
  it('includes both names, initial password, one-time link and reusable home address', () => {
    const message = loginCredentialsMessage(link);
    expect(message).toBe([
      '【快捷登录链接：http://lan.example:9090/__gw/link?t=token',
      '',
      '备用：',
      '账户名：linchenggou',
      '姓名：林成钩（可以用账户名登录）',
      '密码：11111111',
      '登录首页：http://lan.example:9090/】',
    ].join('\n'));
  });
  it('does not tell an existing-password user to use the initial password', () => {
    const message = loginCredentialsMessage({ ...link, initialPassword: null });
    expect(message).toContain('密码：保留原密码，请使用已有密码。');
    expect(message).not.toContain('11111111');
  });
  it('asks the user to contact an administrator when no password is provided', () => {
    const message = loginCredentialsMessage({ ...link, initialPassword: undefined });
    expect(message).toContain('密码：未提供，请联系管理员设置。');
    expect(message).not.toContain('11111111');
  });
});
